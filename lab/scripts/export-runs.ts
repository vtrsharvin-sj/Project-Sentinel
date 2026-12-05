/**
 * Runs the Lab engine headlessly and writes lab/scripts/data/sim_runs.json, the input of
 * make_figures.py. Same engine as the website, deterministic seeds, so the figures can be
 * regenerated exactly:  npm run figures:data
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runScenario } from '../src/engine/runner'
import { SCENARIOS } from '../src/engine/scenarios'
import { Simulator } from '../src/engine/simulator'
import { SERVICES, type MetricName, type ServiceName } from '../src/engine/types'

const here = dirname(fileURLToPath(import.meta.url))
const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1)
const TRACE_SEED = 7
const TRACE_METRICS: MetricName[] = ['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'disk_percent', 'pool_used_percent', 'cache_hit_ratio', 'container_up']

const scenarios: Record<string, unknown> = {}
const traces: Record<string, unknown> = {}

for (const sc of SCENARIOS) {
  const runs = SEEDS.map((seed) => {
    const { record } = runScenario(sc, { seed })
    return {
      seed,
      outcome: record.outcome,
      mttd: record.mttd,
      ttr: record.ttr,
      downtime: record.downtimeSeconds,
      attempts: record.attempts,
      onsetT: record.times.onsetT,
      detectedT: record.times.detectedT,
      actedT: record.times.actedT,
      recoveredT: record.times.recoveredT,
    }
  })
  scenarios[sc.id] = { name: sc.name, expectation: sc.expectation, service: sc.fault.service, fault: sc.fault.type, runs }

  if (sc.expectation !== 'recovers') continue
  // before = the same fault with nobody acting, after = Sentinel acting (same seed, same noise)
  const { record } = runScenario(sc, { seed: TRACE_SEED })
  const length = record.series.length
  const bare = new Simulator({ seed: TRACE_SEED, fault: sc.fault, load: sc.load })
  bare.advance(length)
  const keep: ServiceName[] = [...new Set<ServiceName>([sc.fault.service, 'gateway'])]
  const pick = (get: (s: ServiceName, m: MetricName) => number[]) => {
    const out: Record<string, Record<string, number[]>> = {}
    for (const s of keep) {
      out[s] = {}
      for (const m of TRACE_METRICS) {
        const values = get(s, m)
        if (values.some((v) => v !== 0)) out[s][m] = values
      }
    }
    return out
  }
  traces[sc.id] = {
    name: sc.name,
    service: sc.fault.service,
    seed: TRACE_SEED,
    length,
    times: record.times,
    downtime: record.downtime,
    with_sentinel: pick((s, m) => record.series.data[s][m]),
    without_sentinel: pick((s, m) => bare.ticks.map((t) => t.services[s][m])),
  }
}

void SERVICES
const out = {
  generator: 'lab/scripts/export-runs.ts (the Sentinel Lab engine, deterministic seeds)',
  seeds: SEEDS,
  trace_seed: TRACE_SEED,
  scenarios,
  traces,
}
const dir = join(here, 'data')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'sim_runs.json'), JSON.stringify(out))
console.log(`wrote ${join(dir, 'sim_runs.json')} (${Object.keys(scenarios).length} scenarios x ${SEEDS.length} seeds, ${Object.keys(traces).length} traces)`)
