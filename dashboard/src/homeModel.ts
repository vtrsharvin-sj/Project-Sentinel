import type { Tone } from './components/ui/Badge'
import type { Approval, Health, Incident, Service } from './types'

/* ------------------------------------------------------------------ shared helpers */

const ACTIVE_STATES = new Set(['open', 'investigating', 'awaiting_approval', 'remediating', 'verifying'])

export function isActiveIncident(i: Incident): boolean {
  return ACTIVE_STATES.has(i.state)
}

export function pendingApprovals(approvals: Approval[]): Approval[] {
  return approvals.filter((a) => a.status === 'pending')
}

export function unacknowledgedEscalations(incidents: Incident[], acknowledged: Record<string, true> = {}): Incident[] {
  return incidents.filter((i) => i.state === 'escalated' && !i.acknowledged && !acknowledged[String(i.id)])
}

/** Service an incident is about, when the backend says so. */
export function incidentService(i: Incident): string | null {
  const v = (i as Record<string, unknown>).root_candidate ?? (i as Record<string, unknown>).service
  return typeof v === 'string' && v ? v : null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many
}

/** "38 s", "2 min 5 s", "1.5 h". */
export function humanDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return 'unknown'
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s} s`
  if (s < 3600) {
    const m = Math.floor(s / 60)
    const r = s % 60
    return r ? `${m} min ${r} s` : `${m} min`
  }
  return `${(s / 3600).toFixed(1)} h`
}

/** Backend degraded means /api/health answered but reports a failing part (e.g. the database). */
export function isBackendDegraded(health: Health | undefined): boolean {
  if (!health) return false
  if (health.status === 'degraded') return true
  const db = health.database as unknown
  const dbStatus = typeof db === 'string' ? db : (db as { status?: string } | undefined)?.status
  return dbStatus === 'error'
}

/* ------------------------------------------------------------------ state fed to the pure functions */

export interface HomeState {
  /** True once the first services or health response arrived. */
  loaded: boolean
  services: Service[]
  incidents: Incident[]
  approvals: Approval[]
  acknowledged?: Record<string, true>
  health?: Health
  /** Has the user ever run a demo (demo results exist, or a fault was injected)? */
  demoed: boolean
}

/* ------------------------------------------------------------------ status banner */

export interface StatusBanner {
  tone: Tone
  headline: string
  detail: string
}

function plainServiceIssue(s: Service): string {
  return `${s.name} ${s.status === 'down' ? 'is down' : 'is slow'}`
}

export function statusBanner(state: HomeState): StatusBanner {
  const { services, incidents, approvals, acknowledged } = state
  if (!state.loaded && services.length === 0) {
    return { tone: 'neutral', headline: 'Connecting to Sentinel…', detail: 'Waiting for the first readings from your services.' }
  }
  if (isBackendDegraded(state.health)) {
    return {
      tone: 'warning',
      headline: 'Sentinel is having trouble with part of its own system',
      detail: 'Readings may be late or missing until it recovers. Your services have not necessarily changed.',
    }
  }
  const decisions = pendingApprovals(approvals).length + unacknowledgedEscalations(incidents, acknowledged).length
  if (decisions > 0) {
    return {
      tone: 'critical',
      headline: decisions === 1 ? '1 thing needs your decision' : `${decisions} things need your decision`,
      detail: 'Sentinel will not take risky steps without your OK. Open the cards below to decide.',
    }
  }
  const unhealthy = services.filter((s) => s.status === 'down' || s.status === 'degraded')
  const active = incidents.filter(isActiveIncident)
  if (unhealthy.length > 0 || active.length > 0) {
    const what =
      unhealthy.length > 0
        ? unhealthy.map(plainServiceIssue).join(', ')
        : `${incidentService(active[0]) ?? 'a service'} has a problem`
    return {
      tone: 'warning',
      headline: `Sentinel is fixing a problem (${what})`,
      detail: 'It is investigating and acting automatically. You do not need to do anything right now.',
    }
  }
  if (services.length === 0) {
    return { tone: 'neutral', headline: 'No services found yet', detail: 'Sentinel is running but has not discovered any services to watch.' }
  }
  return {
    tone: 'healthy',
    headline: `Everything is running normally. Sentinel is watching ${services.length} ${plural(services.length, 'service', 'services')}.`,
    detail: 'No problems detected. Sentinel checks every few seconds and will act, or ask you, if something changes.',
  }
}

/* ------------------------------------------------------------------ next steps */

export interface NextStep {
  id: string
  title: string
  body: string
  to: string
  cta: string
  tone: Tone
}

export const MAX_NEXT_STEPS = 3

/** Pure: choose up to three prioritised next-step cards from the live state. */
export function nextSteps(state: HomeState): NextStep[] {
  const steps: NextStep[] = []
  const pend = pendingApprovals(state.approvals)
  const esc = unacknowledgedEscalations(state.incidents, state.acknowledged)

  if (!state.loaded && state.services.length === 0) {
    return [{ id: 'waiting', title: 'Waiting for data…', body: 'Sentinel is collecting its first readings. This usually takes a few seconds.', to: '/guide', cta: 'Read the guide', tone: 'neutral' }]
  }
  if (isBackendDegraded(state.health)) {
    steps.push({ id: 'degraded', title: 'Waiting for Sentinel to recover', body: 'Part of Sentinel is not responding, so some data may be missing. Check the Control page for details.', to: '/control', cta: 'Open Control', tone: 'warning' })
  }
  if (pend.length > 0) {
    const first = pend[0]
    const imp = (first.impact_preview ?? {}) as Record<string, unknown>
    const type = str(imp.type) ?? str((imp.action as Record<string, unknown> | undefined)?.type)
    const verb = type === 'rollback' ? 'the rollback' : type === 'isolate' ? 'isolating the service' : 'the proposed fix'
    steps.push({
      id: 'approval',
      title: pend.length > 1 ? `Review and approve ${pend.length} proposed fixes` : `Review and approve ${verb}`,
      body: 'Sentinel proposed a risky step and is waiting for your OK. You can see what would change before you decide.',
      to: '/approvals',
      cta: 'Open',
      tone: 'critical',
    })
  }
  // One card however many incidents escalated (the banner on top already counts them).
  if (esc.length === 1) {
    const inc = esc[0]
    const svc = incidentService(inc)
    steps.push({
      id: `escalated-${inc.id}`,
      title: `${svc ?? `Incident #${inc.id}`} is waiting for you`,
      body: 'It tried the safe options and handed this to you. The incident page explains what happened.',
      to: `/incidents/${inc.id}`,
      cta: 'Open',
      tone: 'critical',
    })
  } else if (esc.length > 1) {
    steps.push({
      id: 'escalated',
      title: `${esc.length} problems are waiting for you`,
      body: 'Sentinel tried the safe options and handed these to you. Each incident page explains what happened.',
      to: '/incidents?tab=needs',
      cta: 'Open list',
      tone: 'critical',
    })
  }
  const down = state.services.filter((s) => s.status === 'down')
  if (steps.length === 0 && down.length > 0 && state.incidents.filter(isActiveIncident).length === 0) {
    steps.push({ id: 'down', title: `${down[0].name} is down`, body: 'Sentinel has not opened an incident for it yet. Check the service for details.', to: '/overview', cta: 'See services', tone: 'warning' })
  }
  if (steps.length === 0 && state.incidents.some(isActiveIncident)) {
    steps.push({ id: 'watching', title: 'Sentinel is working on it', body: 'Follow along, or leave it. It will ask you if it needs a decision.', to: '/incidents', cta: 'Watch', tone: 'info' })
  }
  if (steps.length === 0 && state.services.length === 0) {
    steps.push({ id: 'no-services', title: 'Waiting for data…', body: 'No services reported yet. Make sure the backend can see your containers.', to: '/guide', cta: 'Read the guide', tone: 'neutral' })
  }
  if (steps.length === 0) {
    if (!state.demoed) {
      steps.push({ id: 'demo', title: 'Try it: break something and watch Sentinel fix it', body: 'The demo injects a real fault into a live container of the demo application and shows each step Sentinel takes. It takes about a minute.', to: '/demo', cta: 'Run demo', tone: 'info' })
      steps.push({ id: 'guide', title: 'Take the 2-minute tour', body: 'Learn what each page is for.', to: '/guide', cta: 'Open guide', tone: 'neutral' })
    } else {
      steps.push({ id: 'reliability', title: 'Check how reliable your services are', body: 'See uptime against your targets and how much failure you can still afford.', to: '/reliability', cta: 'Open reliability', tone: 'info' })
      steps.push({ id: 'report', title: 'Read the weekly report', body: 'A plain summary of what broke, what Sentinel did and what it learned.', to: '/insights', cta: 'Open insights', tone: 'neutral' })
    }
  }
  return steps.slice(0, MAX_NEXT_STEPS)
}

/* ------------------------------------------------------------------ service tiles */

export interface ServiceLine {
  label: string
  tone: Tone
  line: string
}

/**
 * Reliability note from the error budget, e.g. "Error budget low". It is shown next to the live
 * status and never changes it: a service that is up and within its live thresholds is healthy
 * even when the last hour used up its budget.
 */
export function budgetNote(s: Service): string | null {
  const status = s.error_budget?.error_budget_status
  if (status === 'exhausted') return 'Error budget used up'
  if (status === 'low') return 'Error budget low'
  return null
}

export function serviceLine(s: Service): ServiceLine {
  const m = (s.metrics ?? {}) as Record<string, unknown>
  const latency = num(m.p95_latency_ms)
  const cpu = num(m.cpu_percent)
  const err = num(m.error_rate)
  const open = num(s.open_incidents) ?? 0
  if (s.status === 'down') return { label: 'Down', tone: 'critical', line: 'Not responding right now' }
  if (s.status === 'degraded') {
    const why =
      err != null && err >= 0.05 ? `${Math.round(err * 100)}% of requests are failing`
      : latency != null ? `Slow: responding in ${Math.round(latency)} ms`
      : cpu != null ? `Working hard: CPU at ${Math.round(cpu)}%`
      : 'Running slower than usual'
    return { label: 'Slow', tone: 'warning', line: why }
  }
  if (s.status === 'healthy') {
    const line =
      latency != null ? `Responding in ${Math.round(latency)} ms`
      : cpu != null ? `CPU at ${Math.round(cpu)}%`
      : open > 0 ? 'Being checked' : 'No problems'
    const note = budgetNote(s)
    return { label: 'Running normally', tone: 'healthy', line: note ? `${line}. ${note}` : line }
  }
  return { label: 'Unknown', tone: 'neutral', line: 'No readings yet' }
}

/* ------------------------------------------------------------------ activity sentences */

export interface AuditLike {
  id?: number | string
  ts?: number
  type?: string
  incident_id?: number | string | null
  payload?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface ActivityItem {
  id: string
  ts: number
  text: string
  tone: Tone
  incidentId?: string | number
}

const ACTION_VERBS: Record<string, string> = {
  restart: 'restarted',
  scale: 'scaled',
  rollback: 'rolled back',
  isolate: 'isolated',
}

function findIncident(incidents: Incident[], id: unknown): Incident | undefined {
  if (id == null) return undefined
  return incidents.find((i) => String(i.id) === String(id))
}

/** Pure: turn one audit entry into a human sentence, or null if it is not worth showing. */
export function activitySentence(e: AuditLike, incidents: Incident[] = []): { text: string; tone: Tone } | null {
  const p = (e.payload ?? {}) as Record<string, unknown>
  const inc = findIncident(incidents, e.incident_id)
  const target = str(p.target) ?? (inc ? incidentService(inc) : null) ?? 'a service'
  switch (e.type) {
    case 'action_executed': {
      const type = str(p.type) ?? ''
      const verb = ACTION_VERBS[type] ?? 'acted on'
      const failed = p.status === 'failed'
      if (failed) return { text: `Sentinel tried to ${type || 'fix'} ${target} but it did not work`, tone: 'warning' }
      const ttr = inc && inc.state === 'resolved' ? num((inc as Record<string, unknown>).ttr_seconds) : null
      const metric = str(p.metric)
      const cause = metric && num(p.value) != null ? ` after ${metric} hit ${Math.round(num(p.value) as number)}` : ''
      const tail = ttr != null ? ` - recovered in ${humanDuration(ttr)}` : ''
      return { text: `Sentinel ${verb} ${target}${cause}${tail}`, tone: 'healthy' }
    }
    case 'action_refused':
      return { text: `Sentinel decided not to touch ${target} (a safety rule said no)`, tone: 'neutral' }
    case 'dry_run_action':
      return { text: `Practice mode: Sentinel would have fixed ${target}, but changed nothing`, tone: 'info' }
    case 'approval':
      return { text: `${who(e.operator)} approved a fix for ${target}`, tone: 'healthy' }
    case 'rejection':
      return { text: `${who(e.operator)} said no to a proposed fix for ${target}`, tone: 'neutral' }
    case 'approval_expired':
      return { text: `A proposed fix for ${target} timed out waiting for a decision`, tone: 'warning' }
    case 'escalation':
      return { text: `Sentinel could not fix ${target} and asked a person to take over`, tone: 'critical' }
    case 'verification': {
      if (p.passed === true) return { text: `Sentinel checked ${str(p.target) ?? target} and confirmed it is healthy again`, tone: 'healthy' }
      if (p.passed === false) return { text: `Sentinel checked ${str(p.target) ?? target}: it is not fully recovered yet`, tone: 'warning' }
      return null
    }
    case 'state_change': {
      if (p.to === 'investigating') return { text: `Sentinel started looking into a problem with ${target}`, tone: 'info' }
      if (p.to === 'resolved') {
        const ttr = inc ? num((inc as Record<string, unknown>).ttr_seconds) : null
        return { text: `The problem with ${target} is resolved${ttr != null ? ` (fixed in ${humanDuration(ttr)})` : ''}`, tone: 'healthy' }
      }
      if (p.to === 'awaiting_approval') return { text: `Sentinel is waiting for approval to fix ${target}`, tone: 'warning' }
      return null
    }
    case 'config_change':
      return { text: 'A setting was changed', tone: 'neutral' }
    case 'fault_injected':
      return { text: `Fault injected into a live container: ${str(p.target) ?? str(p.service) ?? target}`, tone: 'info' }
    default:
      return null
  }
}

/** Pure: newest-first list of readable activity, capped. Entries with no useful sentence are skipped. */
export function buildActivity(audit: AuditLike[], incidents: Incident[] = [], limit = 8): ActivityItem[] {
  const out: ActivityItem[] = []
  const sorted = audit.slice().sort((a, b) => (num(b.ts) ?? 0) - (num(a.ts) ?? 0))
  for (const e of sorted) {
    const s = activitySentence(e, incidents)
    if (!s) continue
    out.push({
      id: String(e.id ?? `${e.type}-${e.ts}-${out.length}`),
      ts: num(e.ts) ?? 0,
      text: s.text,
      tone: s.tone,
      incidentId: e.incident_id ?? undefined,
    })
    if (out.length >= limit) break
  }
  return out
}

/** "just now", "5 min ago", "2 h ago", "3 d ago". `ts` and `now` are epoch seconds. */
export function timeAgo(ts: number, now: number): string {
  if (!ts) return ''
  const d = Math.max(0, now - ts)
  if (d < 45) return 'just now'
  if (d < 3600) return `${Math.max(1, Math.round(d / 60))} min ago`
  if (d < 86400) return `${Math.round(d / 3600)} h ago`
  return `${Math.round(d / 86400)} d ago`
}

/* ------------------------------------------------------------------ headline numbers + pipeline counts */

export interface HeadlineNumbers {
  fixedAutomatically: number | null
  avgTimeToFix: string
  downtimeAvoided: string
}

export interface SummaryLike {
  total?: number
  counts_by_state?: Record<string, number>
  mean_time_to_recovery?: number | null
  autonomous_resolution_rate?: number
}

export interface ValueLike {
  total_downtime_avoided_seconds?: number
  mttr_seconds?: number | null
  autonomous_resolution_rate?: number
}

export function headlineNumbers(summary: SummaryLike | undefined, value: ValueLike | undefined): HeadlineNumbers {
  const resolved = summary?.counts_by_state?.resolved
  const rate = summary?.autonomous_resolution_rate ?? value?.autonomous_resolution_rate
  const fixed = resolved != null && rate != null ? Math.round(resolved * Math.min(1, Math.max(0, rate))) : resolved ?? null
  const mttr = summary?.mean_time_to_recovery ?? value?.mttr_seconds
  const avoided = value?.total_downtime_avoided_seconds
  return {
    fixedAutomatically: fixed,
    avgTimeToFix: mttr != null ? humanDuration(mttr) : '-',
    downtimeAvoided: avoided != null && avoided > 0 ? `${humanDuration(avoided)} saved` : '-',
  }
}

export interface PipelineCounts {
  samples: number | null
  diagnosed: number | null
  actions: number | null
  verified: number | null
  lessons: number | null
}

export function pipelineCounts(args: {
  services: Service[]
  incidents: Incident[]
  audit: AuditLike[]
  lessons: number | null
}): PipelineCounts {
  const readings = args.services.reduce((n, s) => n + Object.keys((s.metrics ?? {}) as object).length, 0)
  const acted = args.audit.filter((e) => e.type === 'action_executed' || e.type === 'dry_run_action').length
  const verified = args.incidents.filter((i) => i.state === 'resolved').length
  return {
    samples: args.services.length ? readings : null,
    diagnosed: args.incidents.length,
    actions: acted,
    verified,
    lessons: args.lessons,
  }
}

/** Operator label for plain-English text: raw Clerk ids (user_...) read as a generic operator. */
function who(v: unknown): string {
  const s = str(v)
  return !s || /^user_[A-Za-z0-9]+$/.test(s) ? 'An operator' : s
}
