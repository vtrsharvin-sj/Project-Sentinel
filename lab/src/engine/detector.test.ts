import { describe, expect, it } from 'vitest'
import { CLEAR_AFTER, DetectorCore, MIN_SAMPLES, ruleBreached } from './detector'

const feed = (d: DetectorCore, metric: 'cpu_percent' | 'error_rate' | 'p95_latency_ms', n: number, value: number, start = 0) => {
  const events = []
  for (let i = 0; i < n; i++) events.push(...d.process({ service: 'orders-api', metric, value: value + (i % 3) * 0.2, t: start + i }))
  return events
}

describe('DetectorCore (port of the real detector)', () => {
  it('needs at least 30 samples of history before z-score or EWMA can fire', () => {
    const d = new DetectorCore()
    feed(d, 'cpu_percent', 20, 20)
    // a huge jump with only 20 samples of history: statistical methods stay silent (cpu rule needs > 90 for 30 s)
    const ev = feed(d, 'cpu_percent', 5, 80, 20)
    expect(ev).toEqual([])
    expect(d.sampleCount('orders-api', 'cpu_percent')).toBeLessThan(MIN_SAMPLES + 5)
  })

  it('a z-score alert needs 3 consecutive breaches', () => {
    const d = new DetectorCore({ ewmaBand: 100 }) // switch the EWMA path off to isolate z-score
    feed(d, 'p95_latency_ms', 40, 85)
    expect(feed(d, 'p95_latency_ms', 1, 400, 40)).toEqual([])
    expect(feed(d, 'p95_latency_ms', 1, 85, 41)).toEqual([]) // back to normal: streak resets
    expect(feed(d, 'p95_latency_ms', 2, 400, 42)).toEqual([])
    const ev = feed(d, 'p95_latency_ms', 1, 400, 44)
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ kind: 'raised', alert: { method: 'zscore', service: 'orders-api', metric: 'p95_latency_ms' } })
  })

  it('does not alert on a small deviation (absolute floor), even when the z-score is high', () => {
    const d = new DetectorCore()
    feed(d, 'cpu_percent', 60, 20)
    expect(feed(d, 'cpu_percent', 10, 28, 60)).toEqual([]) // +8 points: below the 20 point floor
  })

  it('error-rate rule fires at once above 5 %', () => {
    const d = new DetectorCore()
    const ev = d.process({ service: 'gateway', metric: 'error_rate', value: 0.2, t: 1 })
    expect(ev[0]).toMatchObject({ kind: 'raised', alert: { method: 'rule' } })
    expect(ruleBreached('gateway', 'error_rate', 0.049)).toBe(false)
  })

  it('container_up == 0 raises a rule alert; the CPU rule needs 30 s above 90 %', () => {
    const d = new DetectorCore()
    expect(d.process({ service: 'postgres', metric: 'container_up', value: 0, t: 1 })[0].alert.method).toBe('rule')
    const d2 = new DetectorCore({ minSamples: 1000 }) // rules only
    let raised = 0
    for (let t = 0; t < 40; t++) raised += d2.process({ service: 'orders-api', metric: 'cpu_percent', value: 95, t }).filter((e) => e.kind === 'raised').length
    expect(raised).toBe(1)
    const first = new DetectorCore({ minSamples: 1000 })
    let at = -1
    for (let t = 0; t < 40 && at < 0; t++) if (first.process({ service: 'orders-api', metric: 'cpu_percent', value: 95, t }).length) at = t
    expect(at).toBe(30)
  })

  it('health_ok needs 3 failing cycles', () => {
    const d = new DetectorCore()
    expect(d.process({ service: 'redis', metric: 'health_ok', value: 0, t: 1 })).toEqual([])
    expect(d.process({ service: 'redis', metric: 'health_ok', value: 0, t: 2 })).toEqual([])
    expect(d.process({ service: 'redis', metric: 'health_ok', value: 0, t: 3 })[0].kind).toBe('raised')
  })

  it('keeps one active alert per (service, metric) and clears after 5 in-threshold samples', () => {
    const d = new DetectorCore()
    d.process({ service: 'gateway', metric: 'error_rate', value: 0.3, t: 1 })
    const upd = d.process({ service: 'gateway', metric: 'error_rate', value: 0.4, t: 2 })
    expect(upd[0].kind).toBe('updated')
    expect(d.activeAlerts()).toHaveLength(1)
    const kinds: string[] = []
    for (let t = 3; t < 3 + CLEAR_AFTER; t++) for (const e of d.process({ service: 'gateway', metric: 'error_rate', value: 0.005, t })) kinds.push(e.kind)
    expect(kinds).toEqual(['cleared'])
    expect(d.activeAlerts()).toHaveLength(0)
  })

  it('quarantines breaching samples so the baseline does not drift toward the anomaly', () => {
    const d = new DetectorCore()
    feed(d, 'p95_latency_ms', 60, 85)
    const before = d.baselineOf('orders-api', 'p95_latency_ms') as number
    feed(d, 'p95_latency_ms', 30, 600, 60)
    const after = d.baselineOf('orders-api', 'p95_latency_ms') as number
    expect(Math.abs(after - before)).toBeLessThan(5)
  })

  it('isWithinThreshold agrees with the rules', () => {
    const d = new DetectorCore()
    expect(d.isWithinThreshold('gateway', 'error_rate', 0.2)).toBe(false)
    expect(d.isWithinThreshold('gateway', 'error_rate', 0.01)).toBe(true)
  })
})
