import { API_BASE, ApiError, getAuthToken, request } from './api'

export interface IncidentAlert {
  id: number
  service: string
  metric: string
  observed?: number | null
  baseline?: number | null
  method?: string | null
  state: string
  first_ts: number
  last_ts: number
}

export interface RootCause {
  root_cause: string
  category: string
  affected_service: string
  confidence: number
  evidence: string[]
  recommended_action_type: string
}

export interface ActionOutcome {
  id?: number | null
  type: string
  target: string
  reason?: string
  status: string
  attempt?: number
  created_ts?: number | null
  approval_status?: string | null
  approval_operator?: string | null
}

export interface VerificationOutcome {
  ts: number
  passed?: boolean | null
  detail?: string
}

export interface ImpactPreview {
  action_type?: string
  target?: string
  dependents?: string[]
  dependent_details?: { service: string; criticality?: number }[]
  disruption?: {
    kind?: string
    min_seconds?: number | null
    max_seconds?: number | null
    description?: string
  }
  blast_radius?: number
  text?: string
}

export interface ApprovalItem {
  id: number | string
  action_id?: number
  incident_id?: number | string | null
  status?: string
  operator?: string | null
  decided_ts?: number | null
  expires_ts?: number | null
  reason?: string | null
  impact_preview?: ImpactPreview | null
  created_ts?: number | null
}

export interface IncidentDetailData {
  incident: {
    id: number
    state: string
    severity?: number
    rank?: number | null
    root_candidate?: string | null
    created_ts: number
    resolved_ts?: number | null
    type?: string
    services: string[]
  }
  alerts: IncidentAlert[]
  report: RootCause | null
  report_source: { source?: string | null; model?: string | null; created_ts?: number } | null
  summary: string
  status: string
  actions: ActionOutcome[]
  approvals: ApprovalItem[]
  verification: VerificationOutcome | null
  time_to_detect?: number | null
  time_to_recovery?: number | null
  acknowledged: { operator?: string | null; ts?: number } | null
}

export interface SimilarIncident {
  id?: number
  incident_id?: number
  service?: string | null
  category?: string | null
  root_cause?: string | null
  action?: string | null
  outcome?: string | null
  ttr_seconds?: number | null
  [key: string]: unknown
}

export interface TimelineItem {
  ts: number
  kind: string
  title: string
  detail?: string
}

export interface AgentMessageItem {
  id: number
  ts: number
  sender?: string | null
  recipient?: string | null
  message_type: string
  payload?: Record<string, unknown>
}

export interface ReviewData {
  incident_id: number
  source: string
  model?: string | null
  what_happened?: string
  impact?: string
  root_cause?: string
  actions_taken?: string
  what_worked?: string
  what_didnt?: string
  follow_up?: string
  outcome?: string
}

export const incidentApi = {
  detail: (id: string | number) => request<IncidentDetailData>(`/incidents/${id}`),
  similar: (id: string | number) => request<SimilarIncident[]>(`/incidents/${id}/similar`),
  timeline: (id: string | number) => request<TimelineItem[]>(`/incidents/${id}/timeline`),
  review: (id: string | number) => request<ReviewData>(`/incidents/${id}/review`),
  activity: (id: string | number) => request<AgentMessageItem[]>(`/agents/${id}/activity`),
  impact: (approvalId: string | number) =>
    request<{ impact: ImpactPreview }>(`/approvals/${approvalId}/impact`),
}

/** Download the incident report (Markdown or JSON) with the auth header and save it as a file. */
export async function downloadReport(id: string | number, format: 'md' | 'json'): Promise<void> {
  const token = await getAuthToken()
  const res = await fetch(`${API_BASE}/incidents/${id}/report?format=${format}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  if (!res.ok) throw new ApiError(res.status, `Report download failed (${res.status})`)
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `incident-${id}-report.${format === 'md' ? 'md' : 'json'}`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}
