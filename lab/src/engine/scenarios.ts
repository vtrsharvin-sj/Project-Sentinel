import { FAULT_LIBRARY, defaultFault } from './faults'
import type { Scenario } from './types'
import { FAULT_TYPES } from './types'

const NARRATIVE: Record<(typeof FAULT_TYPES)[number], string> = {
  cpu_hog: 'A runaway job starts burning the processor on orders-api. Pages get slow and the queue grows.',
  memory_leak: 'Since the last release orders-api never frees some memory. Usage climbs a little every second until the service chokes.',
  latency: 'Everything on orders-api suddenly takes about half a second longer. CPU and memory look normal, which makes it hard to see why.',
  crash: 'The orders-api process dies. Checkout stops working and the gateway returns errors.',
  dependency_down: 'The database stops. orders-api cannot read or write, so it starts failing, and so does the gateway in front of it.',
  bad_deploy: 'A new release of orders-api goes live with a bug. Errors start right after the release and a restart will not help.',
  disk_full: 'The database volume fills up. Writes fail and orders-api reports errors because it cannot save orders.',
  pool_exhaustion: 'orders-api keeps database connections open and runs out of them. New requests wait in line and then time out.',
  dns_timeout: 'orders-api cannot resolve the names of the services it calls. Calls hang until they time out.',
  cache_eviction: 'The cache runs out of memory and throws entries away. Most lookups miss and the database takes the extra load.',
}

const ROOT: Record<(typeof FAULT_TYPES)[number], string> = {
  cpu_hog: 'A runaway process is saturating the CPU of orders-api.',
  memory_leak: 'orders-api leaks memory and approaches its limit.',
  latency: 'orders-api responses are slow although its resources are normal.',
  crash: 'The orders-api container crashed.',
  dependency_down: 'postgres is down and orders-api cannot reach it.',
  bad_deploy: 'The latest orders-api release is faulty.',
  disk_full: 'The postgres data volume is full.',
  pool_exhaustion: 'The orders-api database connection pool is exhausted.',
  dns_timeout: 'orders-api cannot resolve service names (DNS timeouts).',
  cache_eviction: 'The redis cache is evicting keys, so most lookups miss.',
}

const fromFault = (type: (typeof FAULT_TYPES)[number]): Scenario => {
  const def = FAULT_LIBRARY[type]
  const fault = defaultFault(type)
  return {
    id: type,
    name: def.label,
    narrative: NARRATIVE[type],
    source: 'library',
    fault,
    load: 'wave',
    expectedRootCause: ROOT[type],
    plausibleFixes: Object.keys(def.remedies) as Scenario['plausibleFixes'],
    expectation: 'recovers',
  }
}

/** Ten scenarios (six mirror the real project) plus one that cannot be fixed and must escalate. */
export const SCENARIOS: Scenario[] = [
  ...FAULT_TYPES.map(fromFault),
  {
    id: 'corrupted_volume',
    name: 'Corrupted data volume',
    narrative:
      'The database volume is corrupted. Restarting does not help and cutting the database off does not help either. Sentinel should try its allowed actions, then hand over to a person.',
    source: 'library',
    fault: { ...defaultFault('dependency_down'), severity: 4, unfixable: true },
    load: 'wave',
    expectedRootCause: 'postgres cannot start from a corrupted volume; a person must restore it from backup.',
    plausibleFixes: [],
    expectation: 'escalates',
  },
]

export const DEFAULT_SCENARIO_ID = 'cpu_hog'

export function getScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id)
}
