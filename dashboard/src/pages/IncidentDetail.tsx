import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge, Card, LoadingBlock, StatusPill, buttonClass } from '../components/ui'
import { Link, useParams } from 'react-router-dom'
import ApprovalCard from '../components/ApprovalCard'
import { formatDuration, formatTime } from '../components/IncidentParts'
import { Collapsible, Stepper, StoryCard } from '../components/IncidentStoryCard'
import { buildIncidentStory, buildSteps, incidentHeadline, plainState, severityTone, severityWord } from '../incidentStory'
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
    if (['incident_id', 'sender', 'recipient', 'message_type', 'agent', 'body', 'model'].includes(k)) continue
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
  if (!detail) return <LoadingBlock label="Loading incident…" lines={5} />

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

  const story = buildIncidentStory(inc, rc, detail.actions, detail.approvals, detail.verification, detail.report_source)
  const steps = buildSteps(inc, rc, detail.actions, detail.approvals, detail.verification, detail.report_source?.created_ts)
  const state = plainState(inc.state, { acknowledged: isAcked })
  const sevWord = severityWord(inc.severity)

  return (
    <div className="incident-detail">
      <Link to="/incidents" className="muted">
        &larr; All problems
      </Link>
      <div className="detail-head">
        <h1 className="page-title">{incidentHeadline(inc)}</h1>
        <div className="row gap wrap">
          <Badge tone={severityTone(sevWord)}>{sevWord} severity</Badge>
          <StatusPill status={inc.state} label={state.label} tone={state.tone} />
          {inc.type === 'predicted' && <Badge tone="info">Early warning</Badge>}
          {inc.services.map((s) => (
            <span key={s} className="chip svc">
              {s}
            </span>
          ))}
          <span className="muted">
            Incident #{String(inc.id)} · detected {formatTime(inc.created_ts)}
            {detail.time_to_recovery != null && ` · fixed in ${formatDuration(detail.time_to_recovery)}`}
          </span>
        </div>
      </div>

      {error && <div className="error-text">{error}</div>}

      <StoryCard story={story} />
      <Stepper steps={steps} />

      <Card inner className="proof-link-card" data-testid="proof-link-card">
        <div className="row between wrap gap">
          <span>
            <strong>Incident proof</strong>
            <span className="muted"> · evidence, decision, action and measured result on one page</span>
          </span>
          <Link to={`/incidents/${id}/proof`} className={buttonClass('secondary', 'sm')} data-testid="open-proof">
            Open incident proof
          </Link>
        </div>
      </Card>

      {pendingApprovals.length > 0 && (
        <Card title="Your decision is needed" className="primary-action">
          {pendingApprovals.map((a) => (
            <ApprovalCard key={String(a.id)} approval={a} onDecided={reload} />
          ))}
        </Card>
      )}

      {inc.state === 'escalated' && (
        <Card className="primary-action escalation-note" role="alert">
          {isAcked ? (
            <span>
              You have seen this{detail.acknowledged?.operator ? ` (${detail.acknowledged.operator})` : ''}. It is still
              waiting for a human fix.
            </span>
          ) : (
            <span className="row between">
              <span>Sentinel could not fix this by itself. Please take a look, then press Acknowledge.</span>
              <button className="btn btn-danger" onClick={() => void ack()}>
                Acknowledge
              </button>
            </span>
          )}
        </Card>
      )}

      <div className="detail-sections">
        <Collapsible title="Show the evidence" hint="Alerts and the data behind the cause">
          {rc ? (
            <>
              <p className="muted">
                Cause category: {rc.category.replace(/_/g, ' ')} · service: {rc.affected_service} · suggested fix:{' '}
                {rc.recommended_action_type}
              </p>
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
            <p className="muted">Sentinel has not finished working out the cause yet.</p>
          )}
          <h4>Alerts that started this</h4>
          {detail.alerts.length === 0 ? (
            <p className="muted">No alerts.</p>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Service</th>
                  <th>Metric</th>
                  <th>Observed</th>
                  <th>Normal</th>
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
        </Collapsible>

        <Collapsible title="Show what Sentinel tried" hint="Fix attempts and whether they worked">
          {detail.actions.length === 0 ? (
            <p className="muted">No fixes planned yet.</p>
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
          <h4>Did the fix work?</h4>
          {detail.verification ? (
            <div>
              <span className={`chip ${detail.verification.passed ? 'action-succeeded' : 'action-failed'}`}>
                {detail.verification.passed === null || detail.verification.passed === undefined
                  ? 'Inconclusive'
                  : detail.verification.passed
                    ? 'Yes, it worked'
                    : 'No'}
              </span>{' '}
              <span className="muted">
                {formatTime(detail.verification.ts)} {detail.verification.detail}
              </span>
            </div>
          ) : (
            <p className="muted">Not checked yet.</p>
          )}
        </Collapsible>

        <Collapsible title="Show the full timeline">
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
        </Collapsible>

        <Collapsible title="Show what each Sentinel agent did">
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
        </Collapsible>

        <Collapsible title="Similar past problems" hint={similar.data?.length ? `${similar.data.length} found` : undefined}>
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
                  {s.ttr_seconds != null && <span className="muted">fixed in {formatDuration(s.ttr_seconds)}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{similar.error ?? 'Nothing like this has happened before.'}</p>
          )}
        </Collapsible>

        <Collapsible title="Show the write-up after the incident">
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
              {terminal ? (review.error ?? 'Writing the review…') : 'Available once the incident is fixed or handed to a human.'}
            </p>
          )}
        </Collapsible>

        <Collapsible title="Show the raw report and downloads">
          {detail.summary && <p className="muted summary">{detail.summary}</p>}
          {rc && (
            <pre className="raw-report">{JSON.stringify({ report: rc, source: detail.report_source ? { source: detail.report_source.source, created_ts: detail.report_source.created_ts } : null, status: detail.status }, null, 2)}</pre>
          )}
          <div className="row gap">
            <button className="btn" onClick={() => void download('md')}>
              Download Markdown
            </button>
            <button className="btn btn-ghost" onClick={() => void download('json')}>
              Download JSON
            </button>
          </div>
          {dlError && <div className="error-text">{dlError}</div>}
        </Collapsible>
      </div>
    </div>
  )
}
