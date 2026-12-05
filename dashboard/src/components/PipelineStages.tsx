import { STAGES, STAGE_LABELS, fmtSeconds, stageStatuses } from '../demo'

export interface PipelineStagesProps {
  /** Elapsed seconds per stage (null/undefined until the stage is finished). */
  stages?: Record<string, number | null | undefined>
  /** Seconds since scenario start at which each stage finished. */
  marks?: Record<string, number | null | undefined>
  running: boolean
  /** Live seconds since the scenario started (drives the running stage timer). */
  elapsed?: number
}

export default function PipelineStages({ stages, marks, running, elapsed = 0 }: PipelineStagesProps) {
  const status = stageStatuses(stages, running)
  let lastMark = 0
  for (const s of STAGES) {
    const m = marks?.[s]
    if (m !== null && m !== undefined) lastMark = m
  }
  return (
    <ol className="pipeline" aria-label="Recovery pipeline">
      {STAGES.map((s, i) => {
        const st = status[s]
        const done = stages?.[s]
        const time = st === 'done' ? done : st === 'running' ? Math.max(0, elapsed - lastMark) : null
        return (
          <li key={s} className={`pipe-stage pipe-${st}`} data-stage={s} data-status={st}>
            <div className="pipe-node">
              <span className="pipe-index">{st === 'done' ? '✓' : i + 1}</span>
            </div>
            <div className="pipe-label">{STAGE_LABELS[s]}</div>
            <div className="pipe-time" data-testid={`time-${s}`}>
              {st === 'pending' ? '–' : fmtSeconds(time)}
            </div>
            <div className="pipe-state">{st}</div>
          </li>
        )
      })}
    </ol>
  )
}
