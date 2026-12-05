import { FAULT_LIBRARY, MITIGATED_FACTOR, NO_EFFECT, SERVICE_PORT, faultEffect, rampFactor, type Effect } from './faults'
import { NODES } from './graph'
import { Rng, childSeed, clamp } from './rng'
import {
  SERVICES,
  WARMUP_SECONDS,
  type ActionType,
  type FaultSpec,
  type Health,
  type LoadPattern,
  type LogLevel,
  type LogLine,
  type MetricName,
  type Metrics,
  type ServiceMetrics,
  type ServiceName,
  type SimEvent,
  type Tick,
} from './types'

/** Healthy operating point of each service. Same shape as the demo stack (gateway, orders-api, postgres, redis). */
interface Baseline {
  cpu: number
  mem: number
  lat: number
  err: number
  disk: number
  pool: number
  rps: number
}

export const BASE: Record<ServiceName, Baseline> = {
  gateway: { cpu: 14, mem: 38, lat: 38, err: 0.004, disk: 31, pool: 0, rps: 120 },
  'orders-api': { cpu: 22, mem: 46, lat: 85, err: 0.006, disk: 38, pool: 28, rps: 120 },
  postgres: { cpu: 18, mem: 52, lat: 12, err: 0.002, disk: 44, pool: 31, rps: 264 },
  redis: { cpu: 6, mem: 33, lat: 2, err: 0.001, disk: 12, pool: 0, rps: 192 },
}
export const BASE_CACHE_HIT = 0.88

/** Which metrics are meaningful for which service (others are reported as 0 and hidden in the UI). */
export const APPLICABLE: Record<ServiceName, MetricName[]> = {
  gateway: ['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'request_rate', 'container_up', 'disk_percent', 'health_ok'],
  'orders-api': ['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'request_rate', 'container_up', 'disk_percent', 'pool_used_percent', 'health_ok'],
  postgres: ['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'request_rate', 'container_up', 'disk_percent', 'pool_used_percent', 'health_ok'],
  redis: ['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'request_rate', 'container_up', 'disk_percent', 'cache_hit_ratio', 'health_ok'],
}

export const RESTART_SECONDS = 4
export const ROLLBACK_SECONDS = 6
export const SCALE_SECONDS = 2
export const MAX_REPLICAS = 5
const LOG_LIMIT = 400

export interface SimOptions {
  seed: number
  fault: FaultSpec
  load: LoadPattern
}

interface FaultState {
  spec: FaultSpec
  startT: number
  active: boolean
  mitigation: number
  logsEmitted: number
  lastLogT: number
}

interface Pending {
  t: number
  run: () => void
}

export interface ActionResult {
  ok: boolean
  note: string
  /** Simulated second at which the action finishes. */
  completesAt: number
}

const emptyMetrics = (): Metrics => ({
  cpu_percent: 0,
  memory_percent: 0,
  p95_latency_ms: 0,
  error_rate: 0,
  request_rate: 0,
  container_up: 0,
  disk_percent: 0,
  pool_used_percent: 0,
  cache_hit_ratio: 0,
  health_ok: 0,
})

const round = (x: number, d = 2): number => {
  const p = 10 ** d
  return Math.round(x * p) / p
}

export class Simulator {
  readonly seed: number
  readonly load: LoadPattern
  readonly ticks: Tick[] = []
  /** True for each tick where the user-facing service was failing (gateway errors, slow or down). */
  readonly impact: boolean[] = []
  readonly logs: LogLine[] = []
  readonly events: SimEvent[] = []
  readonly replicas: Record<ServiceName, number> = { gateway: 1, 'orders-api': 1, postgres: 1, redis: 1 }
  readonly isolated = new Set<ServiceName>()
  readonly version: Record<ServiceName, string> = {
    gateway: 'v1.8.2',
    'orders-api': 'v2.4.0',
    postgres: 'v16.3',
    redis: 'v7.2.4',
  }
  readonly faults: FaultState[] = []
  /** Next second to be produced. */
  t = 0

  private rng: Rng
  private actionRng: Rng
  private noiseState = new Map<string, number>()
  private restartUntil: Partial<Record<ServiceName, number>> = {}
  private pending: Pending[] = []
  private bursts: { at: number; width: number; amp: number }[] = []
  private phase: number

  constructor(opts: SimOptions) {
    this.seed = opts.seed
    this.load = opts.load
    this.rng = new Rng(childSeed(opts.seed, 'noise'))
    this.actionRng = new Rng(childSeed(opts.seed, 'actions'))
    const lr = new Rng(childSeed(opts.seed, 'load'))
    this.phase = lr.range(0, Math.PI * 2)
    let at = 25
    for (let i = 0; i < 14; i++) {
      at += lr.range(35, 90)
      this.bursts.push({ at, width: lr.range(8, 14), amp: lr.range(0.05, 0.09) })
    }
    this.faults.push({
      spec: opts.fault,
      startT: WARMUP_SECONDS + opts.fault.onsetSeconds,
      active: true,
      mitigation: 1,
      logsEmitted: 0,
      lastLogT: -100,
    })
  }

  /** Second at which the (first) fault starts. */
  get onsetT(): number {
    return this.faults[0].startT
  }

  get lastTick(): Tick | undefined {
    return this.ticks[this.ticks.length - 1]
  }

  // ---------------------------------------------------------------- load and noise
  loadFactor(t: number): number {
    if (this.load === 'steady') return 1
    let f = 1 + 0.06 * Math.sin((2 * Math.PI * t) / 100 + this.phase)
    if (this.load === 'spiky') {
      for (const b of this.bursts) {
        const d = Math.abs(t - b.at)
        if (d < b.width) f += b.amp * 0.5 * (1 + Math.cos((Math.PI * d) / b.width))
      }
    }
    return f
  }

  /** Smoothed unit-variance noise (AR(1)), one stream per key. */
  private noise(key: string): number {
    const prev = this.noiseState.get(key) ?? 0
    const next = 0.55 * prev + Math.sqrt(1 - 0.55 * 0.55) * this.rng.gauss()
    this.noiseState.set(key, next)
    return next
  }

  // ---------------------------------------------------------------- logging
  log(service: ServiceName | 'sentinel', level: LogLevel, line: string, t = this.t): void {
    this.logs.push({ t, service, level, line })
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT)
  }

  private render(template: string, service: ServiceName): string {
    return template.replace(/\{svc\}/g, service).replace(/\{port\}/g, String(SERVICE_PORT[service]))
  }

  // ---------------------------------------------------------------- actions
  /** Apply an allowlisted action. The simulator knows nothing about safeguards: the agent checks them first. */
  applyAction(action: ActionType, service: ServiceName): ActionResult {
    const t = this.t
    const touching = this.faults.filter((f) => f.active && f.spec.service === service)
    const remedyOf = (f: FaultState) =>
      f.spec.unfixable ? undefined : FAULT_LIBRARY[f.spec.type].remedies[action]
    switch (action) {
      case 'restart': {
        const restartFor = RESTART_SECONDS + this.actionRng.int(-1, 2)
        this.restartUntil[service] = t + restartFor
        this.log(service, 'warn', `restarting container ${service}`, t)
        this.schedule(t + restartFor, () => {
          for (const f of touching) if (remedyOf(f) === 'clears') f.active = false
          this.log(service, 'info', `container ${service} is up again`)
        })
        return { ok: true, note: `restarting ${service}`, completesAt: t + restartFor }
      }
      case 'scale': {
        if (!NODES[service].scalable) return { ok: false, note: `${service} is not scalable`, completesAt: t }
        if (this.replicas[service] >= MAX_REPLICAS) return { ok: false, note: `${service} is at the replica limit`, completesAt: t }
        this.log(service, 'info', `scaling ${service} out to ${Math.min(MAX_REPLICAS, this.replicas[service] + 2)} replicas`, t)
        this.schedule(t + SCALE_SECONDS, () => {
          this.replicas[service] = Math.min(MAX_REPLICAS, this.replicas[service] + 2)
          for (const f of touching) {
            const r = remedyOf(f)
            if (r === 'clears') f.active = false
            else if (r === 'mitigates') f.mitigation = MITIGATED_FACTOR
          }
        })
        return { ok: true, note: `scaling ${service} out`, completesAt: t + SCALE_SECONDS }
      }
      case 'rollback': {
        const previous = this.version[service]
        const next = previous.replace(/(\d+)$/, (d) => String(Math.max(0, Number(d) - 1)))
        const rollbackFor = ROLLBACK_SECONDS + this.actionRng.int(-1, 3)
        this.restartUntil[service] = t + rollbackFor
        this.log(service, 'warn', `rolling ${service} back to ${next}`, t)
        this.schedule(t + rollbackFor, () => {
          for (const f of touching) if (remedyOf(f) === 'clears') f.active = false
          this.version[service] = next
          this.events.push({ t: this.t, type: 'deployment', service, detail: { kind: 'rollback', image_tag: next, previous_tag: previous } })
          this.log(service, 'info', `${service} now runs ${next}`)
        })
        return { ok: true, note: `rolling back ${service}`, completesAt: t + rollbackFor }
      }
      case 'isolate': {
        this.log(service, 'warn', `isolating ${service}: traffic to it is cut`, t)
        this.schedule(t + 1, () => this.isolated.add(service))
        return { ok: true, note: `isolating ${service}`, completesAt: t + 1 }
      }
    }
  }

  private schedule(t: number, run: () => void): void {
    this.pending.push({ t, run })
  }

  // ---------------------------------------------------------------- stepping
  /** Produce the next simulated second. */
  step(): Tick {
    const t = this.t
    if (this.pending.length) {
      const due = this.pending.filter((p) => p.t <= t)
      this.pending = this.pending.filter((p) => p.t > t)
      for (const p of due) p.run()
    }
    const fx = this.aggregateEffects(t)

    const restarting = (s: ServiceName) => t < (this.restartUntil[s] ?? -1)
    const down = (s: ServiceName) => fx[s].down || restarting(s)
    const iso = (s: ServiceName) => this.isolated.has(s)
    const unavailable = (s: ServiceName) => down(s) || iso(s)

    // noise is always drawn in the same order so runs with and without actions stay comparable
    const nz: Record<ServiceName, Record<'cpu' | 'mem' | 'lat' | 'err' | 'rps' | 'disk' | 'pool' | 'hit', number>> = {} as never
    for (const s of SERVICES) {
      nz[s] = {
        cpu: this.noise(`${s}.cpu`),
        mem: this.noise(`${s}.mem`),
        lat: this.noise(`${s}.lat`),
        err: this.noise(`${s}.err`),
        rps: this.noise(`${s}.rps`),
        disk: this.noise(`${s}.disk`),
        pool: this.noise(`${s}.pool`),
        hit: this.noise(`${s}.hit`),
      }
    }

    // -- demand, top-down
    const gwRps = BASE.gateway.rps * this.loadFactor(t) * (1 + 0.025 * nz.gateway.rps)
    const missFrac = unavailable('redis') ? 1 : clamp(1 - fx.redis.cacheMul, 0, 1)
    const rps: Record<ServiceName, number> = { gateway: 0, 'orders-api': 0, postgres: 0, redis: 0 }
    rps.gateway = unavailable('gateway') ? 0 : gwRps
    rps['orders-api'] = unavailable('orders-api') || rps.gateway === 0 ? 0 : rps.gateway * (1 + 0.02 * nz['orders-api'].rps)
    rps.postgres = unavailable('postgres') ? 0 : Math.max(10, rps['orders-api'] * (2.2 + 2.5 * missFrac)) * (1 + 0.025 * nz.postgres.rps)
    rps.redis = unavailable('redis') ? 0 : Math.max(8, rps['orders-api'] * 1.6 * (1 - 0.5 * missFrac)) * (1 + 0.025 * nz.redis.rps)

    // -- supply, bottom-up (dependencies first)
    const state = {} as Record<ServiceName, { err: number; lat: number; down: boolean; iso: boolean }>
    const out = {} as ServiceMetrics
    const order: ServiceName[] = ['postgres', 'redis', 'orders-api', 'gateway']
    for (const s of order) {
      const b = BASE[s]
      const e = fx[s]
      const m = emptyMetrics()
      const isDown = down(s)
      const isIso = iso(s)
      const loadRatio = isIso ? 0 : rps[s] / b.rps
      const rep = this.replicas[s]

      let errDep = 0
      let latDep = 0
      if (s === 'orders-api') {
        const pg = state.postgres
        if (pg.down) {
          errDep += 0.97
          latDep += 1800
        } else if (pg.iso) {
          errDep += 0.97
          latDep += 1200
        } else {
          errDep += Math.max(0, pg.err - BASE.postgres.err) * 0.9
          latDep += Math.max(0, pg.lat - BASE.postgres.lat) * 0.8
        }
        const rd = state.redis
        if (rd.down) {
          errDep += 0.03
          latDep += 150
        } else if (rd.iso) {
          latDep += 60
        } else {
          latDep += 150 * missFrac + Math.max(0, rd.lat - BASE.redis.lat) * 0.3
          errDep += Math.max(0, rd.err - BASE.redis.err) * 0.5
        }
      } else if (s === 'gateway') {
        const od = state['orders-api']
        if (od.down || od.iso) {
          errDep += 0.98
          latDep += 2500
        } else {
          errDep += Math.max(0, od.err - BASE['orders-api'].err) * 0.97
          latDep += Math.max(0, od.lat - BASE['orders-api'].lat) * 0.9
        }
      }

      if (isDown) {
        m.container_up = 0
        m.error_rate = 1
        m.disk_percent = clamp(b.disk + e.diskAdd, 0, 100)
        m.health_ok = 0
        state[s] = { err: 1, lat: 0, down: true, iso: isIso }
      } else {
        const cpu = (b.cpu * (0.35 + 0.65 * loadRatio)) / rep + e.cpuAdd + 1.1 * nz[s].cpu
        const mem = b.mem + e.memAdd + 0.3 * nz[s].mem
        const lat = b.lat * (0.85 + 0.15 * loadRatio) * (1 + 0.04 * nz[s].lat) + e.latAdd
        const ownErr = b.err + 0.0015 * nz[s].err + e.errAdd
        const err = isIso ? 0 : clamp(ownErr + errDep, 0, 1)
        const latTotal = isIso ? b.lat : lat + latDep
        m.cpu_percent = clamp(cpu, 0, 100)
        m.memory_percent = clamp(mem, 0, 100)
        m.p95_latency_ms = Math.max(0, latTotal)
        m.error_rate = err
        m.container_up = 1
        m.disk_percent = clamp(b.disk + e.diskAdd + 0.05 * nz[s].disk, 0, 100)
        m.health_ok = err < 0.5 ? 1 : 0
        state[s] = { err, lat: latTotal, down: false, iso: isIso }
      }
      m.request_rate = isDown ? 0 : Math.max(0, rps[s])
      if (s === 'orders-api' || s === 'postgres') {
        m.pool_used_percent = isDown ? 0 : clamp(b.pool * (0.6 + 0.4 * loadRatio) + e.poolAdd + 0.8 * nz[s].pool, 0, 100)
      }
      if (s === 'redis') {
        m.cache_hit_ratio = isDown ? 0 : clamp(BASE_CACHE_HIT * e.cacheMul + 0.004 * nz[s].hit, 0, 1)
      }
      out[s] = m
    }

    // overlay of AI-authored symptom multipliers on request rate (applied last, own service only)
    for (const f of this.faults) {
      const mult = f.spec.multipliers?.request_rate
      if (!f.active || t < f.startT || mult === undefined || down(f.spec.service)) continue
      const r = rampFactor(f.spec.ramp, t - f.startT + 1)
      out[f.spec.service].request_rate = Math.max(0, out[f.spec.service].request_rate * (1 + (mult - 1) * r))
    }

    const rounded = {} as ServiceMetrics
    for (const s of SERVICES) {
      const m = out[s]
      rounded[s] = {
        cpu_percent: round(m.cpu_percent, 1),
        memory_percent: round(m.memory_percent, 1),
        p95_latency_ms: round(m.p95_latency_ms, 1),
        error_rate: round(m.error_rate, 4),
        request_rate: round(m.request_rate, 1),
        container_up: m.container_up,
        disk_percent: round(m.disk_percent, 1),
        pool_used_percent: round(m.pool_used_percent, 1),
        cache_hit_ratio: round(m.cache_hit_ratio, 3),
        health_ok: m.health_ok,
      }
    }
    const tick: Tick = { t, services: rounded }
    this.ticks.push(tick)
    const gw = rounded.gateway
    this.impact.push(gw.container_up === 0 || gw.error_rate > 0.05 || gw.p95_latency_ms > 500)

    this.emitLogs(t, rounded)
    this.t = t + 1
    return tick
  }

  /** Advance `seconds` ticks without any agent (used for the warm-up and for baseline runs). */
  advance(seconds: number): void {
    for (let i = 0; i < seconds; i++) this.step()
  }

  // ---------------------------------------------------------------- fault effects
  private aggregateEffects(t: number): Record<ServiceName, Effect> {
    const fx = {} as Record<ServiceName, Effect>
    for (const s of SERVICES) fx[s] = { ...NO_EFFECT }
    for (const f of this.faults) {
      if (!f.active || t < f.startT) continue
      const elapsed = t - f.startT + 1
      const e = faultEffect(f.spec, elapsed, f.mitigation)
      const target = fx[f.spec.service]
      target.cpuAdd += e.cpuAdd
      target.memAdd += e.memAdd
      target.latAdd += e.latAdd
      target.errAdd += e.errAdd
      target.diskAdd += e.diskAdd
      target.poolAdd += e.poolAdd
      target.cacheMul *= e.cacheMul
      target.down = target.down || e.down
      this.overlayMultipliers(f, elapsed, target)
    }
    return fx
  }

  /** AI-authored symptom multipliers: scale the healthy value of a metric, never trusted beyond the clamp. */
  private overlayMultipliers(f: FaultState, elapsed: number, target: Effect): void {
    const mult = f.spec.multipliers
    if (!mult) return
    const b = BASE[f.spec.service]
    const r = rampFactor(f.spec.ramp, elapsed) * f.mitigation
    const bump = (current: number, base: number, m: number | undefined): number => {
      if (m === undefined) return current
      const delta = (m - 1) * base * r
      return delta >= 0 ? Math.max(current, delta) : current + delta
    }
    target.cpuAdd = bump(target.cpuAdd, b.cpu, mult.cpu_percent)
    target.memAdd = bump(target.memAdd, b.mem, mult.memory_percent)
    target.latAdd = bump(target.latAdd, b.lat, mult.p95_latency_ms)
    target.errAdd = bump(target.errAdd, b.err, mult.error_rate)
    target.diskAdd = bump(target.diskAdd, b.disk, mult.disk_percent)
    target.poolAdd = bump(target.poolAdd, Math.max(b.pool, 28), mult.pool_used_percent)
    if (mult.cache_hit_ratio !== undefined) target.cacheMul = Math.min(target.cacheMul, clamp(1 + (mult.cache_hit_ratio - 1) * r, 0, 1))
    if (mult.container_up !== undefined && mult.container_up < 0.5 && r >= 0.999) target.down = true
  }

  // ---------------------------------------------------------------- logs
  private emitLogs(t: number, m: ServiceMetrics): void {
    for (const f of this.faults) {
      if (!f.active || t < f.startT) continue
      const def = FAULT_LIBRARY[f.spec.type]
      const lines = [...(f.spec.logLines ?? []), ...def.logs]
      if (f.logsEmitted === 0) {
        if (f.spec.type === 'bad_deploy') {
          this.version[f.spec.service] = 'v2.4.1'
          this.events.push({ t, type: 'deployment', service: f.spec.service, detail: { kind: 'deploy', image_tag: 'v2.4.1', previous_tag: 'v2.4.0' } })
        }
        this.log(f.spec.service, 'error', this.render(lines[0], f.spec.service), t)
        f.logsEmitted = 1
        f.lastLogT = t
      } else if (t - f.lastLogT >= 5 && f.logsEmitted < 40) {
        this.log(f.spec.service, f.logsEmitted % 3 === 0 ? 'error' : 'warn', this.render(lines[f.logsEmitted % lines.length], f.spec.service), t)
        f.logsEmitted += 1
        f.lastLogT = t
      }
    }
    // dependents describe what they see (one line per 6 s while failing)
    if (t % 6 === 0) {
      const og = m['orders-api']
      const gw = m.gateway
      if (og.error_rate > 0.1) this.log('orders-api', 'error', `upstream failures: ${(og.error_rate * 100).toFixed(0)}% of requests failing`, t)
      if (gw.error_rate > 0.1) this.log('gateway', 'error', `502 from orders-api: ${(gw.error_rate * 100).toFixed(0)}% of requests failing`, t)
    }
    if (t % 20 === 0 && t < this.onsetT) {
      this.log('gateway', 'info', `healthy: ${m.gateway.request_rate.toFixed(0)} req/s, p95 ${m.gateway.p95_latency_ms.toFixed(0)} ms`, t)
    }
  }

  // ---------------------------------------------------------------- queries
  /** Health of every service from the latest tick (what a dashboard would colour). */
  health(): Record<ServiceName, Health> {
    const last = this.lastTick
    const out = {} as Record<ServiceName, Health>
    for (const s of SERVICES) {
      const m = last?.services[s]
      if (this.isolated.has(s)) out[s] = 'isolated'
      else if (!m || m.container_up === 0) out[s] = last ? 'down' : 'healthy'
      else if (m.error_rate > 0.05 || m.cpu_percent > 90 || m.memory_percent > 90 || m.p95_latency_ms > BASE[s].lat * 3 + 150 || m.disk_percent > 95 || m.pool_used_percent > 95) {
        out[s] = m.error_rate > 0.5 ? 'down' : 'degraded'
      } else out[s] = 'healthy'
    }
    return out
  }

  /** Live health probe, as the verifier would call it. */
  probe(service: ServiceName): boolean {
    const m = this.lastTick?.services[service]
    return !!m && m.health_ok === 1
  }

  /** Ground truth: is any injected fault still doing damage? (Never shown to the agent.) */
  faultActive(): boolean {
    return this.faults.some((f) => f.active && this.t > f.startT)
  }
}

/** Consecutive 	rue runs of a flag series as [from, to] second intervals. */
export function impactIntervals(flags: boolean[]): [number, number][] {
  const out: [number, number][] = []
  let from: number | null = null
  flags.forEach((bad, i) => {
    if (bad && from === null) from = i
    if (!bad && from !== null) {
      out.push([from, i - 1])
      from = null
    }
  })
  if (from !== null) out.push([from, flags.length - 1])
  return out
}

/** Build a simulator and fast-forward the healthy warm-up so charts and the detector start with history. */
export function createSimulator(opts: SimOptions): Simulator {
  return new Simulator(opts)
}
