import { create } from 'zustand'
import type {
  Approval,
  ConnectionState,
  Health,
  Incident,
  RealtimeEvent,
  SentinelConfig,
  Service,
} from './types'

export interface AuditEvent {
  [key: string]: unknown
}

export interface SentinelState {
  services: Service[]
  incidents: Incident[]
  approvals: Approval[]
  config: SentinelConfig
  health: Health
  audit: AuditEvent[]
  /** Latest metric sample per service/metric key, updated from the stream. */
  metrics: Record<string, { ts?: number; value: number }>
  connection: ConnectionState
  acknowledged: Record<string, true>

  setConnection: (c: ConnectionState) => void
  setServices: (s: Service[]) => void
  setIncidents: (i: Incident[]) => void
  setApprovals: (a: Approval[]) => void
  setConfig: (c: SentinelConfig) => void
  setHealth: (h: Health) => void
  acknowledge: (id: string | number) => void
  applyEvent: (e: RealtimeEvent) => void
}

function upsert<T extends { id: string | number }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => String(x.id) === String(item.id))
  if (i === -1) return [item, ...list]
  const next = list.slice()
  next[i] = { ...list[i], ...item }
  return next
}

export const useStore = create<SentinelState>((set) => ({
  services: [],
  incidents: [],
  approvals: [],
  config: {},
  health: {},
  audit: [],
  metrics: {},
  connection: 'disconnected',
  acknowledged: {},

  setConnection: (connection) => set({ connection }),
  setServices: (services) => set({ services }),
  setIncidents: (incidents) => set({ incidents }),
  setApprovals: (approvals) => set({ approvals }),
  setConfig: (config) => set({ config }),
  setHealth: (health) => set({ health }),
  acknowledge: (id) => set((s) => ({ acknowledged: { ...s.acknowledged, [String(id)]: true } })),

  applyEvent: (e) =>
    set((s) => {
      const d = e.data
      if (!d) return {}
      switch (e.type) {
        case 'incident':
          return { incidents: upsert(s.incidents, d as Incident) }
        case 'approval':
          return { approvals: upsert(s.approvals, d as Approval) }
        case 'audit':
          return { audit: [d, ...s.audit].slice(0, 500) }
        case 'metric':
          if (d.service && d.metric)
            return { metrics: { ...s.metrics, [`/${d.metric}`]: { ts: d.ts, value: d.value } } }
          return {}
        default:
          return {}
      }
    }),
}))

/** Incidents that escalated and still need an operator acknowledgement. */
export function pendingEscalations(s: Pick<SentinelState, 'incidents' | 'acknowledged'>): Incident[] {
  return s.incidents.filter(
    (i) => i.state === 'escalated' && !i.acknowledged && !s.acknowledged[String(i.id)],
  )
}

