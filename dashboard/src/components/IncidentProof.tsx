import type { ReactNode } from 'react'
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

import { Badge, Icons } from './ui'
import type { Tone } from './ui/Badge'
import { formatTime } from './IncidentParts'
import { baselineShare, chartMarkers, chartViews, fmtSeconds, highlightParts, phaseCells } from '../incidentProof'
import type { ChartMetricView, ProofChart, ProofDoc, ProofSafeguard } from '../incidentProof'

function Section({ n, title, testId, children }: { n: number; title: string; testId: string; children: ReactNode }) {
  return (
    <section className="proof-section card" data-testid={testId} aria-labelledby={`${testId}-h`}>
      <h2 id={`${testId}-h`} className="proof-h">
        <span className="proof-n" aria-hidden="true">{n}</span>
        {title}
      </h2>
      {children}
    </section>
  )
}

function Marked({ text, highlight }: { text: string; highlight: string | null | undefined }) {
  return (
    <>
      {highlightParts(text, highlight).map((p, i) =>
        p.hit ? (
          <mark key={i} className="proof-hit">{p.text}</mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  )
}

const CHECK_ICON: Record<ProofSafeguard['status'], { icon: typeof Icons.Check; label: string }> = {
  pass: { icon: Icons.CheckCircle2, label: 'Passed' },
  fail: { icon: Icons.XCircle, label: 'Failed' },
  pending: { icon: Icons.Loader2, label: 'Not reached' },
  info: { icon: Icons.Info, label: 'Note' },
}

export function MetricMiniChart({ view, chart, height = 150 }: { view: ChartMetricView; chart: ProofChart; height?: number }) {
  const markers = chartMarkers(chart)
  const last = view.rows.length ? view.rows[view.rows.length - 1].value : undefined
  const peak = view.rows.length ? Math.max(...view.rows.map((r) => r.value)) : undefined
  const digits = view.unit === '%' || view.unit === 'ms' ? 1 : 2
  return (
    <div className="proof-chart" data-testid={`proof-chart-${view.metric}`}>
      <div className="proof-chart-head">
        <strong>{view.label}</strong>
        <span className="muted">
          peak {peak === undefined ? '-' : `${peak.toFixed(digits)}${view.unit}`} · now {last === undefined ? '-' : `${last.toFixed(digits)}${view.unit}`}
        </span>
      </div>
      <div style={{ height }}>
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <LineChart data={view.rows} margin={{ top: 6, right: 8, bottom: 0, left: -14 }}>
            <CartesianGrid stroke="var(--color-border)" strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="ts"
              type="number"
              scale="time"
              domain={[chart.start, chart.end]}
              allowDataOverflow
              tickFormatter={(v: number) => new Date(v * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
              stroke="var(--color-text-muted)"
              fontSize={10}
              minTickGap={48}
            />
            <YAxis stroke="var(--color-text-muted)" fontSize={10} domain={[0, 'auto']} />
            <Tooltip
              contentStyle={{ background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', borderRadius: 8 }}
              labelFormatter={(v) => formatTime(Number(v))}
              formatter={(v) => [`${Number(v).toFixed(2)}${view.unit}`, view.label]}
            />
            {chart.downtime && (
              <ReferenceArea x1={chart.downtime.start} x2={chart.downtime.end} fill="#ff5c6c" fillOpacity={0.12} stroke="none" ifOverflow="hidden" />
            )}
            {markers.map((m) => (
              <ReferenceLine key={m.key} x={m.ts} stroke={m.color} strokeWidth={2} strokeDasharray="4 3" ifOverflow="hidden" />
            ))}
            <Line type="monotone" dataKey="value" stroke={view.color} strokeWidth={2} dot={false} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

function BeforeAfter({ chart }: { chart: ProofChart }) {
  const views = chartViews(chart)
  if (views.length === 0) {
    return <p className="muted" data-testid="proof-chart-empty">No metric samples were stored around this incident, so there is no chart.</p>
  }
  const markers = chartMarkers(chart)
  return (
    <>
      <ul className="proof-legend" aria-label="Chart legend">
        {chart.downtime && (
          <li><span className="swatch swatch-area" aria-hidden="true" />Downtime ({fmtSeconds(chart.downtime.end - chart.downtime.start)})</li>
        )}
        {markers.map((m) => (
          <li key={m.key}>
            <span className="swatch" style={{ background: m.color }} aria-hidden="true" />
            {m.label} <span className="muted">{formatTime(m.ts)}</span>
          </li>
        ))}
      </ul>
      <div className="proof-chart-grid">
        {views.map((v) => (
          <MetricMiniChart key={v.metric} view={v} chart={chart} />
        ))}
      </div>
    </>
  )
}

/** One scrolling page: trigger, evidence, decision, safeguards, action, before/after, verification, timing, learning. */
export default function IncidentProofView({ proof }: { proof: ProofDoc }) {
  const { trigger, decision: d, action, verification: v, timings: t, learned } = proof
  const tone: Tone = proof.status === 'resolved' ? 'healthy' : proof.status === 'escalated' ? 'critical' : 'info'
  const share = baselineShare(t)
  const conf = d.confidence == null ? null : Math.round(d.confidence * 100)
  const pass = v?.passed === true

  return (
    <div className="proof-page" data-testid="incident-proof">
      <header className={`proof-hero tone-${tone}`}>
        <div>
          <span className="proof-eyebrow">Incident proof · #{proof.incident_id}</span>
          <h1 data-testid="proof-headline">{proof.headline}</h1>
          <p className="muted">
            Everything below comes from stored records: what Sentinel saw, why it acted, what it did and the measured result.
          </p>
        </div>
        <ol className="proof-chain" aria-label="Story in four steps">
          <li className={proof.evidence.length || trigger.alerts.length ? 'on' : ''}>Evidence</li>
          <li className={d.root_cause ? 'on' : ''}>Decision</li>
          <li className={action?.applied ? 'on' : ''}>Action</li>
          <li className={pass ? 'on' : proof.status === 'escalated' ? 'bad' : ''}>Verified recovery</li>
        </ol>
      </header>

      {proof.status === 'in_progress' && (
        <div className="proof-note tone-info" role="status" data-testid="proof-in-progress">
          <Icons.Loader2 size={16} aria-hidden /> This incident is still in progress. Sections fill in as Sentinel works; reload to see more.
        </div>
      )}
      {proof.status === 'escalated' && (
        <div className="proof-note tone-critical" role="status" data-testid="proof-escalated">
          <Icons.AlertCircle size={16} aria-hidden /> Sentinel could not fix this by itself and handed it to a human. The story below stops where the automatic fix stopped.
        </div>
      )}

      <Section n={1} title="Trigger" testId="proof-trigger">
        <p className="proof-lead">
          {trigger.kind === 'fault' && <Badge tone="warning">Injected fault</Badge>}
          {trigger.kind === 'predicted' && <Badge tone="info">Early warning</Badge>}
          {trigger.kind === 'anomaly' && <Badge tone="neutral">Anomaly</Badge>} {trigger.text}
        </p>
        {trigger.alerts.length > 0 && (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr><th>Service</th><th>Metric</th><th>Observed</th><th>Normal</th><th>Detector</th></tr>
              </thead>
              <tbody>
                {trigger.alerts.map((a, i) => (
                  <tr key={i}>
                    <td>{a.service}</td>
                    <td>{a.metric}</td>
                    <td><mark className="proof-hit">{a.observed != null ? Number(a.observed).toFixed(2) : '-'}</mark></td>
                    <td>{a.baseline != null ? Number(a.baseline).toFixed(2) : '-'}</td>
                    <td>{a.method ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted">Detected {formatTime(trigger.detected_ts)}.</p>
      </Section>

      <Section n={2} title="Evidence" testId="proof-evidence">
        {proof.evidence.length === 0 ? (
          <p className="muted">No evidence has been cited yet.</p>
        ) : (
          <ul className="proof-evidence">
            {proof.evidence.map((e) => (
              <li key={e.id} className={e.found ? '' : 'missing'}>
                <span className="chip">{e.kind === 'metric' ? 'Metric' : e.kind === 'log' ? 'Log line' : e.kind === 'event' ? 'Event' : 'Evidence'}</span>
                <code>{e.id}</code>
                <span className="proof-snippet"><Marked text={e.text} highlight={e.found ? e.highlight : null} /></span>
                {e.ts != null && <span className="muted ts">{formatTime(e.ts)}</span>}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section n={3} title="Reasoning and decision" testId="proof-decision">
        {!d.root_cause ? (
          <p className="muted">Sentinel is still working out the cause.</p>
        ) : (
          <>
            <p className="proof-lead">{d.root_cause}</p>
            <div className="row gap wrap">
              {conf != null && <Badge tone={conf >= 75 ? 'healthy' : conf >= 40 ? 'warning' : 'critical'}>{conf}% confident</Badge>}
              <Badge tone={d.source === 'llm' ? 'info' : 'neutral'}>
                {d.source === 'llm' ? `AI${d.model ? ` (${d.model})` : ''}` : 'Rule-based'}
              </Badge>
              {d.category && <span className="chip">{d.category.replace(/_/g, ' ')}</span>}
            </div>
            <dl className="proof-dl">
              <div>
                <dt>Why this action</dt>
                <dd>{d.why_this_action ?? 'No reason recorded.'}</dd>
              </div>
              <div>
                <dt>Alternatives rejected</dt>
                <dd>
                  {d.rejected_alternatives.length === 0 ? (
                    <span className="muted">None recorded: the first valid plan was used.</span>
                  ) : (
                    <ul className="plain">
                      {d.rejected_alternatives.map((a, i) => (
                        <li key={i}>{a.text} <span className="muted">({a.why})</span></li>
                      ))}
                    </ul>
                  )}
                </dd>
              </div>
            </dl>
          </>
        )}
      </Section>

      <Section n={4} title="Safeguards applied" testId="proof-safeguards">
        <ul className="proof-checks">
          {proof.safeguards.map((s) => {
            const { icon: I, label: iconLabel } = CHECK_ICON[s.status]
            return (
              <li key={s.id} className={`check-${s.status}`} data-testid={`check-${s.id}`}>
                <I size={18} aria-label={iconLabel} role="img" className="check-icon" />
                <strong>{s.label}</strong>
                <span className="muted">{s.detail}</span>
              </li>
            )
          })}
        </ul>
      </Section>

      <Section n={5} title="Action taken" testId="proof-action">
        {!action ? (
          <p className="muted">No action has been taken.</p>
        ) : (
          <>
            <p className="proof-lead">
              <strong>{action.type} {action.target}</strong>
              {action.applied ? '' : ' (not applied)'}
            </p>
            <p className="muted">
              {action.ts != null ? `At ${formatTime(action.ts)}` : 'Time not recorded'} · by {action.by} · status {action.status}
              {action.attempts && action.attempts > 1 ? ` · ${action.attempts} attempts` : ''}
              {action.approval ? ` · approval ${action.approval.status}` : ' · no approval needed'}
            </p>
            {action.detail && <p className="muted">{action.detail}</p>}
          </>
        )}
      </Section>

      <Section n={6} title="Before and after" testId="proof-chart">
        <BeforeAfter chart={proof.chart} />
      </Section>

      <Section n={7} title="Verification" testId="proof-verification">
        {!v ? (
          <p className="muted">Not verified yet.</p>
        ) : (
          <>
            <p className="proof-lead">
              <Badge tone={v.passed ? 'healthy' : v.passed === false ? 'critical' : 'neutral'}>
                {v.passed ? 'Recovery verified' : v.passed === false ? 'Fix did not work' : 'Inconclusive'}
              </Badge>{' '}
              <span className="muted">{formatTime(v.ts)}</span>
            </p>
            {Object.keys(v.observed).length > 0 && (
              <ul className="proof-observed">
                {Object.entries(v.observed).map(([k, x]) => (
                  <li key={k}><span className="muted">{k}</span> <mark className="proof-hit">{Number(x).toFixed(2)}</mark></li>
                ))}
              </ul>
            )}
            {v.detail && <p className="muted">{v.detail}</p>}
            <p className="muted">
              Health check: {v.health_ok == null ? 'n/a' : v.health_ok ? 'passing' : 'failing'} · alerts still open: {v.remaining_alerts ?? 'n/a'}
            </p>
          </>
        )}
      </Section>

      <Section n={8} title="Time versus doing it by hand" testId="proof-timings">
        <div className="proof-phases">
          {phaseCells(t).map((c) => (
            <div key={c.key} className="proof-phase" data-testid={`phase-${c.key}`}>
              <b>{fmtSeconds(c.seconds)}</b>
              <span>{c.label}</span>
            </div>
          ))}
        </div>
        <div className="proof-compare" data-testid="proof-compare">
          <div className="bar-row">
            <span>Sentinel</span>
            <div className="bar"><i style={{ width: `${Math.max(share ?? 0, share == null ? 0 : 1.5)}%` }} className="bar-sentinel" /></div>
            <b>{fmtSeconds(t.total_s)}</b>
          </div>
          <div className="bar-row">
            <span>By hand (typical)</span>
            <div className="bar"><i style={{ width: '100%' }} className="bar-manual" /></div>
            <b>{fmtSeconds(t.manual_baseline_s)}</b>
          </div>
        </div>
        <p className="muted">
          {t.saved_s != null ? `Estimated ${fmtSeconds(t.saved_s)} of downtime avoided.` : 'The comparison appears once the incident is resolved.'}
        </p>
      </Section>

      <Section n={9} title="What Sentinel learned" testId="proof-learned">
        <p>{learned.text}</p>
        {learned.runbook && (
          <p className="muted">
            Runbook: <strong>{learned.runbook.title}</strong> · used {learned.runbook.times_used} time{learned.runbook.times_used === 1 ? '' : 's'}
            {learned.runbook.average_ttr_seconds != null ? ` · average fix ${fmtSeconds(learned.runbook.average_ttr_seconds)}` : ''}
          </p>
        )}
      </Section>
    </div>
  )
}
