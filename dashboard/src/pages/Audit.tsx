import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import AuditTable, { filterAudit } from '../components/AuditTable'
import type { AuditEntry } from '../components/AuditTable'
import { StateView, useFetch } from '../components/InsightShared'
import { Button, Icons, PageHeader } from '../components/ui'
import { useStore } from '../store'

export default function Audit() {
  const [params] = useSearchParams()
  const entryId = /^\d+$/.test(params.get('id') ?? '') ? (params.get('id') as string) : null
  const [incident, setIncident] = useState('')
  const [type, setType] = useState('')
  const [live, setLive] = useState(true)
  const live_entries = useStore((s) => s.audit)

  const state = useFetch(
    () => api.audit({ incident: incident.trim() || undefined, type: type.trim() || undefined }) as Promise<AuditEntry[]>,
    [incident, type],
  )

  const entries = useMemo(() => {
    const loaded = state.data ?? []
    if (entryId) return loaded.filter((e) => String(e.id) === entryId)
    if (!live) return loaded
    const seen = new Set(loaded.map((e) => String(e.id)))
    const fresh = filterAudit(live_entries as AuditEntry[], incident, type).filter(
      (e) => e.id === undefined || !seen.has(String(e.id)),
    )
    return [...fresh, ...loaded]
  }, [state.data, live_entries, live, incident, type, entryId])

  return (
    <div>
      <PageHeader
        icon={Icons.ScrollText}
        title="Audit log"
        description="A permanent record of everything Sentinel noticed and did, so you can always check what happened and why."
      />
      {entryId && (
        <p className="muted">
          Showing audit entry {entryId}. <Link to="/audit">Show all entries</Link>
        </p>
      )}
      <div className="toolbar">
        <label>
          Incident
          <input
            aria-label="Incident filter"
            inputMode="numeric"
            placeholder="any"
            value={incident}
            onChange={(e) => setIncident(e.target.value.replace(/\D/g, ''))}
          />
        </label>
        <label>
          Event type
          <input
            aria-label="Event type filter"
            placeholder="e.g. action_executed"
            value={type}
            onChange={(e) => setType(e.target.value)}
          />
        </label>
        <label className="toggle-inline">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          Live tail
        </label>
        {live && <span className="chip conn-connected"><span className="dot" />live</span>}
        <Button variant="secondary" onClick={state.reload} loading={state.loading && state.data !== null}>Refresh</Button>
      </div>
      <div className="card">
        <StateView state={{ ...state, data: state.data === null ? null : entries }} isEmpty={(d) => d.length === 0}
          empty="No audit entries match these filters.">
          {(d) => <AuditTable entries={d} />}
        </StateView>
      </div>
      <p className="muted small">The audit log is append-only; entries cannot be edited or deleted.</p>
    </div>
  )
}
