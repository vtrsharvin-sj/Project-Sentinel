import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ApiError, api } from '../api'
import type { DemoAutostartState } from '../components/TryIt'
import QuickScenarios from '../components/QuickScenarios'
import ComparisonBars from '../components/ComparisonBars'
import PipelineStages from '../components/PipelineStages'
import {
  DEFAULT_SEQUENCE,
  DEMO_FLOW,
  SCENARIO_CARDS,
  SCENARIO_INFO,
  flowStep,
  plainResult,
  fmtSeconds,
  scenarioTitle,
  type DemoResult,
  type DemoStatus,
} from '../demo'
import { useStore } from '../store'
import { Button, Icons, PageHeader } from '../components/ui'

interface Detail {
  rootCause: string | null
  action: string | null
}

const OUTCOME_LABEL: Record<string, string> = {
  resolved: 'Resolved',
  escalated: 'Escalated',
  timeout: 'Timed out',
  awaiting_approval: 'Waiting for approval',
  no_incident: 'No incident raised',
}

export default function Demo() {
  const approvals = useStore((s) => s.approvals)
  const setApprovals = useStore((s) => s.setApprovals)
  const eventStamp = useStore((s) => `${s.audit.length}|${s.incidents.length}|${s.approvals.length}`)

  const [status, setStatus] = useState<DemoStatus>({})
  const receivedAt = useRef(Date.now())
  const [now, setNow] = useState(Date.now())
  const [selected, setSelected] = useState<string>(DEFAULT_SEQUENCE[0])
  const [local, setLocal] = useState<Record<string, DemoResult>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detail, setDetail] = useState<Detail>({ rootCause: null, action: null })
  const [impact, setImpact] = useState<{ id: string; text: string; dependents: string[] } | null>(null)
  const [deciding, setDeciding] = useState(false)
  const cancel = useRef(false)
  const polling = useRef(false)
  const incidentRef = useRef<number | null | undefined>(null)

  const sequence = status.sequence?.length ? status.sequence : DEFAULT_SEQUENCE

  const poll = useCallback(async () => {
    if (polling.current) return
    polling.current = true
    try {
      const st: DemoStatus = await api.demoStatus()
      receivedAt.current = Date.now()
      setStatus(st)
      const id = st.incident_id ?? null
      if (id !== incidentRef.current) {
        incidentRef.current = id
        setDetail({ rootCause: null, action: null })
      }
      if (id !== null) {
        try {
          const inc = (await api.incident(id)) as any
          const actions = (inc?.actions ?? []) as Array<{ type: string; target: string }>
          const last = actions[actions.length - 1]
          setDetail({
            rootCause: inc?.report?.root_cause ?? null,
            action: last ? `${last.type} ${last.target}` : null,
          })
        } catch {
          /* incident detail is optional */
        }
      }
      if (st.awaiting_approval) {
        try {
          setApprovals(await api.approvals())
        } catch {
          /* approvals also arrive through the store */
        }
      }
    } catch {
      /* keep the previous status; the next poll retries */
    } finally {
      polling.current = false
    }
  }, [setApprovals])

  // Poll every second, and again whenever a WebSocket event changes the store.
  useEffect(() => {
    void poll()
    const t = setInterval(() => void poll(), 1000)
    return () => clearInterval(t)
  }, [poll])
  useEffect(() => {
    void poll()
  }, [eventStamp, poll])

  // Smooth live timers.
  useEffect(() => {
    if (!status.running) return
    const t = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(t)
  }, [status.running])

  const pendingApproval = useMemo(() => {
    if (!status.awaiting_approval) return null
    const pending = approvals.filter((a) => !a.status || a.status === 'pending')
    return (
      pending.find((a) => status.incident_id != null && String(a.incident_id) === String(status.incident_id)) ??
      (pending.length === 1 ? pending[0] : null)
    )
  }, [approvals, status.awaiting_approval, status.incident_id])

  const approvalId = pendingApproval ? String(pendingApproval.id) : null
  useEffect(() => {
    if (!approvalId) {
      setImpact(null)
      return
    }
    let live = true
    api
      .approvalImpact(approvalId)
      .then((r) => {
        const i = r?.impact ?? {}
        if (live)
          setImpact({
            id: approvalId,
            text: String(i.text ?? ''),
            dependents: Array.isArray(i.dependents) ? i.dependents.map(String) : [],
          })
      })
      .catch(() => live && setImpact({ id: approvalId, text: 'Impact preview unavailable.', dependents: [] }))
    return () => {
      live = false
    }
  }, [approvalId])

  // Finished results: server list merged with results returned by the run calls.
  const results = useMemo(() => {
    const byName: Record<string, DemoResult> = {}
    for (const r of status.results ?? []) byName[r.scenario] = r
    for (const [k, r] of Object.entries(local)) byName[k] = byName[k] ?? r
    return byName
  }, [status.results, local])

  const running = !!status.running
  const shown = status.scenario ?? null
  const finished = shown && !running ? results[shown] : undefined
  const stages = finished?.stages ?? status.stages
  const marks = finished?.marks ?? status.marks
  const liveElapsed = running ? (status.elapsed ?? 0) + (now - receivedAt.current) / 1000 : (finished?.ttr ?? 0)
  const baseline =
    Object.values(results).find((r) => r.comparison?.baseline_seconds)?.comparison?.baseline_seconds ?? null

  const runOne = async (name: string): Promise<DemoResult | null> => {
    let res: any
    try {
      res = await api.demoRun(name)
    } catch (e) {
      // The edge proxy cuts long requests (about 20 s) although the run continues on the server.
      // Follow it through the status instead of reporting a failure.
      if (!(e instanceof ApiError && (e.status === 0 || e.status === 502 || e.status === 504))) throw e
      for (let i = 0; i < 900 && !cancel.current; i++) {
        await new Promise((r) => setTimeout(r, 1000))
        const st: DemoStatus = await api.demoStatus().catch(() => ({ running: true }) as DemoStatus)
        if (!st.running) {
          const found = st.results?.find((x) => x.scenario === name) ?? null
          if (found) setLocal((l) => ({ ...l, [name]: found }))
          void poll()
          return found
        }
      }
      return null
    }
    const r = (res?.stages ?? null) as DemoResult | null
    if (r && typeof r === 'object' && 'scenario' in r) setLocal((l) => ({ ...l, [name]: r }))
    void poll()
    return r
  }

  const start = async (names: string[]) => {
    if (busy) return
    setBusy(true)
    setError(null)
    cancel.current = false
    try {
      for (let i = 0; i < names.length; i++) {
        if (cancel.current) break
        const r = await runOne(names[i])
        if (r && r.outcome !== 'resolved') break
        if (i < names.length - 1 && !cancel.current) {
          await api.resetFaults()
          await new Promise((res) => setTimeout(res, 1500))
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Demo run failed')
    } finally {
      setBusy(false)
      void poll()
    }
  }

  const reset = async () => {
    setError(null)
    try {
      cancel.current = true
      await api.resetFaults()
      setLocal({})
      void poll()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Reset failed')
    }
  }

  const decide = async (approve: boolean) => {
    if (!pendingApproval) return
    setDeciding(true)
    try {
      if (approve) await api.approve(pendingApproval.id)
      else await api.reject(pendingApproval.id, 'Rejected during demo')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Decision failed')
    } finally {
      setDeciding(false)
      void poll()
    }
  }

  // One-click "Try it": the confirmation dialog navigates here with the scenario to start.
  const location = useLocation()
  const navigate = useNavigate()
  const autostarted = useRef(false)
  const autostart = (location.state as DemoAutostartState | null)?.autostart
  useEffect(() => {
    if (!autostart || autostarted.current) return
    autostarted.current = true
    navigate(location.pathname, { replace: true, state: null })
    void start([autostart])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autostart])

  const step = flowStep(running, !!finished)
  const incidentLink = finished?.incident_id ?? status.incident_id ?? null

  const done = sequence.map((n) => results[n]).filter(Boolean) as DemoResult[]
  const finishedAll = done.length === sequence.length && !running
  const resolved = done.filter((r) => r.ttr != null)
  const meanTtr = resolved.length ? resolved.reduce((a, r) => a + (r.ttr ?? 0), 0) / resolved.length : null

  return (
    <section className="demo">
      <div className="demo-head">
        <PageHeader icon={Icons.Play} title="Demo" description="A real fault is injected into a live container of the demo application, then Sentinel diagnoses and fixes it while you watch. Press Run full demo to start." />
        <div className="demo-controls">
          <select
            className="demo-select"
            aria-label="Scenario"
            value={selected}
            disabled={busy || running}
            onChange={(e) => setSelected(e.target.value)}
          >
            {sequence.map((n) => (
              <option key={n} value={n}>
                {scenarioTitle(n)}
              </option>
            ))}
          </select>
          <Button variant="secondary" className="demo-btn" disabled={busy || running} onClick={() => void start([selected])}>
            Run scenario
          </Button>
          <Button className="demo-btn demo-btn-primary" disabled={busy || running} loading={busy && !running} onClick={() => void start(sequence)}>
            Run full demo
          </Button>
          <Button variant="ghost" className="demo-btn demo-btn-ghost" disabled={running && !busy} onClick={() => void reset()}>
            Reset environment
          </Button>
        </div>
      </div>
      {error && <p className="error-text demo-error">{error}</p>}

      <QuickScenarios testId="demo-quick" pageBusy={busy || running} onRun={(id) => start([id])} />

      <ol className="flow-steps" aria-label="Demo steps" data-testid="flow-steps">
        {DEMO_FLOW.map((f) => (
          <li
            key={f.n}
            className={`flow-step${step === f.n ? ' current' : step > f.n ? ' past' : ''}`}
            aria-current={step === f.n ? 'step' : undefined}
          >
            <b>Step {f.n}/{DEMO_FLOW.length}: {f.title}</b>
            <span>{f.body}</span>
          </li>
        ))}
      </ol>

      <div className="scenario-grid" data-testid="scenario-cards">
        {SCENARIO_CARDS.map((c) => (
          <div key={c.id} className={`card scenario-card${selected === c.id ? ' selected' : ''}`}>
            <h3>{c.title}</h3>
            <p><strong>What you will see:</strong> {c.see}</p>
            <span className="scenario-meta">{c.duration}</span>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || running}
              onClick={() => {
                setSelected(c.id)
                void start([c.id])
              }}
            >
              Run this
            </Button>
          </div>
        ))}
      </div>

      {finished && !running && (
        <div className="card whats-next" data-testid="demo-done">
          <p className="plain-result" data-testid="plain-result">{plainResult(finished)}</p>
          <h3>What next?</h3>
          <ul>
            {incidentLink != null && (
              <li><Link to={`/incidents/${incidentLink}`}>See the problem story: what happened and why</Link></li>
            )}
            <li><Link to="/reliability">Look at reliability</Link></li>
            <li><Link to="/copilot">Ask Sentinel a question</Link></li>
            {incidentLink != null && (
              <li><Link to={`/incidents/${incidentLink}`}>Read the post-incident review</Link></li>
            )}
          </ul>
        </div>
      )}

      <ul className="demo-seq" aria-label="Demo sequence">
        {sequence.map((n, i) => {
          const r = results[n]
          const cls = running && shown === n ? 'active' : r ? (r.outcome === 'resolved' ? 'ok' : 'bad') : ''
          return (
            <li key={n} className={`demo-seq-item ${cls}`} title={SCENARIO_INFO[n]?.blurb}>
              <span className="demo-seq-n">{i + 1}</span>
              {scenarioTitle(n)}
            </li>
          )
        })}
      </ul>

      <div className="card demo-stage-card">
        <div className="demo-stage-top">
          <div>
            <div className="demo-scenario">
              {shown ? (status.title ?? scenarioTitle(shown)) : 'Choose a scenario and press Run'}
            </div>
            {shown && (
              <div className="muted demo-sub">
                {running ? 'In progress' : (OUTCOME_LABEL[finished?.outcome ?? status.outcome ?? ''] ?? 'Idle')}
                {finished?.source ? ` · diagnosis by ${finished.source === 'llm' ? 'LLM' : 'rules'}` : ''}
              </div>
            )}
          </div>
          <div className="demo-clock" aria-label="Elapsed time" data-testid="elapsed">
            {shown ? fmtSeconds(liveElapsed) : '0.0s'}
          </div>
        </div>
        <PipelineStages stages={stages} marks={marks} running={running && !status.awaiting_approval} elapsed={liveElapsed} />

        <div className="demo-ai">
          <div className="demo-ai-box">
            <div className="demo-ai-label">Root cause</div>
            <div className={`demo-ai-text ${detail.rootCause ? 'shown' : ''}`}>
              {detail.rootCause ?? 'Waiting for diagnosis…'}
            </div>
          </div>
          <div className="demo-ai-box">
            <div className="demo-ai-label">Chosen action</div>
            <div className={`demo-ai-text ${detail.action ? 'shown' : ''}`}>
              {detail.action ?? 'Waiting for decision…'}
            </div>
          </div>
        </div>
      </div>

      {status.awaiting_approval && (
        <div className="card demo-approval" role="alert">
          <div className="demo-approval-head">Operator approval required</div>
          <p className="demo-approval-text">
            {impact?.text || 'Sentinel proposes a high-risk action and waits for a human decision.'}
          </p>
          {impact && impact.dependents.length > 0 && (
            <p className="muted">Affected dependents: {impact.dependents.join(', ')}</p>
          )}
          <div className="demo-approval-actions">
            <Button className="demo-btn demo-btn-ok" disabled={!pendingApproval} loading={deciding} onClick={() => void decide(true)}>
              Approve
            </Button>
            <Button className="demo-btn demo-btn-bad" disabled={!pendingApproval} loading={deciding} onClick={() => void decide(false)}>
              Reject
            </Button>
          </div>
        </div>
      )}

      <div className="demo-results">
        {sequence.map((n) => {
          const r = results[n]
          if (!r) return null
          const c = r.comparison ?? {}
          return (
            <div className="card demo-result" key={n}>
              <div className="demo-result-head">
                <span className="demo-result-title">{r.title || scenarioTitle(n)}</span>
                <span className={`demo-outcome ${r.outcome === 'resolved' ? 'ok' : 'bad'}`}>
                  {OUTCOME_LABEL[r.outcome ?? ''] ?? r.outcome}
                </span>
              </div>
              <ComparisonBars
                ttr={r.ttr ?? c.ttr_seconds}
                baseline={c.baseline_seconds ?? baseline}
                savedSeconds={c.saved_seconds}
                percentFaster={c.percent_faster}
              />
            </div>
          )
        })}
      </div>

      {(finishedAll || done.length > 1) && (
        <div className="card demo-summary">
          <h3 className="demo-summary-title">Summary</h3>
          <table className="demo-table">
            <thead>
              <tr>
                <th>Scenario</th>
                <th>Outcome</th>
                <th>Diagnosis</th>
                <th>Sentinel</th>
                <th>Manual</th>
                <th>Faster</th>
              </tr>
            </thead>
            <tbody>
              {done.map((r) => (
                <tr key={r.scenario}>
                  <td>{r.title || scenarioTitle(r.scenario)}</td>
                  <td>{OUTCOME_LABEL[r.outcome ?? ''] ?? r.outcome}</td>
                  <td>{r.source === 'llm' ? 'LLM' : r.source === 'rule_based' ? 'Rules' : '-'}</td>
                  <td>{fmtSeconds(r.ttr)}</td>
                  <td>{fmtSeconds(r.comparison?.baseline_seconds, 0)}</td>
                  <td>
                    {r.comparison?.percent_faster != null && r.comparison.faster
                      ? `${r.comparison.percent_faster.toFixed(1)}%`
                      : '-'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {meanTtr !== null && (
            <p className="demo-mean">
              Mean time to recovery {fmtSeconds(meanTtr)}
              {baseline ? ` against a manual baseline of ${fmtSeconds(baseline, 0)}` : ''}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
