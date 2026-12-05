export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected'

export type IncidentState =
  | 'open'
  | 'investigating'
  | 'awaiting_approval'
  | 'remediating'
  | 'verifying'
  | 'resolved'
  | 'escalated'

export interface Service {
  name: string
  status: string
  criticality?: string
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
  llm_model?: string | null
  [key: string]: unknown
}

export interface Health {
  database?: string
  docker?: string
  llm?: string
  llm_model?: string | null
  [key: string]: unknown
}

export type RealtimeEventType = 'metric' | 'alert' | 'incident' | 'approval' | 'audit'

export interface RealtimeEvent {
  type: RealtimeEventType
  data: any
}

