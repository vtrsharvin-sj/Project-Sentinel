import { Bot, Check, Loader2, Play, Scale, Sparkles, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { analyzeIncident } from '../ai/client'
import { analyze, CATEGORY_OF } from '../engine/analyzer'
import { buildAnalyzePayload, type PayloadIndex } from '../engine/aiPayload'
import type { SentinelAgent } from '../engine/agent'
import { explainOffline } from '../engine/offline'
import { anomalyScore, CHART_METRICS } from '../engine/metricInfo'
import type { AiAnalysis } from '../engine/record'
import { ticksToSeries } from '../lib/series'
import type { MetricName } from '../engine/types'
import { useAiStatus } from '../state/aiStatus'
import type { Highlight } from './MetricChart'
import { Term } from './Term'

export interface AiResult {
  analysis: AiAnalysis
  source: 'ai' | 'offline'
  index: PayloadIndex
  notice?: string
  rateLimited?: boolean
}

interface Props {
  agent: SentinelAgent
  version: number
  onHighlight: (h: Highlight | null, metric: MetricName | null) => void
  onChanged: (hasAnswer: boolean) => void
  onMessage: (msg: string) => void
  /** Lets the "What to do next" banner trigger the same actions. */
  controlRef?: React.MutableRefObject<{ ask: () => void; run: () => void; hasAnswer: () => boolean } | null>
}

const pct = (x: number) => `${Math.round(x * 100)}%`
const nice = (s: string) => s.replace(/_/g, ' ')

function Verdict({ title, ai, a, icon, note }: { title: string; ai?: boolean; a: { category: string; service: string; action: string; confidence: number; text: string }; icon: React.ReactNode; note?: string }) {
  return (
    <div className={`verdict${ai ? ' ai' : ''}`}>
      <h4>
        {icon} {title}
      </h4>
      {note && <p className="small muted">{note}</p>}
      <dl className="kv">
        <dt>Root cause</dt>
        <dd>{a.text}</dd>
        <dt>Category</dt>
        <dd>{nice(a.category)}</dd>
        <dt>Service</dt>
        <dd>{a.service}</dd>
        <dt>Suggested action</dt>
        <dd>
          <strong>{a.action}</strong>
        </dd>
        <dt>Confidence</dt>
        <dd>
          {pct(a.confidence)}
          <div className="conf" aria-hidden>
            <i style={{ width: pct(a.confidence) }} />
          </div>
        </dd>
      </dl>
    </div>
  )
}

export function AiPanel({ agent, version, onHighlight, onChanged, onMessage, controlRef }: Props) {
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<AiResult | null>(null)
  const { mode, markOffline, markOnline } = useAiStatus()
  const detected = agent.times.detectedT !== null
  const resRef = useRef(res)
  resRef.current = res

  // a new run clears the previous answer
  useEffect(() => {
    setRes(null)
    onHighlight(null, null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent])

  const liveAlerts = () => agent.work?.incident.alerts.filter((a) => a.state !== 'cleared') ?? agent.detector.activeAlerts()

  const ask = async () => {
    if (!detected || busy) return
    setBusy(true)
    try {
      const { payload, index } = buildAnalyzePayload({
        name: agent.scenario.name,
        summary: agent.scenario.narrative,
        ticks: agent.sim.ticks,
        logs: agent.sim.logs,
        onsetT: agent.times.onsetT,
        detectedT: agent.times.detectedT,
        nowT: agent.t,
      })
      const out = await analyzeIncident(payload)
      let result: AiResult
      if (out.analysis) {
        markOnline()
        result = { analysis: out.analysis, source: 'ai', index }
      } else {
        if (!out.rateLimited) markOffline(out.notice ?? 'The AI service is not reachable.')
        const alerts = liveAlerts()
        const fb = explainOffline(alerts.length ? alerts : [...agent.alertRecords.values()], agent.sim.events, index)
        result = { analysis: fb.analysis, source: 'offline', index, notice: out.notice, rateLimited: out.rateLimited }
      }
      setRes(result)
      agent.attachAi({ analysis: result.analysis, source: result.source, snapshots: index.snapshots, logIndex: index.logTimes, executed: false })
      onChanged(true)
    } finally {
      setBusy(false)
    }
  }

  const execute = () => {
    const r = resRef.current
    if (!r) return
    const out = agent.requestAction(r.analysis.recommended_action, r.analysis.service, 'ai')
    if (out.ok && agent.ai) agent.ai.executed = true
    onMessage(out.message)
    onChanged(true)
  }

  useEffect(() => {
    if (controlRef) controlRef.current = { ask: () => void ask(), run: execute, hasAnswer: () => resRef.current !== null }
  })

  const rules = agent.diagnosis ?? (detected ? analyze({ alerts: liveAlerts(), events: agent.sim.events }) : null)

  const highlight = (ref: string) => {
    if (!res) return
    const m = /^([sl])(\d+)$/.exec(ref)
    if (!m) return
    const i = Number(m[2])
    const t = m[1] === 's' ? res.index.snapshots[i]?.t : res.index.logTimes[i]
    const service = m[1] === 's' ? res.index.snapshots[i]?.service : res.index.logService[i]
    if (t === undefined || !service) return
    // choose the metric of that service that looked most abnormal at that moment
    const series = ticksToSeries(agent.sim.ticks)
    let best: MetricName = 'error_rate'
    let bestScore = -1
    for (const mt of CHART_METRICS) {
      const arr = series.data[service][mt]
      if (!arr.some((x) => x !== 0)) continue
      const sc = anomalyScore(arr, t)
      if (sc > bestScore) {
        bestScore = sc
        best = mt
      }
    }
    onHighlight({ t, service, label: ref }, best)
  }

  const a = res?.analysis
  const sameCat = a && rules ? a.category === rules.category : false
  const sameSvc = a && rules ? a.service === rules.service : false
  const sameAct = a && rules ? a.recommended_action === rules.recommendedAction : false

  return (
    <section className="card" aria-labelledby="ai-h" data-version={version}>
      <div className="card-head">
        <h2 id="ai-h">
          <Sparkles size={18} aria-hidden /> AI second opinion
        </h2>
        {mode === 'offline' ? <span className="badge warn">Offline mode</span> : <span className="badge ai">AI on</span>}
      </div>
      <p className="small muted">
        The <Term id="analyzer">rules</Term> always decide first. The AI reads the same numbers and logs, names a <Term id="root-cause">root cause</Term> and cites the evidence it used. You can compare, and run its idea through the safeguards.
      </p>
      <div className="row">
        <button type="button" className="btn primary" onClick={ask} disabled={!detected || busy}>
          {busy ? <Loader2 size={16} className="pulse" aria-hidden /> : <Bot size={16} aria-hidden />} {busy ? 'Asking…' : 'Ask AI to diagnose'}
        </button>
        {!detected && <span className="small muted">Available once Sentinel has detected the problem.</span>}
      </div>

      {res?.notice && (
        <div className={`callout ${res.rateLimited ? 'warn' : 'warn'}`} role="status" style={{ marginTop: 'var(--space-3)' }}>
          <Bot size={18} aria-hidden />
          <div className="small">{res.notice}</div>
        </div>
      )}

      {res && a && rules && (
        <div style={{ marginTop: 'var(--space-3)' }}>
          <h3 style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
            <Scale size={16} aria-hidden /> AI vs rules
          </h3>
          <div className="ai-compare">
            <Verdict
              title={res.source === 'ai' ? 'AI says' : 'Offline explainer'}
              ai={res.source === 'ai'}
              icon={res.source === 'ai' ? <Sparkles size={14} aria-hidden /> : <Bot size={14} aria-hidden />}
              note={res.source === 'offline' ? 'The AI was not available, so this is the built-in rule-based explainer. It matches the rules, so there is no independent second opinion.' : undefined}
              a={{ category: a.category, service: a.service, action: a.recommended_action, confidence: a.confidence, text: a.root_cause }}
            />
            <Verdict
              title="Rules say"
              icon={<Scale size={14} aria-hidden />}
              a={{ category: CATEGORY_OF[rules.ruleCategory], service: rules.service, action: rules.recommendedAction, confidence: rules.confidence, text: rules.rootCause }}
              note={rules.extension ? 'Uses a Lab extension rule.' : undefined}
            />
          </div>
          <div className="agree" aria-label="Agreement">
            {[
              ['Category', sameCat],
              ['Service', sameSvc],
              ['Action', sameAct],
            ].map(([k, ok]) => (
              <span key={String(k)} className={`badge ${ok ? 'ok' : 'warn'}`}>
                {ok ? <Check size={12} aria-hidden /> : <X size={12} aria-hidden />} {k}: {ok ? 'agree' : 'differ'}
              </span>
            ))}
          </div>

          {a.reasoning && (
            <p className="small">
              <strong>Why:</strong> {a.reasoning}
            </p>
          )}
          <div className="stack" style={{ gap: 6 }}>
            <div className="small">
              <strong>Evidence</strong> (click to show it on the chart):
            </div>
            {a.evidence.length === 0 ? (
              <span className="small muted">No verifiable evidence was cited, so confidence is capped.</span>
            ) : (
              <div className="evidence">
                {a.evidence.map((ref) => (
                  <button key={ref} type="button" className="chip" onClick={() => highlight(ref)} title={ref.startsWith('s') ? 'A snapshot of metrics' : 'A log line'}>
                    {ref}
                  </button>
                ))}
                <button type="button" className="chip" onClick={() => onHighlight(null, null)}>
                  clear
                </button>
              </div>
            )}
            {a.why_not.length > 0 && (
              <div>
                <div className="small">
                  <strong>Why not the other actions?</strong>
                </div>
                <ul className="small" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {a.why_not.map((w) => (
                    <li key={w.action}>
                      <code>{w.action}</code>: {w.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div className="row" style={{ marginTop: 'var(--space-3)' }}>
            <button type="button" className="btn primary" onClick={execute} disabled={agent.finished || agent.phase === 'recovered'}>
              <Play size={16} aria-hidden /> Execute {res.source === 'ai' ? "AI's" : 'the'} suggested action: {a.recommended_action} {a.service}
            </button>
          </div>
          <p className="small muted" style={{ marginTop: 6 }}>
            It still goes through every safeguard: <Term id="allowlist">allowlist</Term>, <Term id="approval">approval</Term> for rollback and isolate, <Term id="rate-limit">rate limit</Term>, <Term id="cool-down">cool-down</Term> and <Term id="dry-run">dry-run</Term>.
          </p>
        </div>
      )}
    </section>
  )
}
