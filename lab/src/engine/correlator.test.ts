import { describe, expect, it } from 'vitest'
import type { Alert } from './detector'
import { Correlator, alertDeviation, incidentSeverity, isSymptomOnly, magnitude, rankOrder, rootCandidateOf, severityScore } from './correlator'
import type { MetricName, ServiceName } from './types'

let id = 1
const alert = (service: ServiceName, metric: MetricName, over: Partial<Alert> = {}): Alert => ({
  id: id++,
  service,
  metric,
  observed: 1,
  baseline: 0,
  method: 'rule',
  state: 'active',
  firstT: 100,
  lastT: 100,
  ...over,
})

describe('severity score (same formula as the real correlator)', () => {
  it('is round(100 * (0.5 mag + 0.3 breadth + 0.2 criticality))', () => {
    expect(severityScore(1, 1, 1)).toBe(100)
    expect(severityScore(0, 0, 0)).toBe(0)
    expect(severityScore(1, 0.5, 0.8)).toBe(81) // 50 + 15 + 16
    expect(severityScore(0.5, 0.25, 0.5)).toBe(43) // 25 + 7.5 + 10 = 42.5 -> half up
  })

  it('clamps its inputs and scales predicted incidents strictly below the active score', () => {
    expect(severityScore(5, 5, 5)).toBe(100)
    expect(severityScore(-1, -1, -1)).toBe(0)
    const active = severityScore(0.8, 0.5, 0.9)
    const predicted = severityScore(0.8, 0.5, 0.9, true)
    expect(predicted).toBeLessThan(active)
    expect(severityScore(0, 0, 0, true)).toBe(0)
  })

  it('magnitude is min(1, max deviation / threshold)', () => {
    expect(magnitude([0.2, -0.5], 1)).toBe(0.5)
    expect(magnitude([])).toBe(0)
    expect(magnitude([3], 1)).toBe(1)
  })

  it('deviation is relative to the baseline over the 0.5 threshold', () => {
    expect(alertDeviation({ observed: 150, baseline: 100 })).toBeCloseTo(1)
    expect(alertDeviation({ observed: 5, baseline: null })).toBe(1)
  })

  it('wider and more critical incidents score higher', () => {
    const narrow = incidentSeverity([alert('redis', 'error_rate', { observed: 0.2, baseline: 0.1 })])
    const wide = incidentSeverity([
      alert('redis', 'error_rate', { observed: 0.2, baseline: 0.1 }),
      alert('gateway', 'error_rate', { observed: 0.2, baseline: 0.1 }),
      alert('orders-api', 'error_rate', { observed: 0.2, baseline: 0.1 }),
    ])
    expect(wide).toBeGreaterThan(narrow)
  })
})

describe('ranking and root candidate', () => {
  it('ranks by severity desc, then creation time, then id', () => {
    const ranked = rankOrder([
      { id: 1, severity: 50, createdT: 10 },
      { id: 2, severity: 80, createdT: 20 },
      { id: 3, severity: 50, createdT: 5 },
    ])
    expect(ranked.map((r) => r.id)).toEqual([2, 3, 1])
  })

  it('picks the deepest service in the dependency graph as the root candidate', () => {
    const a = [alert('gateway', 'error_rate'), alert('orders-api', 'error_rate'), alert('postgres', 'container_up', { observed: 0 })]
    expect(rootCandidateOf(a)).toBe('postgres')
    expect(rootCandidateOf([alert('gateway', 'error_rate'), alert('orders-api', 'p95_latency_ms')])).toBe('orders-api')
  })

  it('ignores demand-drop symptoms when choosing the candidate', () => {
    const drop = alert('postgres', 'request_rate', { method: 'zscore', observed: 8, baseline: 264 })
    expect(isSymptomOnly(drop)).toBe(true)
    expect(rootCandidateOf([alert('orders-api', 'container_up', { observed: 0 }), drop])).toBe('orders-api')
  })

  it('breaks a depth tie in favour of the service with hard rule evidence', () => {
    const a = [alert('postgres', 'cpu_percent', { method: 'zscore', observed: 50, baseline: 18 }), alert('redis', 'cache_hit_ratio', { observed: 0.2, baseline: 0.5 })]
    expect(rootCandidateOf(a)).toBe('redis')
  })
})

describe('Correlator', () => {
  it('groups related services into one incident and resolves it when every alert has cleared', () => {
    const c = new Correlator()
    const a1 = alert('postgres', 'container_up', { observed: 0, firstT: 100 })
    const a2 = alert('orders-api', 'error_rate', { firstT: 101 })
    const a3 = alert('gateway', 'error_rate', { firstT: 102 })
    const inc = c.attach(a1, 100)
    expect(c.attach(a2, 101)).toBe(inc)
    expect(c.attach(a3, 102)).toBe(inc)
    expect(c.incidents).toHaveLength(1)
    expect(inc.rootCandidate).toBe('postgres')
    expect(inc.severity).toBeGreaterThan(50)
    a1.state = a2.state = a3.state = 'cleared'
    expect(c.closeIfCleared(inc, 200)).toBe(true)
    expect(inc.state).toBe('resolved')
  })

  it('opens separate incidents for unrelated services (postgres and redis are siblings)', () => {
    const c = new Correlator()
    const i1 = c.attach(alert('postgres', 'container_up', { observed: 0 }), 10)
    const i2 = c.attach(alert('redis', 'container_up', { observed: 0 }), 11)
    expect(i1).not.toBe(i2)
    expect(c.open().map((i) => i.rank)).toEqual([1, 2])
  })
})
