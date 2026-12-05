import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { incidentApi } from '../incidentApi'
import { pendingEscalations, useStore } from '../store'

/**
 * Visible until an operator acknowledges each escalated incident (requirement 7.11). It only
 * disappears after the server accepted the acknowledgement, or reports one made earlier.
 */
export default function EscalationBanner() {
  const incidents = useStore((s) => s.incidents)
  const acknowledged = useStore((s) => s.acknowledged)
  const acknowledge = useStore((s) => s.acknowledge)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const pending = pendingEscalations({ incidents, acknowledged })
  const pendingKey = pending.map((i) => String(i.id)).join(',')

  // The incident list has no acknowledgement info: ask the server so a reload does not
  // bring back the banner for incidents that were already acknowledged.
  useEffect(() => {
    let live = true
    for (const id of pendingKey ? pendingKey.split(',') : []) {
      incidentApi
        .detail(id)
        .then((d) => {
          if (live && d.acknowledged) acknowledge(id)
        })
        .catch(() => undefined)
    }
    return () => {
      live = false
    }
  }, [pendingKey, acknowledge])

  if (pending.length === 0) return null

  const ack = async (id: string | number) => {
    setBusy(String(id))
    try {
      await api.ackIncident(id)
      acknowledge(id)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Acknowledge failed')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="escalation-banner" role="alert">
      {pending.map((i) => (
        <div key={String(i.id)} className="escalation-row">
          <strong>
            <Link to={`/incidents/${i.id}`}>Incident #{String(i.id)}</Link> needs a human
          </strong>
          <span className="muted">Sentinel could not fix this by itself. Please take a look.</span>
          <button className="btn btn-danger" disabled={busy === String(i.id)} onClick={() => void ack(i.id)}>
            Acknowledge
          </button>
        </div>
      ))}
      {error && <div className="error-text">{error}</div>}
    </div>
  )
}
