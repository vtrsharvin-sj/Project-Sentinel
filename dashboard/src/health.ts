import { useStore, pendingEscalations } from './store'
import type { Tone } from './components/ui/Badge'
import type { Approval, Incident, Service } from './types'

export interface HealthSummary {
  tone: Tone
  /** Plain-English headline, e.g. "All systems healthy" or "2 issues need attention". */
  label: string
  issues: number
  noData: boolean
}

export function isPendingApproval(a: Approval): boolean {
  return a.status === 'pending'
}

/** Pure summary used by the top-bar pill and the Home page. */
export function summarizeHealth(
  services: Service[],
  incidents: Incident[],
  acknowledged: Record<string, true> = {},
): HealthSummary {
  if (services.length === 0) return { tone: 'neutral', label: 'Checking systems…', issues: 0, noData: true }
  const down = services.filter((s) => s.status === 'down').length
  const degraded = services.filter((s) => s.status === 'degraded').length
  const escalations = pendingEscalations({ incidents, acknowledged }).length
  const issues = down + degraded + escalations
  if (issues === 0) return { tone: 'healthy', label: 'All systems healthy', issues: 0, noData: false }
  return {
    tone: down > 0 || escalations > 0 ? 'critical' : 'warning',
    label: `${issues} ${issues === 1 ? 'issue needs' : 'issues need'} attention`,
    issues,
    noData: false,
  }
}

export function useHealthSummary(): HealthSummary {
  const services = useStore((s) => s.services)
  const incidents = useStore((s) => s.incidents)
  const acknowledged = useStore((s) => s.acknowledged)
  return summarizeHealth(services, incidents, acknowledged)
}

export function usePendingApprovalCount(): number {
  return useStore((s) => s.approvals.filter(isPendingApproval).length)
}
