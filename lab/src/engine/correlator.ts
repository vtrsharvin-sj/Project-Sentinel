import type { Alert } from './detector'
import { graph } from './graph'
import { clamp } from './rng'
import type { ServiceName } from './types'

/**
 * Port of backend/sentinel/correlator.py: groups alerts into incidents by dependency-graph
 * relation, scores severity and picks the deepest alerting service as the root candidate.
 */
export const PREDICTED_FACTOR = 0.6
export const DEFAULT_DEVIATION_THRESHOLD = 0.5

/** min(1, max deviation / threshold); 0 when there are no deviations. */
export function magnitude(deviations: Iterable<number>, threshold = 1): number {
  let top = 0
  for (const d of deviations) top = Math.max(top, Math.abs(d))
  if (threshold <= 0) return top > 0 ? 1 : 0
  return clamp(top / threshold, 0, 1)
}

const roundHalfUp = (x: number): number => Math.floor(x + 0.5 + 1e-9)

/** round(100 * (0.5 * magnitude + 0.3 * breadth + 0.2 * criticality)), clamped to 0..100. */
export function severityScore(mag: number, breadth: number, criticality: number, predicted = false): number {
  const raw = 100 * (0.5 * clamp(mag, 0, 1) + 0.3 * clamp(breadth, 0, 1) + 0.2 * clamp(criticality, 0, 1))
  const active = clamp(roundHalfUp(raw), 0, 100)
  if (!predicted) return active
  const pred = clamp(roundHalfUp(raw * PREDICTED_FACTOR), 0, 100)
  return active > 0 ? Math.min(pred, active - 1) : 0
}

/** Relative deviation of observed from baseline, divided by the default threshold. */
export function alertDeviation(alert: Pick<Alert, 'observed' | 'baseline'>): number {
  if (alert.baseline === null) return 1
  const scale = Math.max(Math.abs(alert.baseline), 1e-9)
  return Math.abs(alert.observed - alert.baseline) / scale / DEFAULT_DEVIATION_THRESHOLD
}

/**
 * A drop in demand, CPU or memory is a symptom of another failure (nobody sends traffic to a dead
 * service), never a cause. Lab refinement: such alerts do not count when picking the root candidate.
 */
export function isSymptomOnly(alert: Alert): boolean {
  return (
    alert.method !== 'rule' &&
    alert.baseline !== null &&
    alert.observed < alert.baseline &&
    (alert.metric === 'request_rate' || alert.metric === 'cpu_percent' || alert.metric === 'memory_percent')
  )
}

export interface Incident {
  id: number
  state: 'open' | 'resolved' | 'escalated'
  severity: number
  createdT: number
  resolvedT: number | null
  rootCandidate: ServiceName | null
  alerts: Alert[]
  rank: number
}

export function rankOrder<T extends { severity: number; createdT: number; id: number }>(incidents: T[]): T[] {
  return [...incidents].sort((a, b) => b.severity - a.severity || a.createdT - b.createdT || a.id - b.id)
}

export function incidentSeverity(alerts: Alert[]): number {
  const live = alerts.filter((a) => a.state !== 'cleared')
  const used = live.length ? live : alerts
  const services = new Set(used.map((a) => a.service))
  const allServices = new Set(alerts.map((a) => a.service))
  const crit = Math.max(0, ...[...allServices].map((s) => graph.node(s).criticality))
  return severityScore(magnitude(used.map(alertDeviation)), services.size / graph.nodes.length, crit)
}

export function rootCandidateOf(alerts: Alert[]): ServiceName | null {
  if (alerts.length === 0) return null
  const primary = alerts.filter((a) => !isSymptomOnly(a))
  const pool = primary.length ? primary : alerts
  const deepest = graph.deepest(pool.map((a) => a.service))
  if (deepest.length <= 1) return deepest[0] ?? null
  // tie between services at the same depth: prefer the one with the most hard rule evidence
  const score = (s: ServiceName) => pool.filter((a) => a.service === s && a.method === 'rule').length
  return [...deepest].sort((a, b) => score(b) - score(a) || a.localeCompare(b))[0]
}

export class Correlator {
  readonly incidents: Incident[] = []
  private nextId = 1

  open(): Incident[] {
    return rankOrder(this.incidents.filter((i) => i.state === 'open'))
  }

  /** Attach an alert to the first open incident with a related service, or open a new incident. */
  attach(alert: Alert, now: number): Incident {
    let inc = this.incidents
      .filter((i) => i.state === 'open')
      .sort((a, b) => a.createdT - b.createdT || a.id - b.id)
      .find((i) => i.alerts.some((a) => graph.related(alert.service, a.service)))
    if (!inc) {
      inc = { id: this.nextId++, state: 'open', severity: 0, createdT: alert.firstT || now, resolvedT: null, rootCandidate: null, alerts: [], rank: 0 }
      this.incidents.push(inc)
    }
    if (!inc.alerts.includes(alert)) inc.alerts.push(alert)
    this.refresh(inc)
    return inc
  }

  refresh(inc: Incident): void {
    inc.rootCandidate = rootCandidateOf(inc.alerts)
    inc.severity = incidentSeverity(inc.alerts)
    this.rank()
  }

  rank(): Incident[] {
    const ordered = rankOrder(this.incidents.filter((i) => i.state === 'open'))
    ordered.forEach((i, n) => (i.rank = n + 1))
    return ordered
  }

  /** Resolve an open incident when none of its alerts is active any more. */
  closeIfCleared(inc: Incident, now: number): boolean {
    if (inc.state === 'open' && inc.alerts.every((a) => a.state === 'cleared')) {
      inc.state = 'resolved'
      inc.resolvedT = now
      inc.rank = 0
      this.rank()
      return true
    }
    this.refresh(inc)
    return false
  }
}
