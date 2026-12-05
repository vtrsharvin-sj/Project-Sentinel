import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import ApprovalCard from '../components/ApprovalCard'
import {
  ConfidenceMeter,
  SeverityBar,
  SourceChip,
  StateChip,
  TypeBadge,
  formatDuration,
  formatTime,
} from '../components/IncidentParts'
import { api } from '../api'
import { downloadReport, incidentApi } from '../incidentApi'
import type {
  AgentMessageItem,
  IncidentAlert,
  IncidentDetailData,
  ReviewData,
  SimilarIncident,
  TimelineItem,
} from '../incidentApi'
import { useStore } from '../store'

const EVIDENCE_KIND: Record<string, string> = { m: 'Metric', l: 'Log', e: 'Event' }

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="card detail-section">
      <div className="row between">
        <h3>{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  )
}

function alertSnippet(a: IncidentAlert): string {
  const obs = a.observed != null ? Number(a.observed).toFixed(2) : '?'
  const base = a.baseline != null ? Number(a.baseline).toFixed(2) : null
  return `${a.service} ${a.metric}: ${obs}${base ? ` (baseline ${base})` : ''}`
}

/** Snippet for a cited evidence id, from the incident's alerts and timeline for the affected service. */
export function evidenceSnippet(
  id: string,
  service: string,
  alerts: IncidentAlert[],
  timeline: TimelineItem[],
): string {
  const kind = id.split(':')[0]
  if (kind === 'm') {
    const own = alerts.filter((a) => a.service === service)
    return (own.length ? own : alerts).map(alertSnippet).join('; ')
  }
  const word = kind === 'l' ? 'log' : 'event'
  const hit = timeline.find(
    (t) => t.kind.toLowerCase().includes(word) && `${t.title} ${t.detail ?? ''}`.includes(service),
  )
  return hit ? `${hit.title}${hit.detail ? ` - ${hit.detail}` : ''}` : ''
}

/** One-line text for a stored evidence row returned by GET /api/evidence/{id}. */
export function evidenceRowText(row: Record<string, unknown>): string {
  const when = typeof row.ts === 'number' ? new Date(row.ts * 1000).toLocaleTimeString() : ''
  let body = ''
  if (row.kind === 'metric') body = `${String(row.service)} ${String(row.metric)} = ${Number(row.value).toFixed(2)}`
  else if (row.kind === 'log') body = `${String(row.service)} [${String(row.severity)}] ${String(row.message)}`
  else body = `${String(row.service)} ${String(row.type)}${row.detail ? ` - ${String(row.detail)}` : ''}`
  return when ? `${when} ${body}` : body
}

function EvidenceItem({ id, fallback }: { id: string; fallback: string }) {
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    api
      .evidence(id)
      .then((row) => live && setText(evidenceRowText(row)))
      .catch(() => live && setText(null))
    return () => {
      live = false
    }
  }, [id])
  const shown = text ?? fallback
  return (
    <li>
      <span className="chip">{EVIDENCE_KIND[id.split(':')[0]] ?? 'Evidence'}</span>
      <code>{id}</code>
      {shown && <span className="muted snippet">{shown}</span>}
    </li>
  )
}

function payloadText(p: Record<string, unknown> | undefined): string {
  if (!p) return ''
  const body = p.body as Record<string, unknown> | undefined
  const src = body ?? p
  const parts: string[] = []
  for (const [k, v] of Object.entries(src)) {
    if (['incident_id', 'sender', 'recipient', 'message_type', 'agent', 'body'].includes(k)) continue
    if (v === null || v === undefined || v === '' || typeof v === 'object') continue
    parts.push(`${k}: ${String(v)}`)
  }
  if (typeof p.note === 'string') parts.unshift(p.note)
  return parts.slice(0, 4).join(' | ')
}

function useLoaded<T>(load: () => Promise<T>, key: string): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null })
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(() => {
    let live = true
    loadRef
      .current()
      .then((data) => live && setState({ data, error: null }))
      .catch((e) => live && setState((s) => ({ data: s.data, error: e instanceof Error ? e.message : 'Failed to load' })))
    return () => {
      live = false
    }
  }, [key])
  return state
}

export default function IncidentDetail() {
  const { id = '' } = useParams()
  const stored = useStore((s) => s.incidents.find((i) => String(i.id) === id))
  const approvalsKey = useStore((s) =>
    s.approvals
      .filter((a) => String(a.incident_id) === id)
      .map((a) => `${a.id}:${a.status}`)
      .join(','),
  )
  const auditCount = useStore((s) => s.audit.filter((a) => String(a.incident_id) === id).length)
  const acknowledged = useStore((s) => s.acknowledged[id])

  const [detail, setDetail] = useState<IncidentDetailData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [dlError, setDlError] = useState<string | null>(null)

  // Everything that can change while the incident is open reloads from the stream signals.
  const liveKey = [id, stored?.state, stored?.severity, approvalsKey, auditCount, reloadTick].join('|')

  useEffect(() => {
    let live = true
    incidentApi
      .detail(id)
      .then((d) => {
        if (!live) return
        setDetail(d)
        setError(null)
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : 'Failed to load incident'))
    return () => {
      live = false
    }
  }, [liveKey, id])

  const similar = useLoaded<SimilarIncident[]>(() => incidentApi.similar(id), liveKey)
  const timeline = useLoaded<TimelineItem[]>(() => incidentApi.timeline(id), liveKey)
  const activity = useLoaded<AgentMessageItem[]>(() => incidentApi.activity(id), liveKey)
  const terminal = detail ? ['resolved', 'escalated'].includes(detail.incident.state) : false
  const review = useLoaded<ReviewData | null>(
    () => (terminal ? incidentApi.review(id) : Promise.resolve(null)),
    `${id}|${terminal}`,
  )

  const reload = useCallback(() => setReloadTick((n) => n + 1), [])

  if (error && !detail) {
    return (
      <div>
        <Link to="/incidents">&larr; Incidents</Link>
        <div className="card error-text">{error}</div>
      </div>
    )
  }
  if (!detail) return <div className="muted">Loading incident…</div>

  const inc = detail.incident
  const rc = detail.report
  const pendingApprovals = detail.approvals.filter((a) => a.status === 'pending')
  const decidedApprovals = detail.approvals.filter((a) => a.status !== 'pending')
  const isAcked = Boolean(detail.acknowledged) || Boolean(acknowledged)
  const download = async (fmt: 'md' | 'json') => {
    setDlError(null)
    try {
      await downloadReport(id, fmt)
    } catch (e) {
      setDlError(e instanceof Error ? e.message : 'Download failed')
    }
  }
  const ack = async () => {
    try {
      await api.ackIncident(id)
      useStore.getState().acknowledge(id)
      reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Acknowledge failed')
    }
  }

  return (
    <div className="incident-detail">
      <Link to="/incidents" className="muted">
        &larr; Incidents
      </Link>
      <div className="row between detail-head">
        <div>
          <h2 className="page-title">Incident {String(inc.id)}</h2>
          <div className="row gap wrap">
            <StateChip state={inc.state} />
            <TypeBadge type={inc.type} />
            {inc.services.map((s) => (
              <span key={s} className="chip svc">
                {s}
              </span>
            ))}
          </div>
        </div>
        <div className="detail-meta">
          <SeverityBar severity={inc.severity} />
          <div className="muted">
            Detected {formatTime(inc.created_ts)}
            {detail.time_to_detect != null && ` · TTD ${formatDuration(detail.time_to_detect)}`}
            {detail.time_to_recovery != null && ` · TTR ${formatDuration(detail.time_to_recovery)}`}
          </div>
        </div>
      </div>

      {inc.state === 'escalated' && (
        <div className="card escalation-note">
          {isAcked ? (
            <span>
              Escalation acknowledged{detail.acknowledged?.operator ? ` by ${detail.acknowledged.operator}` : ''}.
            </span>
          ) : (
            <span className="row between">
              <span>This incident escalated and needs operator attention.</span>
              <button className="btn btn-danger" onClick={() => void ack()}>
                Acknowledge
              </button>
            </span>
          )}
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
      {detail.summary && <p className="muted summary">{detail.summary}</p>}

      {pendingApprovals.length > 0 && (
        <Section title="Approval required">
          {pendingApprovals.map((a) => (
            <ApprovalCard key={String(a.id)} approval={a} onDecided={reload} />
          ))}
        </Section>
      )}

      <div className="grid-2">
        <Section title="Root cause" aside={<SourceChip source={detail.report_source?.source} model={detail.report_source?.model} />}>
          {rc ? (
            <>
              <p className="rc-text">{rc.root_cause}</p>
              <div className="row gap wrap">
                <span className="chip">{rc.category.replace(/_/g, ' ')}</span>
                <span className="chip svc">{rc.affected_service}</span>
                <span className="chip">Recommended: {rc.recommended_action_type}</span>
              </div>
              <div className="row gap conf">
                <span className="label">Confidence</span>
                <ConfidenceMeter value={rc.confidence} />
              </div>
              <h4>Cited evidence</h4>
              {rc.evidence.length === 0 ? (
                <p className="muted">No evidence cited.</p>
              ) : (
                <ul className="evidence">
                  {rc.evidence.map((e) => (
                    <EvidenceItem
                      key={e}
                      id={e}
                      fallback={evidenceSnippet(e, rc.affected_service, detail.alerts, timeline.data ?? [])}
                    />
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="muted">Root cause analysis has not completed yet.</p>
          )}
        </Section>

        <Section title="Alerts">
          {detail.alerts.length === 0 ? (
            <p className="muted">No alerts.</p>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Service</th>
                  <th>Metric</th>
                  <th>Observed</th>
                  <th>Baseline</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {detail.alerts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.service}</td>
                    <td>{a.metric}</td>
                    <td>{a.observed != null ? Number(a.observed).toFixed(2) : '-'}</td>
                    <td>{a.baseline != null ? Number(a.baseline).toFixed(2) : '-'}</td>
                    <td>{a.state}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
      </div>

      <Section title="Actions">
        {detail.actions.length === 0 ? (
          <p className="muted">No actions planned yet.</p>
        ) : (
          <ul className="plain">
            {detail.actions.map((a, i) => (
              <li key={a.id ?? i} className="action-row">
                <strong>
                  {a.type} {a.target}
                </strong>
                <span className={`chip action-${a.status}`}>{a.status}</span>
                {a.attempt && a.attempt > 1 ? <span className="muted">attempt {a.attempt}</span> : null}
                {a.approval_status && (
                  <span className="muted">
                    approval {a.approval_status}
                    {a.approval_operator ? ` by ${a.approval_operator}` : ''}
                  </span>
                )}
                {a.reason && <span className="muted">{a.reason}</span>}
              </li>
            ))}
          </ul>
        )}
        {decidedApprovals.map((a) => (
          <ApprovalCard key={String(a.id)} approval={a} />
        ))}
      </Section>

      <div className="grid-2">
        <Section title="Verification">
          {detail.verification ? (
            <div>
              <span className={`chip ${detail.verification.passed ? 'action-succeeded' : 'action-failed'}`}>
                {detail.verification.passed === null || detail.verification.passed === undefined
                  ? 'Inconclusive'
                  : detail.verification.passed
                    ? 'Passed'
                    : 'Failed'}
              </span>{' '}
              <span className="muted">
                {formatTime(detail.verification.ts)} {detail.verification.detail}
              </span>
            </div>
          ) : (
            <p className="muted">Not verified yet.</p>
          )}
        </Section>

        <Section title="Similar past incidents">
          {similar.data && similar.data.length > 0 ? (
            <ul className="plain">
              {similar.data.map((s, i) => (
                <li key={String(s.id ?? s.incident_id ?? i)} className="similar-row">
                  <strong>#{String(s.incident_id ?? s.id)}</strong>
                  <span className={`chip outcome-${s.outcome}`}>{s.outcome ?? 'unknown'}</span>
                  <span>
                    {s.service ? `${s.service}: ` : ''}
                    {s.root_cause ?? s.category}
                  </span>
                  {s.action && <span className="muted">fix: {s.action}</span>}
                  {s.ttr_seconds != null && <span className="muted">TTR {formatDuration(s.ttr_seconds)}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{similar.error ?? 'No similar past incidents.'}</p>
          )}
        </Section>
      </div>

      <div className="grid-2">
        <Section title="Agent activity">
          {activity.data && activity.data.length > 0 ? (
            <ul className="timeline">
              {activity.data.map((m) => (
                <li key={m.id}>
                  <span className="muted ts">{formatTime(m.ts)}</span>
                  <span className="chip">
                    {m.sender ?? 'agent'}
                    {m.recipient ? ` → ${m.recipient}` : ''}
                  </span>
                  <span>
                    {m.message_type.replace(/_/g, ' ')} <span className="muted">{payloadText(m.payload)}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{activity.error ?? 'No agent activity recorded.'}</p>
          )}
        </Section>

        <Section title="Timeline">
          {timeline.data && timeline.data.length > 0 ? (
            <ul className="timeline">
              {timeline.data.map((t, i) => (
                <li key={i}>
                  <span className="muted ts">{formatTime(t.ts)}</span>
                  <span className="chip">{t.kind}</span>
                  <span>
                    {t.title} {t.detail && <span className="muted">{t.detail}</span>}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{timeline.error ?? 'No timeline entries.'}</p>
          )}
        </Section>
      </div>

      <Section
        title="Post-incident review"
        aside={review.data ? <SourceChip source={review.data.source === 'llm' ? 'llm' : 'template'} model={review.data.model} /> : undefined}
      >
        {review.data ? (
          <dl className="review">
            {(
              [
                ['What happened', review.data.what_happened],
                ['Impact', review.data.impact],
                ['Root cause', review.data.root_cause],
                ['Actions taken', review.data.actions_taken],
                ['What worked', review.data.what_worked],
                ["What didn't", review.data.what_didnt],
                ['Follow-up', review.data.follow_up],
              ] as [string, string | undefined][]
            )
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
          </dl>
        ) : (
          <p className="muted">
            {terminal ? (review.error ?? 'Generating review…') : 'Available once the incident is resolved or escalated.'}
          </p>
        )}
      </Section>

      <Section title="Report">
        <div className="row gap">
          <button className="btn" onClick={() => void download('md')}>
            Download Markdown
          </button>
          <button className="btn btn-ghost" onClick={() => void download('json')}>
            Download JSON
          </button>
        </div>
        {dlError && <div className="error-text">{dlError}</div>}
      </Section>
    </div>
  )
}
