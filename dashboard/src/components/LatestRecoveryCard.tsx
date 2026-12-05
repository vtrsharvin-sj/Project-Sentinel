import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import { EmptyState, Icons, Skeleton, buttonClass } from './ui'
import { fmtSeconds, latestResolved, proofApi } from '../incidentProof'
import type { ProofDoc } from '../incidentProof'

interface IncidentLike {
  id: number | string
  state: string
  resolved_ts?: unknown
  created_ts?: unknown
}

/** Featured card on Home: the latest resolved incident, linking to its full proof. */
export default function LatestRecoveryCard({ incidents, loaded }: { incidents: IncidentLike[]; loaded: boolean }) {
  const latest = latestResolved(incidents)
  const id = latest ? String(latest.id) : null
  const [proof, setProof] = useState<ProofDoc | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!id) return
    let live = true
    setFailed(false)
    proofApi
      .get(id)
      .then((p) => live && setProof(p))
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [id])

  if (!loaded) {
    return (
      <section className="latest-recovery card" aria-label="Latest recovery" data-testid="latest-recovery-loading">
        <Skeleton height={64} />
      </section>
    )
  }
  if (!id) {
    return (
      <section className="latest-recovery card" aria-label="Latest recovery" data-testid="latest-recovery-empty">
        <EmptyState
          compact
          icon={Icons.ShieldCheck}
          title="No recovery to show yet"
          description="When Sentinel fixes a problem, its full proof (evidence, decision, action and verified result) appears here."
        />
      </section>
    )
  }
  const current = proof && String(proof.incident_id) === id ? proof : null
  const t = current?.timings
  return (
    <section className="latest-recovery card tone-healthy" aria-label="Latest recovery" data-testid="latest-recovery">
      <div className="latest-main">
        <span className="proof-eyebrow">Latest recovery · incident #{id}</span>
        {current ? (
          <h2 data-testid="latest-headline">{current.headline}</h2>
        ) : failed ? (
          <h2 data-testid="latest-headline">Incident #{id} was resolved</h2>
        ) : (
          <Skeleton height={32} />
        )}
        {current && (
          <p className="muted">
            {current.action
              ? `${current.action.type} on ${current.action.target}, verified ${current.verification?.passed ? 'recovered' : 'not confirmed'}`
              : 'The problem cleared without an action'}
            {t?.saved_s != null && t.saved_s > 0 ? ` · ${fmtSeconds(t.saved_s)} faster than by hand` : ''}
          </p>
        )}
      </div>
      <Link to={`/incidents/${id}/proof`} className={buttonClass()} data-testid="latest-proof-link">
        See the proof
      </Link>
    </section>
  )
}
