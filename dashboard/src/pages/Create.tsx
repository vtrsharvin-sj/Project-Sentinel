import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ApiError, api } from '../api'
import { ComparisonCard, PlanCard, ScenarioCard } from '../components/CreateParts'
import PipelineStages from '../components/PipelineStages'
import { Badge, Button, Card, ConfirmDialog, Icons, PageHeader, toast } from '../components/ui'
import { findNewIncident, followStages, isTerminal, maxIncidentId } from '../createFlow'
import type { FollowView } from '../createFlow'
import { usePolling } from '../dashboardData'
import { incidentApi } from '../incidentApi'
import type { IncidentDetailData } from '../incidentApi'
import { proofApi } from '../incidentProof'
import type { ProofTimings } from '../incidentProof'
import { plainState } from '../incidentStory'
import { basicResult, authorScenario, cleanDescription } from '../sandboxApi'
import type { AuthorResult } from '../sandboxApi'
import { disabledReason, openIncidents } from '../quickScenarios'
import {
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  FAULT_LABEL,
  SAMPLE_PROBLEMS,
  auditNote,
  describePlan,
  mapScenarioToFault,
} from '../scenarioMap'
import type { AuthoredScenario } from '../scenarioMap'
import { useStore } from '../store'
import { useSignedIn } from '../useSignedIn'

type Designed = { source: 'ai' | 'basic'; scenario: AuthoredScenario; guessed: boolean }
type Notice =
  | { kind: 'rate_limited'; retryAfter: number | null }
  | { kind: 'declined'; message: string }
  | null

const FOLLOW_MS = 1500
/** Stop waiting for an incident after this long and say so. */
const WAIT_NOTICE_S = 150
const WAIT_GIVE_UP_S = 600

export default function Create() {
  const signedIn = useSignedIn()
  const incidents = useStore((s) => s.incidents)
  const textId = useId()
  const hintId = useId()

  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [designed, setDesigned] = useState<Designed | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [retryLeft, setRetryLeft] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [injecting, setInjecting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // live follow
  const [startTs, setStartTs] = useState<number | null>(null)
  const [baselineId, setBaselineId] = useState(0)
  const [incidentId, setIncidentId] = useState<number | null>(null)
  const [detail, setDetail] = useState<IncidentDetailData | null>(null)
  const [timings, setTimings] = useState<ProofTimings | null>(null)
  const [gaveUp, setGaveUp] = useState(false)
  const [now, setNow] = useState(Date.now())
  const injectedLocal = useRef(0)
  const finalised = useRef(false)

  const demo = usePolling<{ running?: boolean; available?: boolean }>(() => api.demoStatus(), 4000)
  const following = startTs !== null
  const mapping = designed ? mapScenarioToFault(designed.scenario.fault_type, designed.scenario.service) : null
  const reason = disabledReason({
    signedIn,
    demoRunning: !!demo.data?.running,
    openCount: openIncidents(incidents).length,
    demoAvailable: demo.data?.available,
  })

  // Rate-limit countdown.
  useEffect(() => {
    if (retryLeft <= 0) return
    const t = setTimeout(() => setRetryLeft((n) => Math.max(0, n - 1)), 1000)
    return () => clearTimeout(t)
  }, [retryLeft])

  const design = async () => {
    const cleaned = cleanDescription(text)
    if (cleaned.length < DESCRIPTION_MIN || busy) return
    setBusy(true)
    setNotice(null)
    setError(null)
    setDesigned(null)
    try {
      const res: AuthorResult = await authorScenario(cleaned)
      applyResult(res)
    } finally {
      setBusy(false)
    }
  }

  const applyResult = (res: AuthorResult) => {
    if (res.kind === 'ai') setDesigned({ source: 'ai', scenario: res.scenario, guessed: false })
    else if (res.kind === 'basic') setDesigned({ source: 'basic', scenario: res.scenario, guessed: res.guessed })
    else if (res.kind === 'rate_limited') {
      setNotice(res)
      setRetryLeft(res.retryAfter ?? 60)
    } else setNotice(res)
  }

  const useBasic = () => {
    setNotice(null)
    applyResult(basicResult(cleanDescription(text), 'unavailable'))
  }

  const inject = async () => {
    if (!designed || !mapping) return
    setInjecting(true)
    setError(null)
    try {
      // Remember which incidents already exist, and how far the server clock is from ours.
      let base = maxIncidentId(incidents)
      try {
        base = Math.max(base, maxIncidentId(await api.incidents()))
      } catch {
        /* fall back to the incidents already in the store */
      }
      let skew = 0
      try {
        const h = (await api.health()) as { ts?: number }
        if (typeof h.ts === 'number') skew = h.ts - Date.now() / 1000
      } catch {
        /* the stage times are approximate anyway */
      }
      const nowLocal = Date.now()
      await api.injectFault({
        scenario: mapping.fault,
        target: mapping.target,
        source: 'ai',
        note: auditNote(designed.scenario, mapping, designed.source === 'basic'),
      })
      injectedLocal.current = nowLocal
      finalised.current = false
      setBaselineId(base)
      setIncidentId(null)
      setDetail(null)
      setTimings(null)
      setGaveUp(false)
      setStartTs(nowLocal / 1000 + skew)
      setConfirming(false)
      toast.success('The fault is in. Watch Sentinel respond below.')
    } catch (e) {
      setConfirming(false)
      setError(injectError(e))
    } finally {
      setInjecting(false)
    }
  }

  // Follow the resulting incident: find it, then keep its detail fresh until it ends.
  useEffect(() => {
    if (startTs === null) return
    let alive = true
    let busyTick = false
    const tick = async () => {
      if (busyTick || finalised.current) return
      busyTick = true
      try {
        let id = incidentId
        if (id === null) {
          const found = findNewIncident(await api.incidents(), baselineId)
          if (found) {
            id = Number(found.id)
            if (alive) setIncidentId(id)
          }
        }
        if (id !== null) {
          const d = await incidentApi.detail(id)
          if (!alive) return
          setDetail(d)
          if (isTerminal(d.incident.state)) {
            finalised.current = true
            try {
              const proof = await proofApi.get(id)
              if (alive) setTimings(proof.timings)
            } catch {
              /* the comparison falls back to the incident's own recovery time */
            }
          }
        }
      } catch {
        /* the next tick retries */
      } finally {
        busyTick = false
      }
    }
    void tick()
    const t = setInterval(() => void tick(), FOLLOW_MS)
    const clock = setInterval(() => {
      setNow(Date.now())
      if (!finalised.current && (Date.now() - injectedLocal.current) / 1000 > WAIT_GIVE_UP_S) {
        finalised.current = true
        if (alive) setGaveUp(true)
      }
    }, 500)
    return () => {
      alive = false
      clearInterval(t)
      clearInterval(clock)
    }
  }, [startTs, incidentId, baselineId])

  const reset = async () => {
    try {
      await api.resetFaults()
      toast.success('The demo environment is back to normal.')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Reset failed.')
    }
  }

  const startOver = () => {
    setStartTs(null)
    setIncidentId(null)
    setDetail(null)
    setTimings(null)
    setGaveUp(false)
    setDesigned(null)
    setNotice(null)
    setError(null)
    finalised.current = false
  }

  const view: FollowView | null = detail && startTs !== null ? followStages(detail, startTs) : null
  const ended = !!view && !view.running
  const lastMark = view ? Math.max(0, ...Object.values(view.marks).filter((n): n is number => typeof n === 'number')) : 0
  const elapsed = startTs === null ? 0 : ended ? lastMark : Math.max(0, (now - injectedLocal.current) / 1000)
  const waited = following && !detail ? elapsed : 0
  const tooShort = cleanDescription(text).length < DESCRIPTION_MIN
  const state = view ? plainState(view.state) : null

  return (
    <section className="create" data-testid="create-page">
      <PageHeader
        icon={Icons.Sparkles}
        title="Create your own problem"
        description="Describe a failure in plain words. An AI designs a test from it, you check exactly what it will do, and then it runs on the live demo application."
      />

      {!following && (
        <Card title="What goes wrong?">
          <label htmlFor={textId} className="create-label">
            Describe the problem in one or two sentences
          </label>
          <textarea
            id={textId}
            className="create-text"
            rows={4}
            maxLength={DESCRIPTION_MAX}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="For example: my checkout service leaks memory after the 3 pm release"
            aria-describedby={hintId}
            data-testid="create-text"
          />
          <div className="create-meta">
            <span id={hintId} className="muted">
              Your text is sent to an AI service to design the test. Do not paste passwords or keys. Only a short summary (under 200 characters) is kept in the audit log, and only if you run it.
            </span>
            <span className="create-count" data-testid="char-count" aria-live="polite">
              {text.length}/{DESCRIPTION_MAX}
            </span>
          </div>
          <div className="create-samples" role="group" aria-label="Sample problems">
            <span className="muted">Try one:</span>
            {SAMPLE_PROBLEMS.map((s) => (
              <button key={s} type="button" className="chip create-sample" onClick={() => setText(s)} data-testid="sample">
                {s}
              </button>
            ))}
          </div>
          <div className="row gap wrap">
            <Button
              icon={<Icons.Sparkles size={16} aria-hidden />}
              loading={busy}
              disabled={tooShort || retryLeft > 0}
              onClick={() => void design()}
              data-testid="design-btn"
            >
              Let AI design it
            </Button>
            {tooShort && !busy && <span className="muted">Type at least a few words first.</span>}
          </div>

          {notice?.kind === 'rate_limited' && (
            <div className="create-callout warn" role="status" data-testid="rate-limited">
              <Icons.AlertTriangle size={18} aria-hidden />
              <div>
                <strong>The AI is busy right now.</strong>
                <p>
                  Too many requests came in at once. {retryLeft > 0 ? `Try again in about ${retryLeft} second${retryLeft === 1 ? '' : 's'}.` : 'You can try again now.'}
                </p>
                <Button size="sm" variant="secondary" onClick={useBasic} data-testid="use-basic">
                  Use basic matching instead
                </Button>
              </div>
            </div>
          )}
          {notice?.kind === 'declined' && (
            <div className="create-callout warn" role="status" data-testid="declined">
              <Icons.AlertCircle size={18} aria-hidden />
              <div>
                <strong>That description was not accepted.</strong>
                <p>{notice.message}</p>
              </div>
            </div>
          )}
        </Card>
      )}

      {designed && mapping && !following && (
        <>
          <ScenarioCard scenario={designed.scenario} source={designed.source} guessed={designed.guessed} />
          <PlanCard mapping={mapping} />
          <Card title="Run it on the live demo app">
            {error && (
              <p className="error-text" role="alert" data-testid="inject-error">
                {error}
              </p>
            )}
            <div className="row gap wrap">
              <Button
                icon={<Icons.Play size={16} aria-hidden />}
                disabled={reason !== null}
                onClick={() => setConfirming(true)}
                data-testid="inject-btn"
              >
                Inject into the live demo app
              </Button>
              <Button variant="ghost" onClick={startOver}>
                Start over
              </Button>
            </div>
            {reason && (
              <p className="quick-why" role="status" data-testid="inject-why">
                <Icons.Info size={16} aria-hidden /> {reason}
              </p>
            )}
          </Card>
        </>
      )}

      {confirming && designed && mapping && (
        <ConfirmDialog
          title="Inject this into the live demo app?"
          confirmLabel="Yes, inject it"
          cancelLabel="Not now"
          busy={injecting}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void inject()}
          message={
            <>
              <p>
                This will really do the following to the <strong>{mapping.target}</strong> container of the live demo application:
              </p>
              <p data-testid="confirm-plan">{describePlan(mapping).headline}</p>
              {mapping.note && <p>{mapping.note}</p>}
              <p>
                Sentinel then tries to fix it by itself. Nothing outside the managed demo containers is touched, and the action is recorded under your name as an AI-designed test.
              </p>
              {describePlan(mapping).needsApproval && <p>Sentinel will ask for your OK before it rolls the update back.</p>}
            </>
          }
        />
      )}

      {following && designed && mapping && (
        <>
          <Card
            title="Live: Sentinel at work"
            data-testid="live-card"
            actions={
              state ? (
                <Badge tone={state.tone === 'healthy' ? 'healthy' : state.tone === 'critical' ? 'critical' : state.tone === 'warning' ? 'warning' : 'info'}>
                  {state.label}
                </Badge>
              ) : (
                <Badge tone="info">Waiting for Sentinel</Badge>
              )
            }
          >
            <p>
              <strong>{designed.scenario.name}</strong>: {FAULT_LABEL[mapping.fault]} on {mapping.target}.
            </p>
            {!detail && !gaveUp && (
              <p className="muted" data-testid="waiting">
                {waited > WAIT_NOTICE_S
                  ? 'Sentinel has not opened an incident yet. It can take a while for a small change to cross its alert thresholds. You can keep waiting or reset the demo.'
                  : 'The fault is in. Waiting for Sentinel to notice it...'}
              </p>
            )}
            {gaveUp && (
              <p className="error-text" role="alert">
                Sentinel did not open an incident in 10 minutes. The fault may be too small to notice. Reset the demo and try again.
              </p>
            )}
            <PipelineStages
              stages={view?.stages}
              marks={view?.marks}
              running={!ended && !gaveUp && !view?.awaitingApproval}
              elapsed={elapsed}
            />
            {view?.awaitingApproval && incidentId !== null && (
              <div className="create-callout warn" role="alert" data-testid="needs-approval">
                <Icons.AlertTriangle size={18} aria-hidden />
                <div>
                  <strong>Sentinel is waiting for your OK.</strong>
                  <p>It wants to roll the bad update back and will not touch anything until you decide.</p>
                  <Link className="btn" to={`/incidents/${incidentId}`}>
                    Review and approve
                  </Link>
                </div>
              </div>
            )}
            {incidentId !== null && (
              <p className="create-links" data-testid="incident-links">
                <Link to={`/incidents/${incidentId}`}>Read the incident story</Link>
                {' · '}
                <Link to={`/incidents/${incidentId}/proof`}>Open the proof page</Link>
              </p>
            )}
            {view?.outcome === 'escalated' && (
              <p className="error-text" role="alert">
                Sentinel could not fix this one safely and handed it to a person. Open the incident story to see why.
              </p>
            )}
          </Card>

          {detail && ended && incidentId !== null && (
            <ComparisonCard scenario={designed.scenario} mapping={mapping} detail={detail} timings={timings} incidentId={incidentId} />
          )}

          {(ended || gaveUp) && (
            <div className="row gap wrap">
              <Button variant="secondary" onClick={() => void reset()}>
                Reset the demo environment
              </Button>
              <Button onClick={startOver}>Create another problem</Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function injectError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 403) return 'The server refused this: the target is not a managed demo container, or you are not allowed to inject faults.'
    if (e.status === 409) return 'A demo is already running. Wait for it to finish and try again.'
    if (e.status === 422) return 'The server did not accept this scenario. Try describing the problem differently.'
    if (e.status === 0) return 'Could not reach the server. Check your connection and try again.'
    return e.message
  }
  return e instanceof Error ? e.message : 'Could not inject the fault.'
}
