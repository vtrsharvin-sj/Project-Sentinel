import { describe, expect, it } from 'vitest'
import { MAX_RUNS, STORAGE_KEY, clearRuns, deleteRun, exportRuns, importRuns, loadRuns, parseImport, saveRun, summarize, validateRunRecord, type KeyValueStore } from './history'
import { buildPythonScript, embeddedData, pythonFileName } from './pyexport'
import { runScenario } from './runner'
import { getScenario } from './scenarios'
import type { Scenario } from './types'
import type { RunRecord } from './record'

class MemStore implements KeyValueStore {
  data = new Map<string, string>()
  limit = Infinity
  getItem(k: string) {
    return this.data.get(k) ?? null
  }
  setItem(k: string, v: string) {
    if (v.length > this.limit) throw new DOMException('quota', 'QuotaExceededError')
    this.data.set(k, v)
  }
  removeItem(k: string) {
    this.data.delete(k)
  }
}

const make = (id: string, scenario = 'cpu_hog', seed = 1): RunRecord => ({ ...runScenario(getScenario(scenario) as Scenario, { seed }).record, id })

describe('run history in localStorage', () => {
  it('saves, loads (newest first), replaces by id and deletes', () => {
    const s = new MemStore()
    saveRun(make('a'), s)
    saveRun(make('b', 'crash'), s)
    expect(loadRuns(s).map((r) => r.id)).toEqual(['b', 'a'])
    saveRun({ ...make('a'), seed: 77 }, s)
    expect(loadRuns(s).map((r) => [r.id, r.seed])).toEqual([['a', 77], ['b', 1]])
    deleteRun('a', s)
    expect(loadRuns(s).map((r) => r.id)).toEqual(['b'])
    clearRuns(s)
    expect(loadRuns(s)).toEqual([])
  })

  it('round-trips everything a run holds (scenario, timeline, metrics, decisions, times, outcome)', () => {
    const s = new MemStore()
    const run = make('r1', 'bad_deploy')
    saveRun(run, s)
    const back = loadRuns(s)[0]
    expect(back.outcome).toBe(run.outcome)
    expect(back.times).toEqual(run.times)
    expect(back.timeline).toEqual(run.timeline)
    expect(back.decisions).toEqual(run.decisions)
    expect(back.series.data.gateway.error_rate).toEqual(run.series.data.gateway.error_rate)
    expect(back.scenario.fault).toMatchObject({ type: 'bad_deploy', service: 'orders-api' })
    expect(back.approvals[0]).toMatchObject({ action: 'rollback', status: 'approved' })
    expect(back.mttd).toBe(run.mttd)
    expect(back.ttr).toBe(run.ttr)
  })

  it('keeps at most MAX_RUNS runs and drops the oldest when the browser quota is hit', () => {
    const s = new MemStore()
    for (let i = 0; i < MAX_RUNS + 3; i++) saveRun(make(`r${i}`), s)
    expect(loadRuns(s)).toHaveLength(MAX_RUNS)
    const one = JSON.stringify([make('x')]).length
    s.limit = one * 2.5
    const res = saveRun(make('new'), s)
    expect(res.ok).toBe(true)
    expect(res.dropped).toBeGreaterThan(0)
    expect(loadRuns(s)[0].id).toBe('new')
  })

  it('survives corrupt storage and a missing store', () => {
    const s = new MemStore()
    s.data.set(STORAGE_KEY, '{not json')
    expect(loadRuns(s)).toEqual([])
    s.data.set(STORAGE_KEY, JSON.stringify([{ nonsense: true }, 5, null]))
    expect(loadRuns(s)).toEqual([])
    expect(loadRuns(null)).toEqual([])
    expect(saveRun(make('x'), null).ok).toBe(false)
  })
})

describe('JSON export and import', () => {
  it('exports a file that imports back to the same runs', () => {
    const runs = [make('a'), make('b', 'crash')]
    const parsed = parseImport(exportRuns(runs))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.runs.map((r) => r.id)).toEqual(['a', 'b'])
    expect(parsed.runs[1].timeline).toEqual(runs[1].timeline)
    const s = new MemStore()
    expect(importRuns(parsed.runs, s)).toEqual({ added: 2, duplicates: 0 })
    expect(importRuns(parsed.runs, s)).toEqual({ added: 0, duplicates: 2 })
    expect(loadRuns(s)).toHaveLength(2)
  })

  it('rejects files that are not a history export, are invalid JSON or are too large', () => {
    expect(parseImport('nope').ok).toBe(false)
    expect(parseImport(JSON.stringify({ format: 'something-else', runs: [] })).ok).toBe(false)
    expect(parseImport(JSON.stringify([1, 2])).ok).toBe(false)
    expect(parseImport(' '.repeat(13_000_000)).ok).toBe(false)
  })

  it('skips malformed or hostile runs but keeps the good ones', () => {
    const good = JSON.parse(exportRuns([make('good')])).runs[0]
    const bad1 = { ...good, id: '../../etc/passwd' }
    const bad2 = { ...good, id: 'b2', outcome: 'exploded' }
    const bad3 = { ...good, id: 'b3', series: { length: 5, data: { gateway: { cpu_percent: [1, 2] } } } }
    const bad4 = { ...good, id: 'b4', series: { length: 3, data: { gateway: { cpu_percent: [1, 'x', 3] } } } }
    const parsed = parseImport(JSON.stringify({ format: 'sentinel-lab-history', version: 1, runs: [good, bad1, bad2, bad3, bad4, 7] }))
    expect(parsed.ok && parsed.runs.map((r) => r.id)).toEqual(['good'])
    expect(parsed.ok && parsed.skipped).toBe(5)
  })

  it('cleans imported text and clamps numbers', () => {
    const raw = JSON.parse(exportRuns([make('c')])).runs[0]
    raw.scenario.name = '<img src=x onerror=alert(1)>Evil'
    raw.scenario.fault.severity = 99
    raw.timeline[0].text = '<script>alert(1)</script>boom'
    raw.decisions[0].detail = 'api_key=supersecret123'
    const r = validateRunRecord(raw) as RunRecord
    expect(r.scenario.name).toBe('Evil')
    expect(r.scenario.fault.severity).toBe(5)
    expect(r.timeline[0].text).toBe('alert(1) boom')
    expect(r.decisions[0].detail).toContain('[REDACTED]')
  })

  it('caps the number of imported runs', () => {
    const run = JSON.parse(exportRuns([make('x')])).runs[0]
    const many = Array.from({ length: 80 }, (_, i) => ({ ...run, id: `m${i}` }))
    const parsed = parseImport(JSON.stringify({ format: 'sentinel-lab-history', version: 1, runs: many }))
    expect(parsed.ok && parsed.runs.length).toBeLessThanOrEqual(50)
  })
})

describe('run comparison summary', () => {
  it('computes success rate and mean time-to-recover per scenario', () => {
    const runs = [make('a', 'cpu_hog', 1), make('b', 'cpu_hog', 2), make('c', 'corrupted_volume', 1), { ...make('d', 'crash', 1), outcome: 'escalated' as const, ttr: null }]
    const stats = summarize(runs)
    const cpu = stats.find((s) => s.scenarioId === 'cpu_hog')!
    expect(cpu).toMatchObject({ runs: 2, recovered: 2, successRate: 1 })
    expect(cpu.meanTtr).toBeGreaterThan(20)
    expect(stats.find((s) => s.scenarioId === 'corrupted_volume')).toMatchObject({ successRate: 0, meanTtr: null })
    expect(stats.find((s) => s.scenarioId === 'crash')?.successRate).toBe(0)
  })
})

describe('Matplotlib script export', () => {
  const run = make('py', 'memory_leak', 4)

  it('embeds the run data and produces a runnable-looking script', () => {
    const py = buildPythonScript(run)
    expect(py).toContain('import matplotlib')
    expect(py).toContain('import numpy as np')
    expect(py).toContain("if __name__ == \"__main__\":")
    expect(py).toContain('RUN = json.loads(')
    expect(py).toContain('axvspan') // downtime shading
    expect(py).toContain('axvline') // markers
    expect(py).toContain('pip install matplotlib numpy')
    const data = JSON.parse(embeddedData(run))
    expect(data.series.gateway.p95_latency_ms).toEqual(run.series.data.gateway.p95_latency_ms)
    expect(data.series.redis.cache_hit_ratio).toBeDefined()
    expect(data.series.gateway.cache_hit_ratio).toBeUndefined()
    expect(data.times.onsetT).toBe(run.times.onsetT)
    expect(data.ttr).toBe(run.ttr)
    expect(pythonFileName(run)).toBe('sentinel-lab-memory_leak-seed4.py')
  })

  it('keeps hostile characters out of code positions', () => {
    const evil: RunRecord = { ...run, scenario: { ...run.scenario, name: 'x"""\nimport os; os.system("boom")' }, timeline: [{ t: 1, kind: 'note', text: "it's ''' tricky" }] }
    const py = buildPythonScript(evil)
    expect(py.split("'''").length).toBe(3) // only the two delimiters of the data literal
    expect(py.split('"""').length).toBe(3) // only the module docstring's own delimiters
    expect(py.split('\n')[1]).not.toContain('os.system("')
  })
})
