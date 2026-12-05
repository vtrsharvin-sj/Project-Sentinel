import { Download, FileCode2, History as HistoryIcon, Terminal } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { SentinelAgent } from '../engine/agent'
import { exportRuns } from '../engine/history'
import type { RunRecord } from '../engine/record'
import { buildPythonScript, pythonFileName } from '../engine/pyexport'
import { downloadText, fmtSeconds } from '../lib/download'
import { Term } from './Term'

export const OUTCOME_LABEL: Record<RunRecord['outcome'], { text: string; cls: string }> = {
  recovered: { text: 'Recovered', cls: 'ok' },
  escalated: { text: 'Escalated to a person', cls: 'crit' },
  dry_run: { text: 'Dry-run (nothing changed)', cls: 'warn' },
  undetected: { text: 'Not detected', cls: 'warn' },
  stopped: { text: 'Stopped by you', cls: '' },
  running: { text: 'Running', cls: 'info' },
}

export function OutcomeBadge({ outcome }: { outcome: RunRecord['outcome'] }) {
  const o = OUTCOME_LABEL[outcome]
  return <span className={`badge ${o.cls}`}>{o.text}</span>
}

export function RunStats({ run }: { run: RunRecord }) {
  return (
    <div className="summary-grid">
      <div className="stat">
        <div className="v">{fmtSeconds(run.mttd)}</div>
        <div className="k">
          <Term id="mttd">Time to detect</Term>
        </div>
      </div>
      <div className="stat">
        <div className="v">{fmtSeconds(run.ttr)}</div>
        <div className="k">
          <Term id="ttr">Time to recover</Term>
        </div>
      </div>
      <div className="stat">
        <div className="v">{fmtSeconds(run.downtimeSeconds)}</div>
        <div className="k">
          <Term id="downtime">Downtime</Term>
        </div>
      </div>
      <div className="stat">
        <div className="v">{run.actions.filter((a) => a.result === 'applied').length}</div>
        <div className="k">Actions applied</div>
      </div>
    </div>
  )
}

export function exportPy(run: RunRecord): void {
  downloadText(pythonFileName(run), buildPythonScript(run), 'text/x-python')
}

export function exportJson(run: RunRecord): void {
  downloadText(`sentinel-lab-${run.scenario.id}-seed${run.seed}.json`, exportRuns([run]), 'application/json')
}

/** Shown when the run has data worth keeping: outcome, numbers, and the export buttons. */
export function RunSummary({ agent, saved }: { agent: SentinelAgent; saved: RunRecord | null }) {
  const run = saved ?? agent.toRecord('preview', new Date().toISOString())
  const done = agent.finished || agent.outcome === 'recovered'
  if (!done) return null
  return (
    <section className="card" aria-labelledby="sum-h">
      <div className="card-head">
        <h2 id="sum-h">Result</h2>
        <OutcomeBadge outcome={run.outcome} />
      </div>
      <RunStats run={run} />
      <p className="small muted" style={{ marginTop: 8 }}>
        {run.outcome === 'recovered' &&
          (run.faultStillPresent
            ? 'Sentinel verified health and metrics, and the problem was contained by cutting the service off. The fault itself is still there.'
            : 'Sentinel verified health and metrics, and the injected fault is really gone (the simulator knows the ground truth).')}
        {run.outcome === 'escalated' && 'Sentinel stopped on purpose: it never keeps trying risky things. A person has to take over.'}
      </p>
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" className="btn" onClick={() => exportPy(run)} title="Download a ready-to-run Python script that redraws this run's charts">
          <FileCode2 size={16} aria-hidden /> Export this run as Matplotlib script
        </button>
        <button type="button" className="btn" onClick={() => exportJson(run)}>
          <Download size={16} aria-hidden /> Run JSON
        </button>
        {saved && (
          <Link className="btn" to="/history">
            <HistoryIcon size={16} aria-hidden /> Open in History
          </Link>
        )}
      </div>
    </section>
  )
}

export function LogsPanel({ agent, highlightT }: { agent: SentinelAgent; highlightT: number | null }) {
  const logs = agent.sim.logs.slice(-60).reverse()
  return (
    <section className="card" aria-labelledby="log-h">
      <div className="card-head">
        <h2 id="log-h">
          <Terminal size={18} aria-hidden /> Logs
        </h2>
        <span className="small muted">service logs and Sentinel's own lines</span>
      </div>
      {logs.length === 0 ? (
        <div className="empty" style={{ padding: 'var(--space-3)' }}>
          <p className="small">No logs yet. Press Start.</p>
        </div>
      ) : (
        <div className="log-box" role="log" aria-label="Logs, newest first" tabIndex={0}>
          {logs.map((l, i) => (
            <div key={`${l.t}-${i}`} className={`log-line l-${l.service === 'sentinel' ? 'sentinel' : l.level}${highlightT !== null && l.t === highlightT ? ' hl' : ''}`}>
              {String(l.t).padStart(4, ' ')}s [{l.service}] {l.line}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
