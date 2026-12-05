import { Flag, Pause, Play, RotateCcw, StepForward } from 'lucide-react'
import { Term } from './Term'
import type { LabSession, Speed } from '../state/useLabSession'

const SPEEDS: Speed[] = [1, 4, 16]

export function Controls({ s }: { s: LabSession }) {
  const finished = s.agent.finished
  return (
    <section className="card" aria-labelledby="ctl-h">
      <div className="card-head">
        <h2 id="ctl-h">2. Run it</h2>
        <span className="sim-clock badge" aria-live="off" title="Lab seconds since the start of the run (the Lab clock runs in your browser)">
          t = {s.agent.t}s
        </span>
      </div>
      <div className="controls">
        <div className="group">
          {!s.started || (!s.running && !finished) ? (
            <button type="button" className="btn primary" onClick={s.started ? s.resume : s.start} disabled={finished}>
              <Play size={16} aria-hidden /> {s.started ? 'Resume' : 'Start'}
            </button>
          ) : (
            <button type="button" className="btn" onClick={s.pause} disabled={finished}>
              <Pause size={16} aria-hidden /> Pause
            </button>
          )}
          <button type="button" className="btn" onClick={s.step} disabled={finished} title="Advance exactly one Lab second">
            <StepForward size={16} aria-hidden /> Step
          </button>
          <button type="button" className="btn" onClick={s.reset}>
            <RotateCcw size={16} aria-hidden /> Reset
          </button>
          <button type="button" className="btn" onClick={s.finish} disabled={finished || !s.started} title="End the run now and save it to History">
            <Flag size={16} aria-hidden /> Finish
          </button>
        </div>
        <div className="group" role="group" aria-label="Speed">
          <span className="small muted">Speed</span>
          <div className="seg">
            {SPEEDS.map((v) => (
              <button key={v} type="button" aria-pressed={s.speed === v} onClick={() => s.setSpeed(v)} title={`${v * 2} Lab seconds per real second`}>
                {v}x
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="controls" style={{ marginTop: 'var(--space-3)' }}>
        <label className="switch" title="Sentinel records what it would do but changes nothing">
          <input type="checkbox" checked={s.dryRun} onChange={(e) => s.setDryRun(e.target.checked)} /> <Term id="dry-run">Dry-run</Term>
        </label>
        <label className="switch" title="Rollback and isolate always need a yes from a person. Auto-approve answers yes for you.">
          <input type="checkbox" checked={s.approvalMode === 'auto-approve'} onChange={(e) => s.setApprovalMode(e.target.checked ? 'auto-approve' : 'manual')} /> Auto-<Term id="approval">approve</Term>
        </label>
        <label className="group">
          <span className="small muted">
            <Term id="seed">Seed</Term>
          </span>
          <input className="input" style={{ width: 110 }} type="number" min={0} value={s.seed} onChange={(e) => s.setSeed(Number(e.target.value))} aria-label="Random seed" />
          <button type="button" className="btn sm" onClick={() => s.setSeed(Math.floor(Math.random() * 100000))}>
            Shuffle
          </button>
        </label>
      </div>
    </section>
  )
}
