import type { Alert, DetectorCore } from './detector'
import { graph } from './graph'
import type { MetricName, ServiceName, Tick } from './types'

/**
 * Port of backend/sentinel/verifier.py. The caller waits for the stabilization period first;
 * the verifier then requires a passing health probe on the target and every alert of the incident
 * to be cleared or back within its thresholds.
 */
export interface VerificationResult {
  resolved: boolean
  detail: string
  healthOk: boolean
  observed: Record<string, number>
  remaining: { service: ServiceName; metric: MetricName; value: number | null }[]
  /** True when the target was cut off (isolated) and the rest of the system is healthy. */
  contained: boolean
}

export interface VerifyInput {
  target: ServiceName
  alerts: Alert[]
  detector: DetectorCore
  latest: Tick
  probe: (service: ServiceName) => boolean
  isolated: ReadonlySet<ServiceName>
}

export function verify(input: VerifyInput): VerificationResult {
  const { target, detector, latest, probe, isolated } = input
  const observed: Record<string, number> = {}
  const targetIsolated = isolated.has(target)

  let healthOk: boolean
  let contained = false
  if (targetIsolated) {
    // an isolated service is cut off on purpose: judge the services that depend on it
    const dependents = [...graph.ancestors(target)]
    healthOk = dependents.every((s) => probe(s))
    contained = healthOk
  } else {
    healthOk = probe(target)
  }
  observed[`${target}.health_ok`] = latest.services[target].health_ok

  const seen = new Set<string>()
  const remaining: VerificationResult['remaining'] = []
  for (const a of input.alerts) {
    const key = `${a.service}|${a.metric}`
    if (seen.has(key)) continue
    seen.add(key)
    if (isolated.has(a.service)) continue
    const value = latest.services[a.service][a.metric]
    observed[`${a.service}.${a.metric}`] = value
    const active = detector.activeAlert(a.service, a.metric) !== null
    if (!active && a.state !== 'active') continue
    if (detector.isWithinThreshold(a.service, a.metric, value)) continue
    remaining.push({ service: a.service, metric: a.metric, value })
  }

  const resolved = healthOk && remaining.length === 0
  let detail: string
  if (resolved) {
    detail = contained
      ? `${target} is cut off and everything that depends on it is healthy (contained, not repaired)`
      : 'health check passed and all alerts cleared or within thresholds'
  } else {
    const parts: string[] = []
    if (!healthOk) parts.push(targetIsolated ? 'services that depend on the isolated target are still unhealthy' : `health check failing for ${target}`)
    if (remaining.length) parts.push('alerts still active: ' + remaining.map((r) => `${r.service}.${r.metric}`).join(', '))
    detail = parts.join('; ')
  }
  return { resolved, detail, healthOk, observed, remaining, contained }
}
