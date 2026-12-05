import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { SentinelAgent } from '../engine/agent'
import { loadRuns, saveRun } from '../engine/history'
import type { RunRecord } from '../engine/record'
import type { Scenario } from '../engine/types'
import { newRunId } from '../lib/download'

export type Speed = 1 | 4 | 16
/** Simulated seconds that pass per real second at 1x. */
export const TICKS_PER_SECOND_AT_1X = 2
export const UI_INTERVAL_MS = 200
export type ApprovalMode = 'manual' | 'auto-approve'

export interface LabSession {
  agent: SentinelAgent
  /** Changes whenever the agent moved, so views can re-render. */
  version: number
  scenario: Scenario
  seed: number
  started: boolean
  running: boolean
  speed: Speed
  dryRun: boolean
  approvalMode: ApprovalMode
  saved: RunRecord | null
  savedCount: number
  selectScenario: (s: Scenario) => void
  setSeed: (n: number) => void
  setSpeed: (s: Speed) => void
  setDryRun: (on: boolean) => void
  setApprovalMode: (m: ApprovalMode) => void
  start: () => void
  pause: () => void
  resume: () => void
  step: () => void
  reset: () => void
  finish: () => void
  refresh: () => void
}

/**
 * Owns one simulation run: the agent, the real-time clock that drives it (1x, 4x, 16x), pause and
 * step, and saving the finished run to history. Rendering reads the agent through `version`.
 */
export function useLabSession(initialScenario: Scenario, initialSeed = 1): LabSession {
  const [scenario, setScenario] = useState(initialScenario)
  const [seed, setSeedState] = useState(initialSeed)
  const [resetKey, setResetKey] = useState(0)
  const [speed, setSpeed] = useState<Speed>(4)
  const [running, setRunning] = useState(false)
  const [started, setStarted] = useState(false)
  const [dryRun, setDryRunState] = useState(false)
  const [approvalMode, setApprovalModeState] = useState<ApprovalMode>('manual')
  const [saved, setSaved] = useState<RunRecord | null>(null)
  const [savedCount, setSavedCount] = useState(() => loadRuns().length)
  const [version, bump] = useReducer((n: number) => n + 1, 0)
  const cfg = useRef({ dryRun, approvalMode })
  cfg.current = { dryRun, approvalMode }
  const persisted = useRef<SentinelAgent | null>(null)

  const agent = useMemo(
    () => new SentinelAgent(scenario, { seed, config: { approval: cfg.current.approvalMode, dryRun: cfg.current.dryRun, escalationGraceSeconds: 90, tailSeconds: 20 } }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scenario, seed, resetKey],
  )

  const persist = useCallback(
    (a: SentinelAgent) => {
      if (persisted.current === a) return
      persisted.current = a
      const rec = a.toRecord(newRunId(), new Date().toISOString())
      saveRun(rec)
      setSaved(rec)
      setSavedCount(loadRuns().length)
    },
    [],
  )

  // clock
  useEffect(() => {
    if (!running) return
    let last = performance.now()
    let acc = 0
    const id = setInterval(() => {
      const now = performance.now()
      const dt = Math.min(now - last, 600)
      last = now
      acc += (speed * TICKS_PER_SECOND_AT_1X * dt) / 1000
      let n = Math.min(Math.floor(acc), 240)
      acc -= Math.floor(acc)
      while (n-- > 0 && !agent.finished) agent.tick()
      bump()
      if (agent.finished) {
        setRunning(false)
        persist(agent)
      }
    }, UI_INTERVAL_MS)
    return () => clearInterval(id)
  }, [running, speed, agent, persist])

  const clear = useCallback(() => {
    setRunning(false)
    setStarted(false)
    setSaved(null)
  }, [])

  useEffect(() => {
    agent.setDryRun(dryRun)
  }, [agent, dryRun])
  useEffect(() => {
    agent.setApprovalMode(approvalMode)
  }, [agent, approvalMode])

  return {
    agent,
    version,
    scenario,
    seed,
    started,
    running,
    speed,
    dryRun,
    approvalMode,
    saved,
    savedCount,
    selectScenario: (s) => {
      clear()
      setScenario(s)
    },
    setSeed: (n) => {
      clear()
      setSeedState(Math.max(0, Math.min(4_294_967_295, Math.trunc(Number.isFinite(n) ? n : 1))))
    },
    setSpeed,
    setDryRun: setDryRunState,
    setApprovalMode: setApprovalModeState,
    start: () => {
      setStarted(true)
      setRunning(true)
    },
    pause: () => setRunning(false),
    resume: () => setRunning(true),
    step: () => {
      if (agent.finished) return
      setStarted(true)
      setRunning(false)
      agent.tick()
      bump()
      if (agent.finished) persist(agent)
    },
    reset: () => {
      clear()
      setResetKey((k) => k + 1)
    },
    finish: () => {
      agent.stop()
      setRunning(false)
      bump()
      persist(agent)
    },
    refresh: bump,
  }
}
