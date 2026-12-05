import { useState } from 'react'

export interface AuditEntry {
  id?: number | string
  ts?: number
  type?: string
  incident_id?: number | string | null
  operator?: string | null
  payload?: unknown
  [key: string]: unknown
}

/** Client-side filter used for live-tailed entries (the server filters the initial load). */
export function filterAudit(
  entries: AuditEntry[],
  incident: string,
  type: string,
): AuditEntry[] {
  const inc = incident.trim()
  const t = type.trim().toLowerCase()
  return entries.filter((e) => {
    if (inc && String(e.incident_id ?? '') !== inc) return false
    if (t && String(e.type ?? '').toLowerCase() !== t) return false
    return true
  })
}

/** Drops the internal model identifier from a payload before it is shown. */
export function withoutModel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutModel)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => k !== 'model')
        .map(([k, v]) => [k, withoutModel(v)]),
    )
  }
  return value
}

function fmtTs(ts?: number): string {
  if (typeof ts !== 'number') return '—'
  return new Date(ts * 1000).toLocaleString()
}

function Row({ e }: { e: AuditEntry }) {
  const [open, setOpen] = useState(false)
  const hasPayload = e.payload !== null && e.payload !== undefined
  return (
    <>
      <tr className="audit-row" onClick={() => hasPayload && setOpen(!open)}>
        <td className="mono">{fmtTs(e.ts)}</td>
        <td>
          <span className="chip">{e.type ?? 'unknown'}</span>
        </td>
        <td>{e.incident_id != null ? `#${e.incident_id}` : '—'}</td>
        <td data-testid="audit-operator">{e.operator ?? 'system'}</td>
        <td>
          {hasPayload ? (
            <button
              className="btn ghost"
              aria-expanded={open}
              onClick={(ev) => {
                ev.stopPropagation()
                setOpen(!open)
              }}
            >
              {open ? 'Hide' : 'Show'}
            </button>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
      </tr>
      {open && hasPayload && (
        <tr className="audit-payload">
          <td colSpan={5}>
            <pre className="mono">{JSON.stringify(withoutModel(e.payload), null, 2)}</pre>
          </td>
        </tr>
      )}
    </>
  )
}

export default function AuditTable({ entries }: { entries: AuditEntry[] }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Time</th>
          <th>Event</th>
          <th>Incident</th>
          <th>Operator</th>
          <th>Payload</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((e, i) => (
          <Row key={String(e.id ?? i)} e={e} />
        ))}
      </tbody>
    </table>
  )
}
