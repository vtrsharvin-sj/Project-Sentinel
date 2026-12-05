import type { LucideIcon } from 'lucide-react'
import { Cpu, DatabaseZap, MemoryStick, PackageX, Power, Timer } from 'lucide-react'
import { isActiveIncident } from './homeModel'
import type { Incident } from './types'

/** Scenario names understood by POST /api/demo/run (backend/sentinel/demo.py SCENARIO_SPECS). */
export type QuickId = 'cpu_hog' | 'memory_hog' | 'latency' | 'crash' | 'database_failure' | 'bad_deployment'

export interface QuickScenario {
  id: QuickId
  /** Plain-language label shown on the button. */
  label: string
  icon: LucideIcon
  /** One sentence on what will really happen, shown as a tooltip and in the confirmation dialog. */
  tooltip: string
  /** Rough time to full recovery. */
  estimate: string
  needsApproval?: boolean
}

export const QUICK_SCENARIOS: QuickScenario[] = [
  {
    id: 'cpu_hog',
    label: 'Overload a service',
    icon: Cpu,
    tooltip: 'Makes the demo orders service use far too much CPU. Sentinel finds the cause and restarts it.',
    estimate: 'about 1 min',
  },
  {
    id: 'memory_hog',
    label: 'Leak memory',
    icon: MemoryStick,
    tooltip: 'Makes the demo orders service hold on to memory like a leak. Sentinel restarts it before it runs out.',
    estimate: 'about 1 min',
  },
  {
    id: 'latency',
    label: 'Slow responses',
    icon: Timer,
    tooltip: 'Adds a delay to every answer of the demo orders service. Sentinel finds why it is slow and fixes it.',
    estimate: 'about 1 min',
  },
  {
    id: 'crash',
    label: 'Crash a service',
    icon: Power,
    tooltip: 'Stops the demo orders service suddenly. Sentinel notices it is down and brings it back.',
    estimate: 'about 1 min',
  },
  {
    id: 'database_failure',
    label: 'Take the database down',
    icon: DatabaseZap,
    tooltip: 'Stops the demo database. Sentinel traces the errors back to it and starts it again.',
    estimate: 'about 1 min',
  },
  {
    id: 'bad_deployment',
    label: 'Release a bad update',
    icon: PackageX,
    tooltip: 'Deploys a faulty version of the demo orders service. Sentinel proposes a rollback and waits for your OK.',
    estimate: 'about 1-2 min, needs your OK',
    needsApproval: true,
  },
]

export function quickScenario(id: string): QuickScenario | undefined {
  return QUICK_SCENARIOS.find((s) => s.id === id)
}

/** Incidents that are still being handled. Early-warning (predicted) ones do not block a new run. */
export function openIncidents(incidents: Incident[]): Incident[] {
  return incidents.filter((i) => isActiveIncident(i) && i.type !== 'predicted')
}

export interface DisabledInput {
  signedIn: boolean
  /** A demo run is in progress (reported by the server or started by this page). */
  demoRunning: boolean
  /** Number of incidents still open. */
  openCount: number
  /** Status of the demo service itself, when known. */
  demoAvailable?: boolean
}

/**
 * Why the scenario buttons are off, in plain language, or null when they can be used.
 * Order matters: signing in first, then a running demo, then open incidents.
 */
export function disabledReason(i: DisabledInput): string | null {
  if (!i.signedIn) return 'Sign in to run a scenario. Only signed-in operators can break the demo application.'
  if (i.demoAvailable === false) return 'The demo is not available on this server right now.'
  if (i.demoRunning) return 'A demo is already running. Wait for it to finish, then pick the next scenario.'
  if (i.openCount > 0) {
    return i.openCount === 1
      ? 'One problem is still open. Let Sentinel finish it first, so the new test starts from a clean state.'
      : `${i.openCount} problems are still open. Let Sentinel finish them first, so the new test starts from a clean state.`
  }
  return null
}
