import { useEffect, useState } from 'react'
import { api } from '../api'
import { incidentApi } from '../incidentApi'
import type { ApprovalItem, ImpactPreview } from '../incidentApi'

type Mode = 'idle' | 'approve' | 'reject'

function disruptionText(p: ImpactPreview): string {
  const d = p.disruption
  if (!d) return 'Unknown'
  return d.description || d.kind || 'Unknown'
}

const IMPACT_VERBS: Record<string, string> = {
  restart: 'Restarting',
  rollback: 'Rolling back',
  scale: 'Scaling',
  scale_up: 'Scaling up',
  scale_down: 'Scaling down',
}

/** One plain sentence about what approving will do, e.g. "Restarting will interrupt gateway for about 10 s". */
export function plainImpact(p: ImpactPreview): string | null {
  const verb = IMPACT_VERBS[(p.action_type ?? '').toLowerCase()] ?? 'This action'
  const target = p.target || 'the service'
  const d = p.disruption
  const lo = d?.min_seconds
  const hi = d?.max_seconds
  const secs =
    typeof hi === 'number' && typeof lo === 'number' && lo !== hi && lo < hi
      ? `${Math.round(lo)}-${Math.round(hi)}`
      : typeof (hi ?? lo) === 'number'
        ? String(Math.round((hi ?? lo) as number))
        : null
  const deps = p.dependents ?? []
  const depText = deps.length ? ` and may briefly affect ${deps.join(', ')}` : ''
  if (secs !== null && Number(secs.split('-').pop()) > 0) {
    return `${verb} will interrupt ${target} for about ${secs} s${depText}.`
  }
  // The backend description is already shown in the details below.
  if (d?.description) return null
  return `${verb} should not interrupt ${target}${depText}.`
}

export function ImpactPreviewView({ preview }: { preview: ImpactPreview }) {
  const dependents = preview.dependents ?? []
  const radius = Math.max(0, Math.min(100, preview.blast_radius ?? 0))
  const tone = radius >= 60 ? 'danger' : radius >= 25 ? 'warn' : 'ok'
  return (
    <div className="impact" data-testid="impact-preview">
      <div className="impact-row">
        <span className="label">Dependents</span>
        <span>
          {dependents.length === 0 ? (
            <span className="muted">None</span>
          ) : (
            dependents.map((d) => (
              <span key={d} className="chip svc">
                {d}
              </span>
            ))
          )}
        </span>
      </div>
      <div className="impact-row">
        <span className="label">Expected disruption</span>
        <span>{disruptionText(preview)}</span>
      </div>
      <div className="impact-row">
        <span className="label">Blast radius</span>
        <span className="meter-wrap">
          <span className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={radius}>
            <span className={`meter-fill tone-${tone}`} style={{ width: `${radius}%` }} />
          </span>
          <strong>{radius}/100</strong>
        </span>
      </div>
    </div>
  )
}

/** Approval request with impact preview and confirmed Approve / Reject (requirements 7.6, 24.2). */
export default function ApprovalCard({
  approval,
  onDecided,
}: {
  approval: ApprovalItem
  onDecided?: () => void
}) {
  const [mode, setMode] = useState<Mode>('idle')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fetched, setFetched] = useState<ImpactPreview | null>(null)
  const pending = approval.status === 'pending'
  const preview = approval.impact_preview ?? fetched

  useEffect(() => {
    if (approval.impact_preview || !pending) return
    let live = true
    incidentApi
      .impact(approval.id)
      .then((r) => live && setFetched(r.impact))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [approval.id, approval.impact_preview, pending])

  const decide = async () => {
    setBusy(true)
    setError(null)
    try {
      if (mode === 'approve') await api.approve(approval.id)
      else await api.reject(approval.id, reason.trim() || undefined)
      setMode('idle')
      setReason('')
      onDecided?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={`approval-card status-${approval.status ?? 'unknown'}`}>
      <div className="row between">
        <strong>Approval #{String(approval.id)}</strong>
        <span className={`chip state-${approval.status === 'pending' ? 'awaiting_approval' : approval.status}`}>
          {approval.status ?? 'unknown'}
        </span>
      </div>
      {preview ? (
        <>
          {plainImpact(preview) && <p className="impact-plain">{plainImpact(preview)}</p>}
          {preview.text && <p className="muted">{preview.text}</p>}
          <ImpactPreviewView preview={preview} />
        </>
      ) : (
        <p className="muted">No impact preview available.</p>
      )}
      {!pending && approval.operator && (
        <p className="muted">
          Decided by {approval.operator}
          {approval.reason ? `: ${approval.reason}` : ''}
        </p>
      )}
      {pending && mode === 'idle' && (
        <div className="row gap">
          <button className="btn btn-ok" onClick={() => setMode('approve')}>
            Approve
          </button>
          <button className="btn btn-danger" onClick={() => setMode('reject')}>
            Reject
          </button>
        </div>
      )}
      {pending && mode !== 'idle' && (
        <div className="confirm-box" role="group" aria-label="Confirm decision">
          <p>{mode === 'approve' ? 'Run this action now?' : 'Reject this action?'}</p>
          {mode === 'reject' && (
            <textarea
              aria-label="Rejection reason"
              placeholder="Reason (optional)"
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          )}
          <div className="row gap">
            <button
              className={mode === 'approve' ? 'btn btn-ok' : 'btn btn-danger'}
              disabled={busy}
              onClick={() => void decide()}
            >
              {mode === 'approve' ? 'Confirm approve' : 'Confirm reject'}
            </button>
            <button className="btn btn-ghost" disabled={busy} onClick={() => setMode('idle')}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="error-text" role="status">
          {error}
        </div>
      )}
    </div>
  )
}
