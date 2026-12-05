import { useEffect, useRef, useState } from 'react'
import { request } from '../api'
import { StateView, UtilBar, formatEta, useFetch } from './InsightShared'

// ---------------------------------------------------------------- Predictions
interface Prediction {
  id: number
  service: string
  metric: string
  current: number
  eta_seconds: number
}

export function PredictionsPanel() {
  const state = useFetch(() => request<Prediction[]>('/predictions'), [])
  const fetchedAt = useRef(Date.now())
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    if (state.data) fetchedAt.current = Date.now()
  }, [state.data])
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    const r = setInterval(state.reload, 15000)
    return () => {
      clearInterval(t)
      clearInterval(r)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <StateView state={state} isEmpty={(d) => d.length === 0} empty="No failures predicted. All tracked resources are stable.">
      {(list) => (
        <table className="table">
          <thead>
            <tr><th>Service</th><th>Metric</th><th>Current</th><th>Predicted failure in</th></tr>
          </thead>
          <tbody>
            {list.map((p) => {
              const remaining = p.eta_seconds - (now - fetchedAt.current) / 1000
              return (
                <tr key={p.id}>
                  <td>{p.service}</td>
                  <td className="mono">{p.metric}</td>
                  <td>{Number(p.current).toFixed(1)}</td>
                  <td>
                    <span className={`chip tone-${remaining < 300 ? 'danger' : 'warn'}`} data-testid="eta">
                      {formatEta(remaining)}
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </StateView>
  )
}

// ---------------------------------------------------------------- Log patterns
interface Pattern {
  service: string
  template: string
  count: number
  early: number
  late: number
  growth: number
  example?: string
}

const WINDOWS = ['5m', '15m', '1h', '6h']

export function LogPatternsPanel({ services }: { services: string[] }) {
  const [service, setService] = useState('')
  const [windowSel, setWindowSel] = useState('15m')
  const [by, setBy] = useState<'count' | 'growth'>('count')
  const state = useFetch(
    () => request<Pattern[]>('/logs/patterns', { query: { service, window: windowSel, by } }),
    [service, windowSel, by],
  )
  return (
    <div>
      <div className="toolbar">
        <label>
          Service
          <select value={service} onChange={(e) => setService(e.target.value)} aria-label="Service">
            <option value="">all</option>
            {services.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label>
          Window
          <select value={windowSel} onChange={(e) => setWindowSel(e.target.value)} aria-label="Window">
            {WINDOWS.map((w) => <option key={w}>{w}</option>)}
          </select>
        </label>
        <label>
          Rank by
          <select value={by} onChange={(e) => setBy(e.target.value as 'count' | 'growth')} aria-label="Rank by">
            <option value="count">count</option>
            <option value="growth">growth</option>
          </select>
        </label>
      </div>
      <StateView state={state} isEmpty={(d) => d.length === 0} empty="No log patterns in this window.">
        {(list) => (
          <table className="table">
            <thead>
              <tr><th>Service</th><th>Template</th><th>Count</th><th>Growth</th><th /></tr>
            </thead>
            <tbody>
              {list.map((p) => (
                <tr key={`${p.service}|${p.template}`}>
                  <td>{p.service}</td>
                  <td className="mono wrap" title={p.example}>{p.template}</td>
                  <td>{p.count}</td>
                  <td>{p.growth.toFixed(2)}×</td>
                  <td>{p.early === 0 && <span className="chip tone-warn">new</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </StateView>
    </div>
  )
}

// ---------------------------------------------------------------- Cost
interface Recommendation {
  service: string
  resource: string
  kind: 'idle' | 'over_provisioned'
  observed: { avg: number; peak: number }
  current_limit: number
  proposed_limit: number
  estimated_saving_percent: number
}
interface Utilization {
  service: string
  resources: Record<string, { limit: number | null; avg_pct: number | null; peak_pct: number | null }>
}
interface CostView {
  recommendations: Recommendation[]
  utilization: Utilization[]
}

export function CostPanel() {
  const state = useFetch(() => request<CostView>('/cost/recommendations'), [])
  return (
    <StateView state={state} isEmpty={(d) => d.recommendations.length === 0 && d.utilization.length === 0}
      empty="No utilization data yet.">
      {(d) => (
        <div className="stack">
          <p className="advisory" role="note">
            Advisory only. Sentinel never applies these limits; review and change them yourself.
          </p>
          <h3>Utilization (peak over period)</h3>
          <table className="table">
            <thead><tr><th>Service</th><th>Resource</th><th>Average</th><th>Peak</th></tr></thead>
            <tbody>
              {d.utilization.flatMap((u) =>
                Object.entries(u.resources).map(([res, r]) => (
                  <tr key={`${u.service}-${res}`}>
                    <td>{u.service}</td>
                    <td>{res}</td>
                    <td><UtilBar pct={r.avg_pct} label={`${u.service} ${res} avg`} /></td>
                    <td><UtilBar pct={r.peak_pct} label={`${u.service} ${res} peak`} /></td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
          <h3>Recommendations</h3>
          {d.recommendations.length === 0 ? (
            <div className="state-box muted">No over-provisioned or idle services detected.</div>
          ) : (
            <table className="table">
              <thead>
                <tr><th>Service</th><th>Resource</th><th>Finding</th><th>Current</th><th>Proposed</th><th>Est. saving</th></tr>
              </thead>
              <tbody>
                {d.recommendations.map((r) => (
                  <tr key={`${r.service}-${r.resource}`}>
                    <td>{r.service}</td>
                    <td>{r.resource}</td>
                    <td><span className={`chip tone-${r.kind === 'idle' ? 'warn' : 'ok'}`}>{r.kind.replace('_', '-')}</span></td>
                    <td>{r.current_limit}</td>
                    <td>{r.proposed_limit.toFixed(1)}</td>
                    <td>{r.estimated_saving_percent.toFixed(0)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </StateView>
  )
}

// ---------------------------------------------------------------- Runbooks
interface Runbook {
  category: string
  title: string
  steps: { order?: number; action_type?: string; target?: string }[]
  average_ttr_seconds?: number | null
  times_used: number
}

export function RunbooksPanel() {
  const state = useFetch(() => request<Runbook[]>('/runbooks'), [])
  return (
    <StateView state={state} isEmpty={(d) => d.length === 0}
      empty="No runbooks yet. They are generated after incidents are resolved.">
      {(list) => (
        <div className="stack">
          {list.map((r) => (
            <div className="card inner" key={r.category}>
              <div className="row-between">
                <h3>{r.title}</h3>
                <span className="chip">{r.category}</span>
              </div>
              <ol>
                {r.steps.map((s, i) => (
                  <li key={i}>{s.action_type ?? 'step'}{s.target ? ` → ${s.target}` : ''}</li>
                ))}
              </ol>
              <p className="muted small">
                Used {r.times_used}×{r.average_ttr_seconds != null ? ` · avg recovery ${formatEta(r.average_ttr_seconds)}` : ''}
              </p>
            </div>
          ))}
        </div>
      )}
    </StateView>
  )
}

// ---------------------------------------------------------------- Knowledge
interface Knowledge {
  id: number
  incident_id?: number | null
  service?: string | null
  category?: string | null
  signature?: string[]
  root_cause?: string | null
  action?: string | null
  outcome?: string | null
  ttr_seconds?: number | null
}

export function KnowledgePanel() {
  const state = useFetch(() => request<Knowledge[]>('/knowledge'), [])
  return (
    <StateView state={state} isEmpty={(d) => d.length === 0} empty="The knowledge base is empty.">
      {(list) => (
        <table className="table">
          <thead>
            <tr><th>Incident</th><th>Service</th><th>Category</th><th>Root cause</th><th>Action</th><th>Outcome</th><th>TTR</th></tr>
          </thead>
          <tbody>
            {list.map((k) => (
              <tr key={k.id}>
                <td>{k.incident_id != null ? `#${k.incident_id}` : '—'}</td>
                <td>{k.service ?? '—'}</td>
                <td>{k.category ?? '—'}</td>
                <td className="wrap">{k.root_cause ?? '—'}</td>
                <td>{k.action ?? '—'}</td>
                <td><span className={`chip tone-${k.outcome === 'resolved' ? 'ok' : 'danger'}`}>{k.outcome ?? '—'}</span></td>
                <td>{k.ttr_seconds != null ? formatEta(k.ttr_seconds) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </StateView>
  )
}
