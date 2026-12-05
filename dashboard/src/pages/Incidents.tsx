import { useMemo } from 'react'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { SeverityBar, StateChip, TypeBadge, timeSince, useNow } from '../components/IncidentParts'
import { useStore } from '../store'
import type { Incident } from '../types'

const TERMINAL = ['resolved', 'escalated']

/** Active incidents by rank (severity desc, oldest first), finished ones after, newest first. */
export function sortIncidents(list: Incident[]): Incident[] {
  const num = (v: unknown, d = 0) => (typeof v === 'number' ? v : d)
  const active = list
    .filter((i) => !TERMINAL.includes(i.state))
    .sort(
      (a, b) =>
        num(b.severity) - num(a.severity) ||
        num(a.created_ts) - num(b.created_ts) ||
        Number(a.id) - Number(b.id),
    )
  const done = list
    .filter((i) => TERMINAL.includes(i.state))
    .sort((a, b) => num(b.created_ts) - num(a.created_ts) || Number(b.id) - Number(a.id))
  return [...active, ...done]
}

export default function Incidents() {
  const incidents = useStore((s) => s.incidents)
  const now = useNow()
  const sorted = useMemo(() => sortIncidents(incidents), [incidents])
  const [params] = useSearchParams()
  const linked = params.get('id')
  // Copilot citation links use /incidents?id=<n>: open that incident.
  if (linked && /^\d+$/.test(linked)) return <Navigate to={`/incidents/${linked}`} replace />

  return (
    <div>
      <h2 className="page-title">Incidents</h2>
      {sorted.length === 0 ? (
        <div className="card muted">No incidents. All services look healthy.</div>
      ) : (
        <div className="incident-list">
          {sorted.map((i, idx) => {
            const services = Array.isArray(i.services) ? (i.services as string[]) : []
            const finished = TERMINAL.includes(i.state)
            return (
              <Link key={String(i.id)} to={`/incidents/${i.id}`} className={`card incident-row${finished ? ' finished' : ''}`}>
                <span className="rank">{finished ? '' : `#${idx + 1}`}</span>
                <span className="incident-main">
                  <strong>Incident {String(i.id)}</strong>
                  <span className="muted">{i.root_candidate ? `Root candidate: ${String(i.root_candidate)}` : ' '}</span>
                  <span className="svc-list">
                    {services.map((s) => (
                      <span key={s} className="chip svc">
                        {s}
                      </span>
                    ))}
                  </span>
                </span>
                <SeverityBar severity={i.severity} />
                <span className="badges">
                  <StateChip state={i.state} />
                  <TypeBadge type={typeof i.type === 'string' ? i.type : undefined} />
                </span>
                <span className="muted since">{timeSince(i.created_ts as number | undefined, now)}</span>
              </Link>
            )
          })}
        </div>
      )}
    </div>
  )
}
