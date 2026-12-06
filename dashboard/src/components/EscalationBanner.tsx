import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { api } from '../api'
import { incidentApi } from '../incidentApi'
import { pendingEscalations, useStore } from '../store'
import type { Incident } from '../types'
import { buttonClass, toast } from './ui'

/** At most this many requests are in flight at once (checks and acknowledgements). */
export const MAX_PARALLEL = 3

/** Run `fn` for every item with at most `limit` calls running at the same time. */
export async function forEachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]
      await fn(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** Newest first: most recent created_ts, then highest id. */
export function newestFirst(list: Incident[]): Incident[] {
  const ts = (i: Incident) => (typeof i.created_ts === 'number' ? i.created_ts : 0)
  return [...list].sort((a, b) => ts(b) - ts(a) || Number(b.id) - Number(a.id))
}

/**
 * One banner for every escalated incident nobody has acknowledged yet (requirement 7.11). An
 * incident leaves it only after the server accepted the acknowledgement, or reports one made
 * earlier, so a reload does not bring back acknowledged incidents.
 */
export default function EscalationBanner() {
  const incidents = useStore((s) => s.incidents)
  const acknowledged = useStore((s) => s.acknowledged)
  const acknowledge = useStore((s) => s.acknowledge)
  const { pathname } = useLocation()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const checked = useRef<Set<string>>(new Set())
  const pending = newestFirst(pendingEscalations({ incidents, acknowledged }))
  const pendingKey = pending.map((i) => String(i.id)).join(',')

  // The incident list has no acknowledgement info: ask the server (a few at a time, once per
  // incident) so a reload does not bring back the banner for incidents already acknowledged.
  useEffect(() => {
    let live = true
    const ids = (pendingKey ? pendingKey.split(',') : []).filter((id) => !checked.current.has(id))
    void forEachLimited(ids, MAX_PARALLEL, async (id) => {
      if (!live) return
      try {
        const d = await incidentApi.detail(id)
        checked.current.add(id)
        if (live && d.acknowledged) acknowledge(id)
      } catch {
        /* offline: keep showing the banner, check again next time */
      }
    })
    return () => {
      live = false
    }
  }, [pendingKey, acknowledge])

  if (pending.length === 0) return null

  // The incident's own page and the list already say so; do not repeat it on top.
  const onlyHere = pending.length === 1 && pathname.startsWith(`/incidents/${String(pending[0].id)}`)
  if (onlyHere) return null

  const many = pending.length > 1
  const newest = pending[0]
  const reviewTo = many ? '/incidents?tab=needs' : `/incidents/${String(newest.id)}`

  const ack = async () => {
    setBusy(true)
    setError(null)
    const targets = [...pending]
    let failed = 0
    await forEachLimited(targets, MAX_PARALLEL, async (i) => {
      try {
        await api.ackIncident(i.id)
        acknowledge(i.id)
      } catch (e) {
        failed += 1
        if (targets.length === 1) setError(e instanceof Error ? e.message : 'Acknowledge failed')
      }
    })
    setBusy(false)
    const done = targets.length - failed
    if (failed === 0) {
      toast.success(done === 1 ? 'Acknowledged' : `Acknowledged ${done} problems`)
    } else if (targets.length > 1) {
      const msg = `Acknowledged ${done} of ${targets.length}. ${failed} failed, try again.`
      setError(msg)
      toast.warning(msg)
    } else {
      toast.error('Could not acknowledge. Try again.')
    }
  }

  return (
    <div className="escalation-banner" role="alert" aria-live="polite" data-testid="escalation-banner">
      <div className="escalation-row">
        <span className="escalation-text">
          <strong>Needs a human:</strong>{' '}
          {many ? `Sentinel could not fix ${pending.length} problems by itself.` : 'Sentinel could not fix this by itself.'}{' '}
          Please take a look.
        </span>
        <span className="escalation-actions">
          {pathname !== '/incidents' && (
            <Link to={reviewTo} className={buttonClass('primary', 'sm')}>
              Review
            </Link>
          )}
          <button className={buttonClass('secondary', 'sm')} disabled={busy} onClick={() => void ack()}>
            {many ? 'Acknowledge all' : 'Acknowledge'}
          </button>
        </span>
      </div>
      {error && <div className="error-text">{error}</div>}
    </div>
  )
}
