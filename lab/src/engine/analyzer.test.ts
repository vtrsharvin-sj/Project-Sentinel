import { describe, expect, it } from 'vitest'
import { analyze, escalationOrder, nextUntriedAction } from './analyzer'
import type { Alert } from './detector'
import { planNext } from './planner'
import { blastRadius } from './impact'
import type { MetricName, ServiceName, SimEvent } from './types'

let id = 1
const a = (service: ServiceName, metric: MetricName, observed: number, over: Partial<Alert> = {}): Alert => ({
  id: id++,
  service,
  metric,
  observed,
  baseline: null,
  method: 'rule',
  state: 'active',
  firstT: 100,
  lastT: 100,
  ...over,
})
const deploy = (service: ServiceName, t: number): SimEvent => ({ t, type: 'deployment', service, detail: { kind: 'deploy', image_tag: 'v2', previous_tag: 'v1' } })

describe('rule-based analyzer (rule order of the real analyzer)', () => {
  it('bad deployment: errors right after a deploy, even when the error is seen one hop away', () => {
    const r = analyze({ alerts: [a('gateway', 'error_rate', 0.3, { firstT: 103 }), a('orders-api', 'error_rate', 0.4, { firstT: 102 })], events: [deploy('orders-api', 100)] })
    expect(r.ruleCategory).toBe('bad_deployment')
    expect(r.service).toBe('orders-api')
    expect(r.recommendedAction).toBe('rollback')
    expect(r.evidence.some((e) => e.startsWith('e'))).toBe(true)
  })

  it('a rollback event is not a bad deployment, and an old deploy does not explain new errors', () => {
    const rollback: SimEvent = { t: 100, type: 'deployment', service: 'orders-api', detail: { kind: 'rollback', image_tag: 'v1', previous_tag: 'v2' } }
    expect(analyze({ alerts: [a('orders-api', 'error_rate', 0.3, { firstT: 101 })], events: [rollback] }).ruleCategory).not.toBe('bad_deployment')
    expect(analyze({ alerts: [a('orders-api', 'error_rate', 0.3, { firstT: 900 })], events: [deploy('orders-api', 100)] }).ruleCategory).not.toBe('bad_deployment')
  })

  it('dependency failure: postgres down together with orders-api errors targets postgres', () => {
    const r = analyze({ alerts: [a('postgres', 'container_up', 0), a('orders-api', 'error_rate', 0.9), a('gateway', 'error_rate', 0.9)], events: [] })
    expect(r).toMatchObject({ ruleCategory: 'dependency_failure', service: 'postgres', recommendedAction: 'restart', category: 'dependency_down' })
  })

  it('crash: a container that is not running', () => {
    const r = analyze({ alerts: [a('orders-api', 'container_up', 0), a('gateway', 'error_rate', 0.9)], events: [] })
    expect(r).toMatchObject({ ruleCategory: 'crash', service: 'orders-api' })
  })

  it('cpu and memory', () => {
    expect(analyze({ alerts: [a('orders-api', 'cpu_percent', 96)], events: [] })).toMatchObject({ ruleCategory: 'cpu_saturation', recommendedAction: 'restart' })
    expect(analyze({ alerts: [a('orders-api', 'memory_percent', 93)], events: [] })).toMatchObject({ ruleCategory: 'memory_exhaustion' })
    // the Lab detector fires early, so a large rise over the baseline counts too
    expect(analyze({ alerts: [a('orders-api', 'memory_percent', 60, { method: 'zscore', baseline: 46 })], events: [] }).ruleCategory).toBe('memory_exhaustion')
  })

  it('latency picks the deepest service when several report slowness', () => {
    const r = analyze({ alerts: [a('gateway', 'p95_latency_ms', 900, { method: 'zscore' }), a('orders-api', 'p95_latency_ms', 800, { method: 'zscore' })], events: [] })
    expect(r).toMatchObject({ ruleCategory: 'latency', service: 'orders-api', confidence: 0.7 })
  })

  it('Lab extension signatures: disk, pool, cache are flagged as extensions', () => {
    expect(analyze({ alerts: [a('postgres', 'disk_percent', 97)], events: [] })).toMatchObject({ ruleCategory: 'disk_full', extension: true, service: 'postgres' })
    expect(analyze({ alerts: [a('orders-api', 'pool_used_percent', 98)], events: [] })).toMatchObject({ ruleCategory: 'pool_exhaustion', extension: true })
    expect(analyze({ alerts: [a('redis', 'cache_hit_ratio', 0.3)], events: [] })).toMatchObject({ ruleCategory: 'cache_eviction', extension: true })
  })

  it('unknown for an empty or unrecognised signature, with low confidence', () => {
    expect(analyze({ alerts: [], events: [] })).toMatchObject({ ruleCategory: 'unknown', confidence: 0.1 })
    expect(analyze({ alerts: [a('redis', 'request_rate', 3, { method: 'zscore' })], events: [] })).toMatchObject({ ruleCategory: 'unknown', confidence: 0.2 })
  })

  it('records the checks it ran, for the explanation panel', () => {
    expect(analyze({ alerts: [a('orders-api', 'cpu_percent', 96)], events: [] }).checks.length).toBeGreaterThan(2)
  })
})

describe('planner and escalation order', () => {
  it('uses the same escalation order as the real analyzer', () => {
    expect(escalationOrder('cpu_saturation')).toEqual(['restart', 'scale'])
    expect(escalationOrder('crash')).toEqual(['restart', 'rollback'])
    expect(escalationOrder('dependency_failure')).toEqual(['restart', 'isolate'])
    expect(escalationOrder('bad_deployment')).toEqual(['rollback', 'restart'])
    expect(nextUntriedAction('crash', ['restart'])).toBe('rollback')
    expect(nextUntriedAction('crash', ['restart', 'rollback'])).toBeNull()
  })

  it('walks the order, skipping scale on a service that cannot scale and actions already tried', () => {
    const d = analyze({ alerts: [a('postgres', 'cpu_percent', 96)], events: [] })
    const first = planNext(d, null, [])
    expect(first).toMatchObject({ action: 'restart', target: 'postgres' })
    expect(planNext(d, null, [{ action: 'restart', target: 'postgres' }])).toBeNull() // scale is skipped: postgres is not scalable
    const web = analyze({ alerts: [a('orders-api', 'cpu_percent', 96)], events: [] })
    expect(planNext(web, null, [{ action: 'restart', target: 'orders-api' }])).toMatchObject({ action: 'scale' })
  })

  it('uses the root candidate when the diagnosis names no service', () => {
    const d = { ...analyze({ alerts: [], events: [] }) }
    expect(planNext(d, 'redis', [])).toMatchObject({ target: 'redis' })
    expect(planNext(d, null, [])).toBeNull()
  })
})

describe('blast radius', () => {
  it('lists the services that depend on the target', () => {
    expect(blastRadius('rollback', 'orders-api')).toMatchObject({ affected: ['gateway'], disruptionSeconds: 6 })
    expect(blastRadius('isolate', 'postgres')).toMatchObject({ affected: ['gateway', 'orders-api'], disruptionSeconds: null })
    expect(blastRadius('restart', 'gateway').affected).toEqual([])
    expect(blastRadius('scale', 'orders-api').summary).toContain('no interruption')
  })
})
