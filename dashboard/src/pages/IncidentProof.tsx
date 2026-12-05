import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import IncidentProofView from '../components/IncidentProof'
import { Button, EmptyState, Icons, LoadingBlock } from '../components/ui'
import { downloadProof, proofApi } from '../incidentProof'
import type { ProofDoc } from '../incidentProof'
import { useStore } from '../store'

const REFRESH_MS = 8000

/** Route /incidents/:id/proof: the one-page story of a single incident, with Markdown and print export. */
export default function IncidentProof() {
  const { id = '' } = useParams()
  const state = useStore((s) => s.incidents.find((i) => String(i.id) === id)?.state)
  const [proof, setProof] = useState<ProofDoc | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dlError, setDlError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const open = proof ? proof.status === 'in_progress' : true

  useEffect(() => {
    let live = true
    proofApi
      .get(id)
      .then((p) => {
        if (!live) return
        setProof(p)
        setError(null)
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : 'Failed to load the proof'))
    return () => {
      live = false
    }
  }, [id, state, tick])

  // An open incident keeps filling in: refresh until it is resolved or escalated.
  useEffect(() => {
    if (!open || !proof) return
    const t = setInterval(() => setTick((n) => n + 1), REFRESH_MS)
    return () => clearInterval(t)
  }, [open, proof])

  const download = async () => {
    setDlError(null)
    try {
      await downloadProof(id)
    } catch (e) {
      setDlError(e instanceof Error ? e.message : 'Download failed')
    }
  }

  if (error && !proof) {
    return (
      <div className="proof-wrap">
        <Link to={`/incidents/${id}`} className="muted">&larr; Back to the problem</Link>
        <EmptyState
          icon={Icons.AlertCircle}
          title="Could not load the incident proof"
          description={error}
          actionLabel="All problems"
          actionTo="/incidents"
        />
      </div>
    )
  }
  if (!proof) return <LoadingBlock label="Loading incident proof…" lines={6} />

  return (
    <div className="proof-wrap">
      <div className="proof-toolbar no-print">
        <Link to={`/incidents/${id}`} className="muted">&larr; Back to the problem</Link>
        <span className="row gap">
          <Button variant="secondary" size="sm" onClick={() => void download()} data-testid="proof-download">
            Download incident proof
          </Button>
          <Button variant="ghost" size="sm" onClick={() => window.print()} data-testid="proof-print">
            Print
          </Button>
        </span>
      </div>
      {dlError && <div className="error-text no-print">{dlError}</div>}
      <IncidentProofView proof={proof} />
    </div>
  )
}
