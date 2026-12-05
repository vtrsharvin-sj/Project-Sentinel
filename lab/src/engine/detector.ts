import type { MetricName, ServiceName } from './types'

/**
 * TypeScript port of backend/sentinel/detector.py (DetectorCore): rolling z-score, EWMA and rules.
 *
 * Behaviour kept from the original:
 *  - z-score / EWMA run per (service, metric) once a metric has at least `minSamples` (30) samples,
 *    and only for STAT_METRICS;
 *  - a z-score alert needs 3 consecutive breaches; rules always apply;
 *  - one active alert per (service, metric); further breaches update it;
 *  - an active alert clears after 5 consecutive in-threshold samples;
 *  - breaching samples are quarantined so they do not pull the baseline toward the anomaly.
 *
 * Lab extension: three extra rules for the metrics the Lab simulates and the real collector does not
 * export (disk above 90 %, connection pool above 90 %, cache hit ratio below 0.5).
 */
export const STAT_METRICS: ReadonlySet<MetricName> = new Set<MetricName>([
  'cpu_percent',
  'memory_percent',
  'request_rate',
  'error_rate',
  'p95_latency_ms',
])

export const MIN_SAMPLES = 30
export const ZSCORE_CONSECUTIVE = 3
export const HEALTH_FAIL_CYCLES = 3
export const CLEAR_AFTER = 5
export const ERROR_RATE_LIMIT = 0.05
export const CPU_LIMIT = 90
export const CPU_SUSTAIN_SECONDS = 30
export const MEMORY_LIMIT = 90
export const DISK_LIMIT = 90
export const POOL_LIMIT = 90
export const CACHE_HIT_FLOOR = 0.5
export const EWMA_ALPHA = 0.2
export const WINDOW_SIZE = 120
export const MIN_STD_ABS = 1e-3
export const MIN_STD_REL = 0.05
export const MAX_QUARANTINE = 60

/** Minimum absolute deviation from the baseline before a statistical method counts a sample as a breach. */
export const MIN_DEVIATION: Partial<Record<MetricName, number>> = {
  cpu_percent: 20,
  memory_percent: 10,
  p95_latency_ms: 100,
  error_rate: 0.02,
  request_rate: 5,
}

/** Request rate is compared in relative terms too (Lab refinement): a 20 % swing of the demand is normal, a collapse is not. */
export const REQUEST_RATE_RELATIVE = 0.2

export function minDeviation(metric: MetricName, reference: number): number {
  const base = MIN_DEVIATION[metric] ?? 0
  return metric === 'request_rate' ? Math.max(base, REQUEST_RATE_RELATIVE * Math.abs(reference)) : base
}

export type DetectionMethod = 'rule' | 'zscore' | 'ewma'

export interface Alert {
  id: number
  service: ServiceName
  metric: MetricName
  observed: number
  baseline: number | null
  method: DetectionMethod
  state: 'active' | 'cleared'
  firstT: number
  lastT: number
}

export interface AlertEvent {
  kind: 'raised' | 'updated' | 'cleared'
  alert: Alert
}

export interface Sample {
  service: ServiceName
  metric: MetricName
  value: number
  t: number
}

interface KeyState {
  window: number[]
  ewma: number | null
  zStreak: number
  quarantined: number
  healthFail: number
  cpuOverSince: number | null
  okStreak: number
  alert: Alert | null
}

/** Instantaneous rule check (no sustain / consecutive logic). */
export function ruleBreached(service: ServiceName, metric: MetricName, value: number): boolean {
  switch (metric) {
    case 'container_up':
    case 'health_ok':
      return value === 0
    case 'error_rate':
      return value > ERROR_RATE_LIMIT
    case 'cpu_percent':
      return value > CPU_LIMIT
    case 'memory_percent':
      return value > MEMORY_LIMIT
    case 'disk_percent':
      return value > DISK_LIMIT
    case 'pool_used_percent':
      return value > POOL_LIMIT
    case 'cache_hit_ratio':
      return service === 'redis' && value < CACHE_HIT_FLOOR
    default:
      return false
  }
}

function ruleLimit(metric: MetricName): number {
  switch (metric) {
    case 'container_up':
    case 'health_ok':
      return 1
    case 'error_rate':
      return ERROR_RATE_LIMIT
    case 'cpu_percent':
      return CPU_LIMIT
    case 'memory_percent':
      return MEMORY_LIMIT
    case 'disk_percent':
      return DISK_LIMIT
    case 'pool_used_percent':
      return POOL_LIMIT
    case 'cache_hit_ratio':
      return CACHE_HIT_FLOOR
    default:
      return 0
  }
}

function meanStd(values: number[], minAbs: number, minRel: number): [number, number] {
  const n = values.length
  const mean = values.reduce((a, b) => a + b, 0) / n
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / n
  return [mean, Math.max(Math.sqrt(variance), minAbs, minRel * Math.abs(mean))]
}

export interface DetectorConfig {
  zscoreThreshold: number
  ewmaBand: number
  minSamples: number
  zscoreConsecutive: number
  clearAfter: number
  windowSize: number
}

export const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  zscoreThreshold: 3,
  ewmaBand: 0.5,
  minSamples: MIN_SAMPLES,
  zscoreConsecutive: ZSCORE_CONSECUTIVE,
  clearAfter: CLEAR_AFTER,
  windowSize: WINDOW_SIZE,
}

export class DetectorCore {
  readonly cfg: DetectorConfig
  private states = new Map<string, KeyState>()
  private nextId = 1

  constructor(cfg: Partial<DetectorConfig> = {}) {
    this.cfg = { ...DEFAULT_DETECTOR_CONFIG, ...cfg }
  }

  private state(service: ServiceName, metric: MetricName): KeyState {
    const key = `${service}|${metric}`
    let st = this.states.get(key)
    if (!st) {
      st = { window: [], ewma: null, zStreak: 0, quarantined: 0, healthFail: 0, cpuOverSince: null, okStreak: 0, alert: null }
      this.states.set(key, st)
    }
    return st
  }

  sampleCount(service: ServiceName, metric: MetricName): number {
    return this.states.get(`${service}|${metric}`)?.window.length ?? 0
  }

  activeAlerts(): Alert[] {
    const out: Alert[] = []
    for (const st of this.states.values()) if (st.alert) out.push(st.alert)
    return out
  }

  activeAlert(service: ServiceName, metric: MetricName): Alert | null {
    return this.states.get(`${service}|${metric}`)?.alert ?? null
  }

  /** Add a historical sample to the baseline without evaluating it. */
  feedHistory(service: ServiceName, metric: MetricName, value: number): void {
    if (!STAT_METRICS.has(metric)) return
    const st = this.state(service, metric)
    st.window.push(value)
    if (st.window.length > this.cfg.windowSize) st.window.shift()
    st.ewma = st.ewma === null ? value : EWMA_ALPHA * value + (1 - EWMA_ALPHA) * st.ewma
  }

  /** The baseline (mean) the statistical methods currently compare against, if known. */
  baselineOf(service: ServiceName, metric: MetricName): number | null {
    const st = this.states.get(`${service}|${metric}`)
    if (!st || st.window.length < this.cfg.minSamples) return null
    return meanStd(st.window, MIN_STD_ABS, MIN_STD_REL)[0]
  }

  private stats(st: KeyState): [number, number] | null {
    if (st.window.length < this.cfg.minSamples) return null
    return meanStd(st.window, MIN_STD_ABS, MIN_STD_REL)
  }

  /** Z-score of `value` against the current baseline, or null while there is not enough history. */
  zscore(service: ServiceName, metric: MetricName, value: number): number | null {
    if (!STAT_METRICS.has(metric)) return null
    const st = this.states.get(`${service}|${metric}`)
    const stats = st ? this.stats(st) : null
    if (!stats) return null
    return (value - stats[0]) / stats[1]
  }

  private ewmaBreach(st: KeyState, value: number, std: number, metric: MetricName): boolean {
    if (st.ewma === null) return false
    const dev = value - st.ewma
    return dev > this.cfg.ewmaBand * Math.abs(st.ewma) && dev > 2 * std && dev > minDeviation(metric, st.ewma)
  }

  private zBreach(metric: MetricName, value: number, mean: number, std: number): boolean {
    return Math.abs((value - mean) / std) > this.cfg.zscoreThreshold && Math.abs(value - mean) > minDeviation(metric, mean)
  }

  /** True if `value` would not be considered a breach right now. */
  isWithinThreshold(service: ServiceName, metric: MetricName, value: number): boolean {
    if (ruleBreached(service, metric, value)) return false
    const st = this.states.get(`${service}|${metric}`)
    const stats = st && STAT_METRICS.has(metric) ? this.stats(st) : null
    if (!st || !stats) return true
    const [mean, std] = stats
    if (this.zBreach(metric, value, mean, std)) return false
    return !this.ewmaBreach(st, value, std, metric)
  }

  process(sample: Sample): AlertEvent[] {
    const { service, metric, value: v, t: ts } = sample
    const st = this.state(service, metric)
    const isStat = STAT_METRICS.has(metric)
    const stats = isStat ? this.stats(st) : null

    let trigger: DetectionMethod | null = null
    let baseline: number | null = stats ? stats[0] : null

    // rules
    const ruleBad = ruleBreached(service, metric, v)
    let ruleTrigger = false
    if (metric === 'health_ok') {
      st.healthFail = v === 0 ? st.healthFail + 1 : 0
      ruleTrigger = st.healthFail >= HEALTH_FAIL_CYCLES
    } else if (metric === 'cpu_percent') {
      if (ruleBad) {
        if (st.cpuOverSince === null) st.cpuOverSince = ts
        ruleTrigger = ts - st.cpuOverSince >= CPU_SUSTAIN_SECONDS
      } else {
        st.cpuOverSince = null
      }
    } else {
      ruleTrigger = ruleBad
    }
    let bad = ruleBad
    if (ruleTrigger) {
      trigger = 'rule'
      baseline = ruleLimit(metric)
    }

    // statistical methods
    let statBad = false
    if (stats) {
      const [mean, std] = stats
      const zBad = this.zBreach(metric, v, mean, std)
      st.zStreak = zBad ? st.zStreak + 1 : 0
      const eBad = this.ewmaBreach(st, v, std, metric)
      statBad = zBad || eBad
      bad = bad || statBad
      if (trigger === null) {
        if (st.zStreak >= this.cfg.zscoreConsecutive) {
          trigger = 'zscore'
          baseline = mean
        } else if (eBad) {
          trigger = 'ewma'
          baseline = st.ewma
        }
      }
    } else {
      st.zStreak = 0
    }

    // baseline update: breaching samples stay out of the baseline for a while
    if (isStat) {
      if (statBad && st.quarantined < MAX_QUARANTINE) {
        st.quarantined += 1
      } else {
        st.quarantined = 0
        this.feedHistory(service, metric, v)
      }
    }

    // alert lifecycle
    const events: AlertEvent[] = []
    let alert = st.alert
    if (trigger !== null) {
      st.okStreak = 0
      if (alert === null) {
        alert = { id: this.nextId++, service, metric, observed: v, baseline, method: trigger, state: 'active', firstT: ts, lastT: ts }
        st.alert = alert
        events.push({ kind: 'raised', alert })
      } else {
        Object.assign(alert, { observed: v, baseline, method: trigger, lastT: ts })
        events.push({ kind: 'updated', alert })
      }
    } else if (alert !== null) {
      if (bad) {
        st.okStreak = 0
        Object.assign(alert, { observed: v, lastT: ts })
        events.push({ kind: 'updated', alert })
      } else {
        st.okStreak += 1
        if (st.okStreak >= this.cfg.clearAfter) {
          alert.state = 'cleared'
          alert.lastT = ts
          st.alert = null
          st.okStreak = 0
          events.push({ kind: 'cleared', alert })
        }
      }
    }
    return events
  }

  /** Drop the active alert of a (service, metric) without raising a clear event (used for isolated services). */
  forget(service: ServiceName, metric: MetricName): Alert | null {
    const st = this.states.get(`${service}|${metric}`)
    if (!st || !st.alert) return null
    const a = st.alert
    a.state = 'cleared'
    st.alert = null
    st.okStreak = 0
    return a
  }
}
