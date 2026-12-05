import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ApiError, api } from '../api'
import { plainResult, scenarioTitle } from '../demo'
import type { DemoResult, DemoStatus } from '../demo'
import { QUICK_SCENARIOS, disabledReason, openIncidents, quickScenario } from '../quickScenarios'
import type { QuickId } from '../quickScenarios'
import { useStore } from '../store'
import { useSignedIn } from '../useSignedIn'
import PipelineStages from './PipelineStages'
import type { DemoAutostartState } from './TryIt'
import { Button, Card, ConfirmDialog, Icons, Tooltip, toast } from './ui'

/**
 * The row of one-click scenario buttons. Presentational: it knows nothing about the network.
 * `onRun` is called only after the operator confirms in the dialog.
 */
export function QuickScenarioRow({
  signedIn,
  demoRunning,
  openCount,
  demoAvailable,
  onRun,
  activeId,
  testId = 'quick-scenarios',
}: {
  signedIn: boolean
  demoRunning: boolean
  openCount: number
  demoAvailable?: boolean
  onRun: (id: QuickId) => void
  /** The scenario that is currently running, shown as pressed. */
  activeId?: string | null
  testId?: string
}) {
  const [pending, setPending] = useState<QuickId | null>(null)
  const reason = disabledReason({ signedIn, demoRunning, openCount, demoAvailable })
  const chosen = pending ? quickScenario(pending) : undefined

  return (
    <div className="quick-wrap" data-testid={testId}>
      <div className="quick-row" role="group" aria-label="Quick scenarios" aria-describedby={reason ? `${testId}-why` : undefined}>
        {QUICK_SCENARIOS.map((s) => {
          const Icon = s.icon
          return (
            <Tooltip key={s.id} text={`${s.tooltip} Takes ${s.estimate}.`} below>
              <button
                type="button"
                className={`quick-btn${activeId === s.id ? ' active' : ''}`}
                disabled={reason !== null}
                data-testid={`quick-${s.id}`}
                onClick={() => setPending(s.id)}
              >
                <Icon size={20} aria-hidden />
                <span className="quick-label">{s.label}</span>
                <span className="quick-est">{s.estimate}</span>
              </button>
            </Tooltip>
          )
        })}
      </div>
      {reason && (
        <p className="quick-why" id={`${testId}-why`} role="status" data-testid={`${testId}-why`}>
          <Icons.Info size={16} aria-hidden /> {reason}
        </p>
      )}
      {chosen && (
        <ConfirmDialog
          title={`${chosen.label}?`}
          confirmLabel="Yes, run it"
          cancelLabel="Not now"
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const id = chosen.id
            setPending(null)
            onRun(id)
          }}
          message={
            <>
              <p>{chosen.tooltip}</p>
              <ol>
                <li>A real fault goes into the live demo application. Nothing else is touched.</li>
                <li>Sentinel notices it, works out the cause and fixes it while you watch.</li>
                {chosen.needsApproval && <li>It asks for your OK before it rolls the update back.</li>}
              </ol>
              <p>This takes {chosen.estimate}.</p>
            </>
          }
        />
      )}
    </div>
  )
}

/** Poll the demo status: every second while something runs, every few seconds otherwise. */
function useDemoStatus(fast: boolean): { status: DemoStatus | null; receivedAt: number } {
  const [state, setState] = useState<{ status: DemoStatus | null; receivedAt: number }>({ status: null, receivedAt: 0 })
  useEffect(() => {
    let alive = true
    const tick = async () => {
      try {
        const s = (await api.demoStatus()) as DemoStatus
        if (alive) setState({ status: s, receivedAt: Date.now() })
      } catch {
        /* keep the last status; the next poll retries */
      }
    }
    void tick()
    const t = setInterval(tick, fast ? 1000 : 4000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [fast])
  return state
}

/**
 * Quick scenarios wired to the live demo. On the Demo page, pass `onRun` so the page's own run
 * logic (progress, approval card, results) is used. On Home, the row runs the scenario itself and
 * shows the six-stage pipeline underneath.
 */
export default function QuickScenarios({
  onRun,
  pageBusy = false,
  title = 'Quick scenarios',
  testId,
}: {
  onRun?: (id: QuickId) => void | Promise<void>
  pageBusy?: boolean
  title?: string
  testId?: string
}) {
  const signedIn = useSignedIn()
  const navigate = useNavigate()
  const incidents = useStore((s) => s.incidents)
  const [own, setOwn] = useState<QuickId | null>(null)
  const [local, setLocal] = useState<DemoResult | null>(null)
  const { status, receivedAt } = useDemoStatus(own !== null || pageBusy)
  const seenRunning = useRef(false)
  const [now, setNow] = useState(Date.now())

  const running = !!status?.running
  if (own && running && status?.scenario === own) seenRunning.current = true
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setNow(Date.now()), 200)
    return () => clearInterval(t)
  }, [running])

  // A result counts only after this run was seen running, so an older result of the same scenario is not shown.
  const fromStatus: DemoResult | undefined =
    own && seenRunning.current && !running ? status?.results?.find((r) => r.scenario === own) : undefined
  const result: DemoResult | undefined = local ?? fromStatus

  const run = (id: QuickId) => {
    const sc = quickScenario(id)
    if (onRun) {
      void onRun(id)
      return
    }
    if (sc?.needsApproval) {
      // The Demo page has the approval card; send the operator there.
      const state: DemoAutostartState = { autostart: id }
      navigate('/demo', { state })
      return
    }
    setOwn(id)
    setLocal(null)
    seenRunning.current = false
    api
      .demoRun(id)
      .then((res) => {
        const r = res?.stages
        if (r && typeof r === 'object' && 'scenario' in r) setLocal(r as DemoResult)
      })
      .catch((e: unknown) => {
        // The edge proxy may cut this long call; the run itself continues and is followed by polling.
        if (e instanceof ApiError && (e.status === 0 || e.status === 502 || e.status === 504)) return
        setOwn(null)
        toast.error(e instanceof Error ? e.message : 'Could not start the scenario.')
      })
  }

  const showProgress = !onRun && own !== null
  const elapsed = running ? (status?.elapsed ?? 0) + Math.max(0, now - receivedAt) / 1000 : (result?.ttr ?? 0)

  return (
    <Card title={title} data-testid={testId ? `${testId}-card` : undefined}>
      <p className="muted quick-intro">
        One click breaks something in the live demo application. Sentinel finds the cause and fixes it, and you watch every step.
      </p>
      <QuickScenarioRow
        signedIn={signedIn}
        demoRunning={running || pageBusy}
        openCount={openIncidents(incidents).length}
        demoAvailable={status?.available}
        activeId={running ? (status?.scenario ?? own) : own}
        onRun={run}
        testId={testId}
      />
      {showProgress && (
        <div className="quick-progress" data-testid="quick-progress">
          <div className="row between wrap">
            <strong>{status?.title ?? scenarioTitle(own!)}</strong>
            <span className="muted">{running ? 'In progress' : result ? 'Finished' : 'Starting...'}</span>
          </div>
          <PipelineStages
            stages={result?.stages ?? status?.stages}
            marks={result?.marks ?? status?.marks}
            running={running && !status?.awaiting_approval}
            elapsed={elapsed}
          />
          {result && (
            <p className="plain-result" data-testid="quick-result">
              {plainResult(result)}{' '}
              {result.incident_id != null && <Link to={`/incidents/${result.incident_id}`}>See the problem story</Link>}
            </p>
          )}
          {result && (
            <Button size="sm" variant="secondary" onClick={() => setOwn(null)}>
              Done
            </Button>
          )}
        </div>
      )}
    </Card>
  )
}
