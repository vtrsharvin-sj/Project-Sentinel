import { analyze, type RootCauseResult } from './analyzer'
import { Correlator, type Incident } from './correlator'
import { DetectorCore, type Alert, type AlertEvent } from './detector'
import { graph } from './graph'
import { blastRadius } from './impact'
import { Rng, childSeed } from './rng'
import { planNext, type Plan, type TriedAction } from './planner'
import type {
  ActionRecord,
  AiRecord,
  AlertRecord,
  Approval,
  Decision,
  DecisionStage,
  DecisionStatus,
  Outcome,
  RunConfig,
  RunRecord,
  RunSeries,
  RunTimes,
  TimelineEvent,
  TimelineKind,
} from './record'
import { Safeguards } from './safeguards'
import { APPLICABLE, Simulator, impactIntervals } from './simulator'
import { METRICS, SERVICES, WARMUP_SECONDS, type ActionType, type MetricName, type Scenario, type ServiceName } from './types'
import { verify } from './verifier'

/**
 * The Sentinel loop against the simulator: detect -> diagnose -> act -> verify, with every action
 * passing the safeguards. One call to `tick()` is one simulated second.
 */
export interface AgentConfig extends RunConfig {
  /** Seconds between the first alert and the diagnosis (lets related alerts arrive). */
  diagnoseDelay: number
  decideDelay: number
  approvalTimeoutSeconds: number
  /** Seconds the run keeps going after a verified recovery, so charts show the recovery. */
  tailSeconds: number
  /** Seconds the run stays open after escalation, so a person (or the AI action button) can still step in. */
  escalationGraceSeconds: number
  /** Give up waiting for a first alert after this many seconds past onset. */
  undetectedAfterSeconds: number
  maxSecondsAfterOnset: number
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  dryRun: false,
  approval: 'manual',
  stabilizationSeconds: 30,
  retryLimit: 3,
  diagnoseDelay: 3,
  decideDelay: 1,
  approvalTimeoutSeconds: 600,
  tailSeconds: 15,
  escalationGraceSeconds: 20,
  undetectedAfterSeconds: 180,
  maxSecondsAfterOnset: 900,
}

/** Alerts raised this soon after an incident opened join it even without a graph relation (Lab extension). */
export const TEMPORAL_WINDOW_SECONDS = 15

type Phase = 'watching' | 'diagnosing' | 'deciding' | 'awaiting_approval' | 'deferred' | 'acting' | 'verifying' | 'recovered' | 'escalated' | 'dry_run'
type Origin = 'rules' | 'ai' | 'user'

interface Work {
  incident: Incident
  phase: Phase
  since: number
  diagnosis: RootCauseResult | null
  plan: (Plan & { origin: Origin }) | null
  tried: TriedAction[]
  attempts: number
  approved: boolean
  approvalId: number | null
  deferUntil: number
  completesAt: number
  verifyAt: number
  manualOnly: boolean
  diagnoseAfter: number
}

export interface ActionRequestResult {
  ok: boolean
  message: string
}

/** Short, plain-English hint for the "What to do next" banner. */
export type UiPhase = Phase | 'finished'

export class SentinelAgent {
  readonly scenario: Scenario
  readonly seed: number
  readonly config: AgentConfig
  readonly sim: Simulator
  readonly detector = new DetectorCore()
  readonly correlator = new Correlator()
  readonly guard: Safeguards
  readonly timeline: TimelineEvent[] = []
  readonly decisions: Decision[] = []
  readonly approvals: Approval[] = []
  readonly actions: ActionRecord[] = []
  readonly alertRecords = new Map<number, Alert>()
  times: RunTimes
  outcome: Outcome = 'running'
  finished = false
  work: Work | null = null
  ai?: AiRecord

  private agentRng: Rng
  private nextApproval = 1
  private graceUntil = 0
  private onsetLogged = false

  constructor(scenario: Scenario, opts: { seed: number; config?: Partial<AgentConfig> }) {
    this.scenario = scenario
    this.seed = opts.seed
    this.config = { ...DEFAULT_AGENT_CONFIG, ...opts.config }
    this.agentRng = new Rng(childSeed(opts.seed, 'agent'))
    this.sim = new Simulator({ seed: opts.seed, fault: scenario.fault, load: scenario.load })
    this.guard = new Safeguards({ dryRun: this.config.dryRun })
    this.times = { onsetT: this.sim.onsetT, detectedT: null, diagnosedT: null, actedT: null, recoveredT: null, escalatedT: null, endedT: null }
    for (let i = 0; i < WARMUP_SECONDS; i++) this.tick()
  }

  // ------------------------------------------------------------------ public state
  /** The last simulated second that has been produced. */
  get t(): number {
    return Math.max(0, this.sim.t - 1)
  }

  get phase(): UiPhase {
    if (this.finished) return 'finished'
    return this.work?.phase ?? 'watching'
  }

  get pendingApproval(): Approval | null {
    return this.approvals.find((a) => a.status === 'pending') ?? null
  }

  get diagnosis(): RootCauseResult | null {
    return this.work?.diagnosis ?? null
  }

  get attempts(): number {
    return this.work?.attempts ?? 0
  }

  setDryRun(on: boolean): void {
    this.config.dryRun = on
    this.guard.setDryRun(on)
  }

  setApprovalMode(mode: RunConfig['approval']): void {
    this.config.approval = mode
  }

  // ------------------------------------------------------------------ recording helpers
  private note(t: number, kind: TimelineKind, text: string, service?: ServiceName): void {
    this.timeline.push({ t, kind, text, service })
  }

  private decide(t: number, stage: DecisionStage, title: string, detail: string, source: Decision['source'], status: DecisionStatus = 'info'): void {
    this.decisions.push({ t, stage, title, detail, source, status })
    this.sim.log('sentinel', status === 'fail' ? 'error' : status === 'warn' ? 'warn' : 'info', `${title}${detail ? `: ${detail}` : ''}`, t)
  }

  // ------------------------------------------------------------------ the loop
  /** Advance one simulated second. */
  tick(): void {
    if (this.finished) return
    const tick = this.sim.step()
    const t = tick.t
    if (!this.onsetLogged && t >= this.times.onsetT) {
      this.onsetLogged = true
      this.note(t, 'onset', `Fault injected: ${this.scenario.name} on ${this.scenario.fault.service}`, this.scenario.fault.service)
    }
    this.observe(t, tick.services)
    if (t >= WARMUP_SECONDS) this.advance(t)
    this.checkEnd(t)
  }

  private observe(t: number, services: Record<ServiceName, Record<MetricName, number>>): void {
    for (const s of SERVICES) {
      if (this.sim.isolated.has(s)) {
        // cut off on purpose: its own alerts are muted
        for (const m of METRICS) {
          const a = this.detector.forget(s, m)
          if (a) this.correlatorClear(a, t)
        }
        continue
      }
      for (const metric of APPLICABLE[s]) {
        const events = this.detector.process({ service: s, metric, value: services[s][metric], t })
        for (const ev of events) this.onAlertEvent(ev, t)
      }
    }
  }

  private onAlertEvent(ev: AlertEvent, t: number): void {
    const a = ev.alert
    this.alertRecords.set(a.id, a)
    if (ev.kind === 'raised') {
      this.note(t, 'alert', `Alert: ${a.metric} on ${a.service} is ${fmt(a.metric, a.observed)} (${a.method})`, a.service)
      this.attachWithTemporal(a, t)
      if (this.times.detectedT === null && t >= this.times.onsetT) {
        this.times.detectedT = t
        this.note(t, 'detected', `Sentinel noticed the problem (${a.metric} on ${a.service})`, a.service)
        this.decide(t, 'detect', 'Problem detected', `${a.metric} on ${a.service} is ${fmt(a.metric, a.observed)}, normal is about ${a.baseline === null ? 'n/a' : fmt(a.metric, a.baseline)} (${describeMethod(a.method)})`, 'rules', 'warn')
      }
    } else if (ev.kind === 'cleared') {
      this.correlatorClear(a, t)
    } else {
      const inc = this.correlator.incidents.find((i) => i.alerts.includes(a))
      if (inc && inc.state === 'open' && t % 5 === 0) this.correlator.refresh(inc)
    }
  }

  /** Graph correlation, plus a Lab extension: alerts raised within 15 s of an incident opening join it. */
  private attachWithTemporal(a: Alert, t: number): void {
    const open = this.correlator.open().sort((x, y) => x.createdT - y.createdT)
    const related = open.some((i) => i.alerts.some((x) => graph.related(a.service, x.service)))
    const recent = open.find((i) => a.firstT - i.createdT <= TEMPORAL_WINDOW_SECONDS)
    if (!related && recent) {
      recent.alerts.push(a)
      this.correlator.refresh(recent)
      return
    }
    this.correlator.attach(a, t)
  }

  private correlatorClear(a: Alert, t: number): void {
    const inc = this.correlator.incidents.find((i) => i.alerts.includes(a))
    if (inc) this.correlator.closeIfCleared(inc, t)
  }

  // ------------------------------------------------------------------ state machine
  private advance(t: number): void {
    if (!this.work) {
      const inc = this.correlator.open()[0]
      if (!inc) return
      this.work = {
        incident: inc,
        phase: 'diagnosing',
        since: t,
        diagnosis: null,
        plan: null,
        tried: [],
        attempts: 0,
        approved: false,
        approvalId: null,
        deferUntil: 0,
        completesAt: 0,
        verifyAt: 0,
        manualOnly: false,
        diagnoseAfter: this.config.diagnoseDelay + this.agentRng.int(0, 2),
      }
      return
    }
    const w = this.work
    switch (w.phase) {
      case 'diagnosing':
        if (t - w.since >= w.diagnoseAfter) this.diagnose(t, w)
        break
      case 'deciding':
        if (t - w.since >= this.config.decideDelay) this.planAndGuard(t, w)
        break
      case 'deferred':
        if (t >= w.deferUntil) this.planAndGuard(t, w)
        break
      case 'awaiting_approval':
        this.checkApproval(t, w)
        break
      case 'acting':
        if (t >= w.completesAt) {
          w.phase = 'verifying'
          this.decide(t, 'verify', 'Action finished', `Waiting ${this.config.stabilizationSeconds}s for the service to stabilise before checking`, 'system')
        }
        break
      case 'verifying':
        if (t >= w.verifyAt) this.verifyNow(t, w)
        break
      default:
        break
    }
    // an incident that cleared by itself needs no action
    if (w.incident.state === 'resolved' && (w.phase === 'diagnosing' || w.phase === 'deciding' || w.phase === 'deferred')) {
      w.phase = 'recovered'
      this.times.recoveredT = t
      this.outcome = 'recovered'
      this.note(t, 'recovered', 'All alerts cleared without any action', undefined)
      this.decide(t, 'verify', 'Cleared by itself', 'Every alert went back to normal before Sentinel needed to act', 'system', 'ok')
    }
  }

  private diagnose(t: number, w: Work): void {
    const live = w.incident.alerts.filter((a) => a.state !== 'cleared')
    const alerts = live.length ? live : w.incident.alerts
    const d = analyze({ alerts, events: this.sim.events })
    w.diagnosis = d
    w.phase = 'deciding'
    w.since = t
    this.times.diagnosedT = t
    this.note(t, 'diagnosed', `Diagnosis: ${d.rootCause} (${Math.round(d.confidence * 100)}% sure)`, d.service === 'unknown' ? undefined : d.service)
    this.decide(t, 'diagnose', `Diagnosis: ${d.category.replace(/_/g, ' ')} on ${d.service}`, `${d.rootCause}. Confidence ${Math.round(d.confidence * 100)}%.`, 'rules', 'info')
  }

  private planAndGuard(t: number, w: Work): void {
    if (!w.diagnosis) return this.diagnose(t, w)
    if (!w.plan) {
      if (w.attempts >= this.config.retryLimit) return this.escalate(t, w, `${w.attempts} attempts did not fix it`)
      const p = planNext(w.diagnosis, w.incident.rootCandidate, w.tried)
      if (!p) return this.escalate(t, w, 'no allowed action is left to try')
      w.plan = { ...p, origin: 'rules' }
      w.approved = false
      this.note(t, 'planned', `Plan: ${p.action} ${p.target}`, p.target)
      this.decide(t, 'plan', `Plan: ${p.action} ${p.target}`, p.reason, 'rules')
    }
    const plan = w.plan
    const g = this.guard.check(plan.action, plan.target, w.approved, t)
    switch (g.kind) {
      case 'refuse':
        this.decide(t, 'guard', `Refused: ${plan.action} ${plan.target}`, g.reason, 'system', 'fail')
        this.logAction(t, plan, 'refused', g.reason)
        return this.giveUpPlan(t, w, plan)
      case 'defer': {
        w.phase = 'deferred'
        w.deferUntil = t + Math.ceil(g.retryAfter ?? 1)
        this.decide(t, 'guard', `Waiting: ${plan.action} ${plan.target}`, `${g.reason}. Next try in ${Math.ceil(g.retryAfter ?? 1)}s.`, 'system', 'warn')
        return
      }
      case 'dry_run':
        this.decide(t, 'guard', `Dry-run: would ${plan.action} ${plan.target}`, 'Dry-run is on, so nothing was changed. A person would apply this plan.', 'system', 'warn')
        this.logAction(t, plan, 'dry_run', 'dry-run')
        w.phase = 'dry_run'
        w.incident.state = 'escalated'
        this.times.escalatedT = t
        this.outcome = 'dry_run'
        this.note(t, 'escalated', `Dry-run: stopped before ${plan.action} ${plan.target}`, plan.target)
        this.graceUntil = t + this.config.tailSeconds
        return
      case 'needs_approval':
        return this.requestApproval(t, w, plan)
      case 'allow':
        return this.execute(t, w, plan)
    }
  }

  private requestApproval(t: number, w: Work, plan: NonNullable<Work['plan']>): void {
    const blast = blastRadius(plan.action, plan.target)
    const ap: Approval = {
      id: this.nextApproval++,
      action: plan.action,
      target: plan.target,
      reason: plan.reason,
      origin: plan.origin,
      requestedT: t,
      expiresT: t + this.config.approvalTimeoutSeconds,
      decidedT: null,
      status: 'pending',
      blast,
    }
    this.approvals.push(ap)
    w.approvalId = ap.id
    this.note(t, 'approval', `Approval needed: ${plan.action} ${plan.target}`, plan.target)
    this.decide(t, 'approve', `Approval needed: ${plan.action} ${plan.target}`, `Sensitive action. Blast radius: ${blast.summary}`, 'system', 'warn')
    if (this.config.approval === 'auto-approve') {
      this.approve(ap.id, 'auto')
    } else if (this.config.approval === 'auto-reject') {
      this.reject(ap.id, 'auto')
    } else {
      w.phase = 'awaiting_approval'
    }
  }

  private checkApproval(t: number, w: Work): void {
    const ap = this.approvals.find((a) => a.id === w.approvalId)
    if (!ap || ap.status !== 'pending') return
    if (t >= ap.expiresT) {
      ap.status = 'expired'
      ap.decidedT = t
      this.decide(t, 'approve', 'Approval timed out', `Nobody answered within ${this.config.approvalTimeoutSeconds}s`, 'system', 'fail')
      this.escalate(t, w, 'the approval request timed out')
    }
  }

  /** Approve the pending request (called from the approval card). */
  approve(id: number, by: 'user' | 'auto' = 'user'): ActionRequestResult {
    const w = this.work
    const ap = this.approvals.find((a) => a.id === id)
    if (!w || !ap || ap.status !== 'pending') return { ok: false, message: 'That request is no longer waiting for approval.' }
    ap.status = 'approved'
    ap.decidedT = this.t
    w.approved = true
    w.phase = 'deciding'
    w.since = this.t - this.config.decideDelay
    this.decide(this.t, 'approve', `Approved: ${ap.action} ${ap.target}`, by === 'auto' ? 'Auto-approve is on' : 'You approved this action', by === 'auto' ? 'system' : 'user', 'ok')
    return { ok: true, message: 'Approved.' }
  }

  reject(id: number, by: 'user' | 'auto' = 'user'): ActionRequestResult {
    const w = this.work
    const ap = this.approvals.find((a) => a.id === id)
    if (!w || !ap || ap.status !== 'pending' || !w.plan) return { ok: false, message: 'That request is no longer waiting for approval.' }
    ap.status = 'rejected'
    ap.decidedT = this.t
    this.decide(this.t, 'approve', `Rejected: ${ap.action} ${ap.target}`, by === 'auto' ? 'Auto-reject is on' : 'You rejected this action', by === 'auto' ? 'system' : 'user', 'warn')
    this.logAction(this.t, w.plan, 'rejected', 'approval rejected')
    this.giveUpPlan(this.t, w, w.plan)
    return { ok: true, message: 'Rejected.' }
  }

  private giveUpPlan(t: number, w: Work, plan: NonNullable<Work['plan']>): void {
    w.tried.push({ action: plan.action, target: plan.target })
    w.attempts += 1
    w.plan = null
    w.approved = false
    if (w.manualOnly) return this.escalate(t, w, `the requested action "${plan.action}" was not applied`)
    w.phase = 'deciding'
    w.since = t
  }

  private execute(t: number, w: Work, plan: NonNullable<Work['plan']>): void {
    const res = this.sim.applyAction(plan.action, plan.target)
    if (!res.ok) {
      this.decide(t, 'act', `Could not ${plan.action} ${plan.target}`, res.note, 'system', 'fail')
      this.logAction(t, plan, 'failed', res.note)
      return this.giveUpPlan(t, w, plan)
    }
    this.guard.recordApplied(plan.action, plan.target, t)
    this.logAction(t, plan, 'applied', res.note)
    if (this.times.actedT === null) this.times.actedT = t
    this.note(t, 'acted', `Action: ${plan.action} ${plan.target}`, plan.target)
    this.decide(t, 'act', `Executed: ${plan.action} ${plan.target}`, `${res.note}. Triggered by ${plan.origin === 'rules' ? 'the rule-based planner' : plan.origin === 'ai' ? 'the AI suggestion' : 'you'}.`, plan.origin === 'rules' ? 'rules' : plan.origin, 'ok')
    w.phase = 'acting'
    w.completesAt = res.completesAt
    w.verifyAt = res.completesAt + this.config.stabilizationSeconds
  }

  private verifyNow(t: number, w: Work): void {
    const plan = w.plan
    const latest = this.sim.lastTick
    if (!plan || !latest) return
    const r = verify({
      target: plan.target,
      alerts: w.incident.alerts,
      detector: this.detector,
      latest,
      probe: (s) => this.sim.probe(s),
      isolated: this.sim.isolated,
    })
    if (r.resolved) {
      w.incident.state = 'resolved'
      w.incident.resolvedT = t
      w.phase = 'recovered'
      this.outcome = 'recovered'
      this.times.recoveredT = t
      this.graceUntil = 0
      this.note(t, 'recovered', r.contained ? 'Recovered (contained): the faulty service is cut off and everything else is healthy' : 'Verified: the service is healthy again', plan.target)
      this.decide(t, 'verify', 'Verified: recovered', r.detail, 'system', 'ok')
    } else {
      this.note(t, 'verified', `Check failed: ${r.detail}`, plan.target)
      this.decide(t, 'verify', 'Verification failed', r.detail, 'system', 'fail')
      this.giveUpPlan(t, w, plan)
    }
  }

  private escalate(t: number, w: Work, reason: string): void {
    w.phase = 'escalated'
    w.incident.state = 'escalated'
    w.plan = null
    this.times.escalatedT = this.times.escalatedT ?? t
    this.outcome = 'escalated'
    this.graceUntil = t + this.config.escalationGraceSeconds
    this.note(t, 'escalated', `Escalated to a person: ${reason}`)
    this.decide(t, 'escalate', 'Escalated to a human', `Sentinel stops here: ${reason}. Every action it was allowed to take has been tried or refused.`, 'system', 'fail')
  }

  private logAction(t: number, plan: NonNullable<Work['plan']>, result: ActionRecord['result'], note: string): void {
    this.actions.push({ t, action: plan.action, target: plan.target, origin: plan.origin, result, note })
  }

  // ------------------------------------------------------------------ manual and AI actions
  /**
   * Ask Sentinel to take an action on behalf of a person or the AI. It goes through the same
   * safeguards as the planner's own actions (allowlist, approval, rate limit, cool-down, dry-run).
   */
  requestAction(action: ActionType, target: ServiceName, origin: Exclude<Origin, 'rules'>): ActionRequestResult {
    const t = this.t
    if (this.finished) return { ok: false, message: 'This run has finished. Reset to start a new one.' }
    const w = this.work
    if (!w) return { ok: false, message: 'Sentinel has not detected a problem yet, so there is nothing to act on. Start the run and wait for the alert.' }
    if (w.phase === 'recovered') return { ok: false, message: 'The problem is already fixed.' }
    if (w.phase === 'awaiting_approval') return { ok: false, message: 'Answer the pending approval first (Approve or Reject).' }
    if (w.phase === 'acting' || w.phase === 'verifying') return { ok: false, message: 'An action is already running. Wait for its verification.' }
    if (w.phase === 'dry_run') return { ok: false, message: 'Dry-run is on, so Sentinel will not act. Turn it off and reset.' }
    if (!w.diagnosis) w.diagnosis = analyze({ alerts: w.incident.alerts, events: this.sim.events })
    if (w.phase === 'escalated') {
      w.incident.state = 'open'
      this.graceUntil = 0
      w.manualOnly = true
    }
    w.plan = { action, target, origin, reason: origin === 'ai' ? "Suggested by the AI analysis" : 'Requested by you' }
    w.approved = false
    w.phase = 'deciding'
    w.since = t - this.config.decideDelay
    this.note(t, 'planned', `Plan (${origin === 'ai' ? 'AI' : 'you'}): ${action} ${target}`, target)
    this.decide(t, 'plan', `Plan: ${action} ${target}`, w.plan.reason + '. It still passes every safeguard.', origin, 'info')
    return { ok: true, message: `Queued: ${action} ${target}. Safeguards decide next.` }
  }

  /** Mark that an AI analysis (or its offline stand-in) belongs to this run. */
  attachAi(ai: AiRecord): void {
    this.ai = ai
    this.decide(this.t, 'ai', `AI analysis: ${ai.analysis.category.replace(/_/g, ' ')} on ${ai.analysis.service}`, `${ai.analysis.root_cause} (${Math.round(ai.analysis.confidence * 100)}% sure, suggests ${ai.analysis.recommended_action})`, 'ai', 'info')
  }

  // ------------------------------------------------------------------ end of run
  private checkEnd(t: number): void {
    if (this.finished || t < WARMUP_SECONDS) return
    const w = this.work
    const onset = this.times.onsetT
    if (!w) {
      if (t - onset >= this.config.undetectedAfterSeconds) {
        this.note(t, 'note', 'No alert was raised: the problem is too mild for the detector to notice')
        this.finish(t, 'undetected')
      }
      return
    }
    if (w.phase === 'recovered' && this.times.recoveredT !== null && t >= this.times.recoveredT + this.config.tailSeconds) this.finish(t, 'recovered')
    else if (w.phase === 'dry_run' && t >= this.graceUntil) this.finish(t, 'dry_run')
    else if (w.phase === 'escalated' && t >= this.graceUntil) this.finish(t, 'escalated')
    else if (t - onset >= this.config.maxSecondsAfterOnset) this.finish(t, this.outcome === 'running' ? 'escalated' : this.outcome)
  }

  private finish(t: number, outcome: Outcome): void {
    this.finished = true
    this.outcome = outcome
    this.times.endedT = t
  }

  /** End the run now (user pressed "Finish"). */
  stop(): void {
    if (this.finished) return
    this.finish(this.t, this.outcome === 'running' ? 'stopped' : this.outcome)
  }

  // ------------------------------------------------------------------ export
  toRecord(id: string, createdAt: string): RunRecord {
    const data = {} as RunSeries['data']
    for (const s of SERVICES) {
      data[s] = {} as Record<MetricName, number[]>
      for (const m of METRICS) data[s][m] = this.sim.ticks.map((tk) => tk.services[s][m])
    }
    const downtime = impactIntervals(this.sim.impact)
    const downtimeSeconds = this.sim.impact.filter(Boolean).length
    const { onsetT, detectedT, recoveredT } = this.times
    const alerts: AlertRecord[] = [...this.alertRecords.values()].slice(0, 120).map((a) => ({
      id: a.id,
      service: a.service,
      metric: a.metric,
      observed: round(a.observed, 3),
      baseline: a.baseline === null ? null : round(a.baseline, 3),
      method: a.method,
      firstT: a.firstT,
      lastT: a.lastT,
      cleared: a.state === 'cleared',
    }))
    const sc = this.scenario
    return {
      version: 1,
      id,
      createdAt,
      scenario: { id: sc.id, name: sc.name, narrative: sc.narrative, source: sc.source, expectedRootCause: sc.expectedRootCause, plausibleFixes: sc.plausibleFixes, fault: sc.fault, load: sc.load },
      seed: this.seed,
      config: { dryRun: this.config.dryRun, approval: this.config.approval, stabilizationSeconds: this.config.stabilizationSeconds, retryLimit: this.config.retryLimit },
      outcome: this.outcome,
      times: { ...this.times, endedT: this.times.endedT ?? this.t },
      mttd: detectedT === null ? null : detectedT - onsetT,
      ttr: recoveredT === null || this.outcome !== 'recovered' ? null : recoveredT - onsetT,
      downtimeSeconds,
      attempts: this.work?.attempts ?? 0,
      faultStillPresent: this.sim.faultActive(),
      timeline: this.timeline.map((e) => ({ ...e })),
      decisions: this.decisions.map((d) => ({ ...d })),
      approvals: this.approvals.map((a) => ({ ...a, blast: { ...a.blast, affected: [...a.blast.affected] } })),
      actions: this.actions.map((a) => ({ ...a })),
      alerts,
      logs: this.sim.logs.map((l) => ({ ...l })),
      series: { length: this.sim.ticks.length, data },
      downtime,
      ai: this.ai ? { ...this.ai, analysis: { ...this.ai.analysis } } : undefined,
    }
  }
}

const round = (x: number, d: number): number => {
  const p = 10 ** d
  return Math.round(x * p) / p
}

export function fmt(metric: MetricName, v: number): string {
  switch (metric) {
    case 'error_rate':
      return `${(v * 100).toFixed(1)}%`
    case 'cpu_percent':
    case 'memory_percent':
    case 'disk_percent':
    case 'pool_used_percent':
      return `${v.toFixed(0)}%`
    case 'p95_latency_ms':
      return `${v.toFixed(0)} ms`
    case 'request_rate':
      return `${v.toFixed(0)} req/s`
    case 'cache_hit_ratio':
      return `${(v * 100).toFixed(0)}%`
    case 'container_up':
      return v === 0 ? 'down' : 'up'
    case 'health_ok':
      return v === 0 ? 'failing' : 'passing'
  }
}

function describeMethod(m: Alert['method']): string {
  return m === 'rule' ? 'hard rule' : m === 'zscore' ? 'unusual compared with its history' : 'moving-average jump'
}
