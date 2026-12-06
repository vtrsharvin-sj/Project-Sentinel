export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected'

export type IncidentState =
  | 'open'
  | 'investigating'
  | 'awaiting_approval'
  | 'remediating'
  | 'verifying'
  | 'resolved'
  | 'escalated'

/** Reliability indicator from the SLO engine. It never decides `Service.status`. */
export interface ErrorBudget {
  error_budget_remaining_pct: number
  error_budget_status: 'ok' | 'low' | 'exhausted'
  burning?: boolean
}

export interface Service {
  name: string
  status: string
  criticality?: string
  error_budget?: ErrorBudget
  [key: string]: unknown
}

export interface Incident {
  id: string | number
  state: IncidentState
  severity?: number
  priority?: number
  acknowledged?: boolean
  summary?: string
  [key: string]: unknown
}

export interface Approval {
  id: string | number
  incident_id?: string | number
  status?: string
  [key: string]: unknown
}

export interface SentinelConfig {
  dry_run?: boolean
  dry_run_toggle_enabled?: boolean
  llm_available?: boolean
  llm_enabled?: boolean
  [key: string]: unknown
}

export interface Health {
  database?: string
  docker?: string
  llm?: string
  [key: string]: unknown
}

export type RealtimeEventType = 'metric' | 'alert' | 'incident' | 'approval' | 'audit'

export interface RealtimeEvent {
  type: RealtimeEventType
  data: any
}

