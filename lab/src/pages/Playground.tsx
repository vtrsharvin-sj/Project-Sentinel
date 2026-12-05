import { ArrowRight, Compass } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AiPanel } from '../components/AiPanel'
import { Controls } from '../components/Controls'
import { ApprovalCard, DecisionPanel, ManualActions } from '../components/DecisionPanel'
import { LivePanel } from '../components/LivePanel'
import type { Highlight } from '../components/MetricChart'
import { QuickRow } from '../components/QuickRow'
import { LogsPanel, RunSummary } from '../components/RunSummary'
import { ScenarioPanel } from '../components/ScenarioPanel'
import { DEFAULT_SCENARIO_ID, SCENARIOS, getScenario } from '../engine/scenarios'
import type { MetricName, Scenario } from '../engine/types'
import { nextStep, type NextAction } from '../lib/nextStep'
import { useLabSession } from '../state/useLabSession'

export function PlaygroundPage() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const initial = getScenario(params.get('scenario') ?? DEFAULT_SCENARIO_ID) ?? SCENARIOS[0]
  const s = useLabSession(initial, 1)
  const { agent } = s
  const [custom, setCustom] = useState<Scenario | null>(null)
  const [highlight, setHighlight] = useState<Highlight | null>(null)
  const [focusMetric, setFocusMetric] = useState<MetricName | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [hasAi, setHasAi] = useState(false)
  const aiCtl = useRef<{ ask: () => void; run: () => void; hasAnswer: () => boolean } | null>(null)

  useEffect(() => {
    document.title = 'Playground · Sentinel Lab'
  }, [])
  // A one-click link from the landing page (?autostart=1) starts the chosen problem at once.
  const autostarted = useRef(false)
  useEffect(() => {
    if (autostarted.current || params.get('autostart') !== '1') return
    autostarted.current = true
    s.start()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!message) return
    const id = setTimeout(() => setMessage(null), 6000)
    return () => clearTimeout(id)
  }, [message])
  useEffect(() => {
    setHasAi(false)
    setHighlight(null)
  }, [agent])

  const onHighlight = useCallback((h: Highlight | null, metric: MetricName | null) => {
    setHighlight(h)
    setFocusMetric(metric)
  }, [])

  const step = nextStep({
    started: s.started,
    running: s.running,
    finished: agent.finished,
    phase: agent.phase,
    secondsToOnset: agent.times.onsetT - agent.t,
    outcome: agent.outcome,
    pendingApproval: agent.pendingApproval,
    dryRun: s.dryRun,
    aiAsked: hasAi,
    hasAiAnswer: hasAi,
    speed: s.speed,
  })

  const act = (id: NextAction) => {
    switch (id) {
      case 'start':
        return s.start()
      case 'resume':
        return s.resume()
      case 'reset':
        return s.reset()
      case 'faster':
        return s.setSpeed(16)
      case 'history':
        return navigate('/history')
      case 'approve': {
        const el = document.getElementById('approval-card')
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return el?.focus()
      }
      case 'ask-ai':
        return aiCtl.current?.ask()
      case 'run-ai':
        return aiCtl.current?.run()
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Playground</h1>
          <p>Break a modelled system and watch Sentinel detect, diagnose, act and verify. Everything runs in your browser. Services: gateway, orders-api, postgres, redis.</p>
        </div>
        <span className="badge info" style={{ whiteSpace: 'normal', maxWidth: '100%' }}>Lab data (generated in your browser)</span>
      </div>

      <div className="next-step" role="region" aria-label="What to do next" aria-live="polite">
        <Compass className="ns-icon" size={26} aria-hidden />
        <div className="ns-text">
          <div className="small muted" style={{ textTransform: 'uppercase', letterSpacing: 0.6, fontWeight: 700 }}>
            What to do next
          </div>
          <div className="ns-title">{step.title}</div>
          <div className="small">{step.body}</div>
        </div>
        {step.action && (
          <button type="button" className="btn primary" onClick={() => act(step.action!.id)}>
            {step.action.label} <ArrowRight size={16} aria-hidden />
          </button>
        )}
      </div>

      <ApprovalCard agent={agent} onDecide={s.refresh} />

      <QuickRow
        activeId={s.started ? s.scenario.id : undefined}
        onPick={(sc) => {
          // Picking the problem that is already loaded starts it again from the beginning.
          if (sc.id === s.scenario.id) s.reset()
          else s.selectScenario(sc)
          s.start()
        }}
      />

      <div className="pg-layout">
        <div className="stack">
          <ScenarioPanel
            scenario={s.scenario}
            custom={custom}
            onSelect={(sc) => s.selectScenario(sc)}
            onCustom={(sc) => {
              setCustom(sc)
              s.selectScenario(sc)
            }}
          />
          <Controls s={s} />
          <LivePanel s={s} highlight={highlight} focusMetric={focusMetric} />
          <RunSummary agent={agent} saved={s.saved} />
        </div>
        <aside className="stack" aria-label="Sentinel's decisions">
          <DecisionPanel agent={agent} />
          <AiPanel
            agent={agent}
            version={s.version}
            onHighlight={onHighlight}
            onChanged={(has) => {
              setHasAi(has)
              s.refresh()
            }}
            onMessage={setMessage}
            controlRef={aiCtl}
          />
          <ManualActions agent={agent} onDone={(m) => (setMessage(m), s.refresh())} />
          <LogsPanel agent={agent} highlightT={highlight?.t ?? null} />
        </aside>
      </div>
      {message && (
        <div className="toast" role="status">
          {message}
        </div>
      )}
    </div>
  )
}
