import { AlertTriangle, CheckCircle2, ChevronRight, Hand, Info, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react'
import { useState } from 'react'
import type { SentinelAgent } from '../engine/agent'
import type { DecisionStatus } from '../engine/record'
import { ACTIONS, SERVICES, type ActionType, type ServiceName } from '../engine/types'
import { Term } from './Term'

const ICON: Record<DecisionStatus, typeof Info> = { ok: CheckCircle2, warn: AlertTriangle, fail: XCircle, info: Info }

function stages(agent: SentinelAgent) {
  const t = agent.times
  const phase = agent.phase
  const detectDone = t.detectedT !== null
  const diagDone = t.diagnosedT !== null
  const actDone = t.actedT !== null
  const recovered = agent.outcome === 'recovered'
  const escalated = agent.outcome === 'escalated' || agent.outcome === 'dry_run'
  const cls = (done: boolean, active: boolean, fail = false) => (fail ? 'stage fail' : done ? 'stage done' : active ? 'stage active' : 'stage')
  return [
    { label: '1 Detect', cls: cls(detectDone, !detectDone && agent.t >= t.onsetT) },
    { label: '2 Diagnose', cls: cls(diagDone, detectDone && !diagDone) },
    { label: '3 Act', cls: cls(actDone, diagDone && !actDone && !escalated, escalated && !actDone) },
    { label: '4 Verify', cls: cls(recovered, phase === 'verifying' || phase === 'acting', escalated && actDone && !recovered) },
  ]
}

export function DecisionPanel({ agent }: { agent: SentinelAgent }) {
  const list = [...agent.decisions].reverse()
  return (
    <section className="card" aria-labelledby="dec-h">
      <div className="card-head">
        <h2 id="dec-h">
          <ShieldCheck size={18} aria-hidden /> Decisions
        </h2>
        <span className="badge">{agent.phase.replace(/_/g, ' ')}</span>
      </div>
      <div className="stage-steps" aria-label="Pipeline">
        {stages(agent).map((s) => (
          <div key={s.label} className={s.cls}>
            {s.label}
          </div>
        ))}
      </div>
      {list.length === 0 ? (
        <div className="empty" style={{ padding: 'var(--space-4)' }}>
          <Info size={28} aria-hidden />
          <h3>Nothing decided yet</h3>
          <p className="small">Press Start. Every detection, diagnosis, safeguard check, action and verification shows up here with its reason.</p>
        </div>
      ) : (
        <ol className="decision-list" aria-label="Decision log, newest first">
          {list.map((d, i) => {
            const Icon = ICON[d.status]
            return (
              <li key={`${d.t}-${i}`} className={`decision ${d.status}`}>
                <Icon size={16} aria-hidden />
                <div>
                  <div className="d-title">
                    <span className="mono muted">{d.t}s</span> {d.title}
                  </div>
                  <div className="d-detail">
                    {d.detail} <span className="badge" style={{ marginLeft: 4 }}>{d.source}</span>
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
      )}
      {agent.diagnosis && agent.diagnosis.checks.length > 0 && (
        <details style={{ marginTop: 'var(--space-3)' }}>
          <summary className="small" style={{ cursor: 'pointer', fontWeight: 600 }}>
            How the <Term id="analyzer">rule-based analyzer</Term> decided
          </summary>
          <ol className="small" style={{ margin: '6px 0 0', paddingLeft: 20 }}>
            {agent.diagnosis.checks.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ol>
          {agent.diagnosis.extension && <p className="small muted">This signature is a Lab extension; the real analyzer has no rule for it.</p>}
        </details>
      )}
    </section>
  )
}

export function ApprovalCard({ agent, onDecide }: { agent: SentinelAgent; onDecide: () => void }) {
  const ap = agent.pendingApproval
  if (!ap) return null
  const left = Math.max(0, ap.expiresT - agent.t)
  return (
    <section className="approval-card" id="approval-card" role="alertdialog" aria-labelledby="ap-h" aria-describedby="ap-d" tabIndex={-1}>
      <h3 id="ap-h">
        <ShieldAlert size={20} aria-hidden /> Approval needed: {ap.action} {ap.target}
      </h3>
      <p id="ap-d" style={{ marginTop: 6 }}>
        {ap.origin === 'ai' ? 'The AI suggested this' : ap.origin === 'user' ? 'You asked for this' : 'Sentinel wants to do this'}. <Term id={ap.action === 'rollback' ? 'rollback' : 'isolate'}>{ap.action}</Term> is a sensitive action, so Sentinel waits for your decision.
      </p>
      <div className="blast">
        <strong>
          <Term id="blast-radius">Blast radius</Term>:
        </strong>{' '}
        {ap.blast.summary}
        <div className="small muted">
          Affected: {ap.blast.affected.length ? ap.blast.affected.join(', ') : 'none'} · Criticality {Math.round(ap.blast.criticality * 100)}% · {ap.blast.disruptionSeconds === null ? 'lasts until undone' : `about ${ap.blast.disruptionSeconds}s`}
        </div>
      </div>
      <p className="small">Why: {ap.reason}</p>
      <p className="small muted">The simulation keeps running while you decide, and users keep seeing errors. The request expires in {left}s.</p>
      <div className="row">
        <button type="button" className="btn ok" onClick={() => (agent.approve(ap.id), onDecide())}>
          <CheckCircle2 size={16} aria-hidden /> Approve
        </button>
        <button type="button" className="btn danger" onClick={() => (agent.reject(ap.id), onDecide())}>
          <XCircle size={16} aria-hidden /> Reject
        </button>
      </div>
    </section>
  )
}

/** Try an allowlisted action yourself. It goes through the same safeguards as Sentinel's own actions. */
export function ManualActions({ agent, onDone }: { agent: SentinelAgent; onDone: (msg: string) => void }) {
  const [action, setAction] = useState<ActionType>('restart')
  const [target, setTarget] = useState<ServiceName>('orders-api')
  const run = () => {
    const r = agent.requestAction(action, target, 'user')
    onDone(r.message)
  }
  return (
    <section className="card" aria-labelledby="man-h">
      <div className="card-head">
        <h2 id="man-h">
          <Hand size={18} aria-hidden /> Try an action yourself
        </h2>
      </div>
      <p className="small muted">
        Pick one of the four <Term id="allowlist">allowed actions</Term>. It must pass the same safeguards (<Term id="approval">approval</Term>, <Term id="cool-down">cool-down</Term>, <Term id="rate-limit">rate limit</Term>, <Term id="dry-run">dry-run</Term>) as Sentinel's own.
      </p>
      <div className="row">
        <select className="input" style={{ width: 'auto' }} value={action} onChange={(e) => setAction(e.target.value as ActionType)} aria-label="Action">
          {ACTIONS.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <ChevronRight size={14} aria-hidden />
        <select className="input" style={{ width: 'auto' }} value={target} onChange={(e) => setTarget(e.target.value as ServiceName)} aria-label="Target service">
          {SERVICES.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
        <button type="button" className="btn" onClick={run} disabled={agent.finished}>
          Run it
        </button>
      </div>
    </section>
  )
}
