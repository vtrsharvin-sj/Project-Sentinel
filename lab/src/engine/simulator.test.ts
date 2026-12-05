import { describe, expect, it } from 'vitest'
import { FAULT_LIBRARY, defaultFault } from './faults'
import { runHealthy } from './runner'
import { SCENARIOS } from './scenarios'
import { APPLICABLE, BASE, Simulator } from './simulator'
import { Rng } from './rng'
import { FAULT_TYPES, SERVICES, WARMUP_SECONDS, type FaultSpec, type FaultType, type LoadPattern, type MetricName } from './types'

const sim = (fault: FaultSpec, seed = 1, load: LoadPattern = 'wave') => {
  const s = new Simulator({ seed, fault, load })
  return s
}
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const col = (s: Simulator, svc: (typeof SERVICES)[number], m: MetricName, from: number, to: number) =>
  s.ticks.slice(from, to).map((t) => t.services[svc][m])

describe('Rng', () => {
  it('is deterministic and uniform enough', () => {
    const a = new Rng(42)
    const b = new Rng(42)
    const xs = Array.from({ length: 1000 }, () => a.next())
    expect(xs).toEqual(Array.from({ length: 1000 }, () => b.next()))
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...xs)).toBeLessThan(1)
    expect(avg(xs)).toBeGreaterThan(0.45)
    expect(avg(xs)).toBeLessThan(0.55)
  })
})

describe('Simulator: determinism and shape', () => {
  it('same seed gives identical metrics, different seed does not', () => {
    const f = defaultFault('cpu_hog')
    const a = sim(f, 7)
    const b = sim(f, 7)
    const c = sim(f, 8)
    a.advance(120)
    b.advance(120)
    c.advance(120)
    expect(a.ticks).toEqual(b.ticks)
    expect(a.ticks).not.toEqual(c.ticks)
  })

  it('emits every metric each second with realistic healthy values and noise', () => {
    const s = sim(defaultFault('cpu_hog'), 3)
    s.advance(WARMUP_SECONDS)
    expect(s.ticks).toHaveLength(WARMUP_SECONDS)
    for (const svc of SERVICES) {
      const cpu = col(s, svc, 'cpu_percent', 0, WARMUP_SECONDS)
      expect(Math.abs(avg(cpu) - BASE[svc].cpu)).toBeLessThan(BASE[svc].cpu * 0.5 + 2)
      expect(new Set(cpu).size).toBeGreaterThan(5) // noise, not a flat line
      for (const m of APPLICABLE[svc]) expect(Number.isFinite(s.ticks[10].services[svc][m])).toBe(true)
      expect(col(s, svc, 'container_up', 0, WARMUP_SECONDS).every((v) => v === 1)).toBe(true)
    }
  })

  it('load patterns differ: steady is flat, spiky has bursts', () => {
    const a = new Simulator({ seed: 5, fault: defaultFault('cpu_hog'), load: 'steady' })
    const b = new Simulator({ seed: 5, fault: defaultFault('cpu_hog'), load: 'spiky' })
    const loads = (s: Simulator) => Array.from({ length: 600 }, (_, t) => s.loadFactor(t))
    expect(new Set(loads(a)).size).toBe(1)
    expect(Math.max(...loads(b))).toBeGreaterThan(1.08)
  })

  it.each(['steady', 'wave', 'spiky'] as const)('raises no false alert on a healthy system (%s load, 6 seeds)', (pattern) => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const agent = runHealthy({ ...SCENARIOS[0], load: pattern }, seed, 400)
      expect([...agent.alertRecords.values()].map((a) => `${a.service}.${a.metric}`)).toEqual([])
    }
  })
})

describe('Simulator: fault signatures', () => {
  const onset = (f: FaultSpec) => WARMUP_SECONDS + f.onsetSeconds
  const run = (type: FaultType, patch: Partial<FaultSpec> = {}, seconds = 140) => {
    const f = { ...defaultFault(type), ...patch }
    const s = sim(f, 11)
    s.advance(onset(f) + seconds)
    return { s, f, o: onset(f) }
  }

  it('cpu_hog saturates the CPU of its service', () => {
    const { s, f, o } = run('cpu_hog')
    expect(avg(col(s, f.service, 'cpu_percent', o + 15, o + 40))).toBeGreaterThan(85)
    expect(avg(col(s, f.service, 'p95_latency_ms', o + 15, o + 40))).toBeGreaterThan(BASE[f.service].lat * 2)
  })

  it('memory_leak grows memory monotonically (gradually)', () => {
    const { s, f, o } = run('memory_leak', {}, 70)
    const mem = col(s, f.service, 'memory_percent', o, o + 70)
    const smooth = mem.map((_, i) => avg(mem.slice(Math.max(0, i - 4), i + 1)))
    for (let i = 5; i < smooth.length; i++) expect(smooth[i]).toBeGreaterThan(smooth[i - 5] - 0.5)
    expect(mem[mem.length - 1]).toBeGreaterThan(BASE[f.service].mem + 30)
  })

  it('latency raises p95 without touching CPU or memory much', () => {
    const { s, f, o } = run('latency')
    expect(avg(col(s, f.service, 'p95_latency_ms', o + 15, o + 40))).toBeGreaterThan(400)
    expect(avg(col(s, f.service, 'cpu_percent', o + 15, o + 40))).toBeLessThan(40)
  })

  it('crash stops the container and the gateway fails', () => {
    const { s, f, o } = run('crash')
    expect(col(s, f.service, 'container_up', o + 10, o + 30).every((v) => v === 0)).toBe(true)
    expect(avg(col(s, 'gateway', 'error_rate', o + 10, o + 30))).toBeGreaterThan(0.9)
  })

  it('a postgres failure raises orders-api errors and gateway latency (dependency propagation)', () => {
    const { s, o } = run('dependency_down')
    expect(avg(col(s, 'orders-api', 'error_rate', o + 10, o + 30))).toBeGreaterThan(0.9)
    expect(avg(col(s, 'gateway', 'p95_latency_ms', o + 10, o + 30))).toBeGreaterThan(1000)
    expect(avg(col(s, 'redis', 'error_rate', o + 10, o + 30))).toBeLessThan(0.05)
  })

  it('slow postgres slows orders-api and the gateway on top of it', () => {
    const { s, o } = run('latency', { service: 'postgres' })
    const base = avg(col(s, 'orders-api', 'p95_latency_ms', 10, 40))
    expect(avg(col(s, 'orders-api', 'p95_latency_ms', o + 15, o + 40))).toBeGreaterThan(base + 200)
    expect(avg(col(s, 'gateway', 'p95_latency_ms', o + 15, o + 40))).toBeGreaterThan(avg(col(s, 'gateway', 'p95_latency_ms', 10, 40)) + 150)
  })

  it('bad_deploy produces errors and logs a deployment event', () => {
    const { s, o } = run('bad_deploy')
    expect(avg(col(s, 'orders-api', 'error_rate', o + 10, o + 30))).toBeGreaterThan(0.2)
    expect(s.events.some((e) => e.type === 'deployment' && e.detail.kind === 'deploy' && e.t === o)).toBe(true)
  })

  it('disk_full fills the disk and then errors appear', () => {
    const { s, f, o } = run('disk_full')
    expect(Math.max(...col(s, f.service, 'disk_percent', o, o + 80))).toBeGreaterThan(97)
    expect(avg(col(s, 'orders-api', 'error_rate', o + 60, o + 90))).toBeGreaterThan(0.2)
  })

  it('pool_exhaustion saturates the pool', () => {
    const { s, o } = run('pool_exhaustion')
    expect(Math.max(...col(s, 'orders-api', 'pool_used_percent', o, o + 80))).toBeGreaterThan(95)
  })

  it('dns_timeout adds latency and errors on the service', () => {
    const { s, f, o } = run('dns_timeout')
    expect(avg(col(s, f.service, 'p95_latency_ms', o + 15, o + 40))).toBeGreaterThan(700)
    expect(avg(col(s, f.service, 'error_rate', o + 15, o + 40))).toBeGreaterThan(0.05)
  })

  it('cache_eviction drops the hit ratio and slows orders-api', () => {
    const { s, o } = run('cache_eviction')
    expect(avg(col(s, 'redis', 'cache_hit_ratio', o + 50, o + 80))).toBeLessThan(0.4)
    expect(avg(col(s, 'orders-api', 'p95_latency_ms', o + 50, o + 80))).toBeGreaterThan(BASE['orders-api'].lat + 80)
  })

  it('every library fault has an onset, a ramp and log lines', () => {
    for (const t of FAULT_TYPES) {
      const d = FAULT_LIBRARY[t]
      expect(d.logs.length).toBeGreaterThanOrEqual(3)
      expect(['sudden', 'gradual']).toContain(d.defaultRamp)
      expect(d.defaultOnset).toBeGreaterThanOrEqual(0)
      const { s, f } = run(t, {}, 20)
      expect(s.logs.some((l) => l.service === f.service && l.level === 'error')).toBe(true)
    }
  })

  it('AI symptom multipliers shape the metrics of the faulty service', () => {
    const f: FaultSpec = { ...defaultFault('latency'), multipliers: { cpu_percent: 3.5 } }
    const s = sim(f, 4)
    s.advance(onset(f) + 40)
    expect(avg(col(s, f.service, 'cpu_percent', onset(f) + 20, onset(f) + 40))).toBeGreaterThan(55)
  })

  it('restart clears a transient fault but not a bad deploy; rollback clears the deploy', () => {
    const f = defaultFault('bad_deploy')
    const s = sim(f, 2)
    s.advance(onset(f) + 20)
    s.applyAction('restart', 'orders-api')
    s.advance(30)
    expect(avg(col(s, 'orders-api', 'error_rate', s.t - 10, s.t))).toBeGreaterThan(0.2)
    s.applyAction('rollback', 'orders-api')
    s.advance(40)
    expect(avg(col(s, 'orders-api', 'error_rate', s.t - 10, s.t))).toBeLessThan(0.05)
    expect(s.events.some((e) => e.detail.kind === 'rollback')).toBe(true)
  })

  it('scale lowers per-replica load and refuses non-scalable services', () => {
    const s = sim(defaultFault('cpu_hog'), 2)
    s.advance(onset(defaultFault('cpu_hog')) + 25)
    expect(s.applyAction('scale', 'postgres').ok).toBe(false)
    const hot = avg(col(s, 'orders-api', 'cpu_percent', s.t - 5, s.t))
    expect(s.applyAction('scale', 'orders-api').ok).toBe(true)
    s.advance(20)
    expect(avg(col(s, 'orders-api', 'cpu_percent', s.t - 5, s.t))).toBeLessThan(hot * 0.5)
    expect(s.replicas['orders-api']).toBe(3)
  })

  it('isolating redis contains a cache fault without errors; isolating postgres does not help', () => {
    const f = defaultFault('cache_eviction')
    const s = sim(f, 2)
    s.advance(onset(f) + 60)
    s.applyAction('isolate', 'redis')
    s.advance(20)
    expect(avg(col(s, 'gateway', 'error_rate', s.t - 5, s.t))).toBeLessThan(0.05)
    const t = sim(defaultFault('dependency_down'), 2)
    t.advance(onset(defaultFault('dependency_down')) + 20)
    t.applyAction('isolate', 'postgres')
    t.advance(10)
    expect(avg(col(t, 'gateway', 'error_rate', t.t - 5, t.t))).toBeGreaterThan(0.9)
  })
})
