import type { ActionOutcome, ApprovalItem, RootCause, VerificationOutcome } from './incidentApi'

/** Plain-English incident story, stepper and list labels. Pure functions, no React. */

export interface StoryIncident {
  state: string
  created_ts?: number | null
  resolved_ts?: number | null
  type?: string
  services?: string[]
  root_candidate?: string | null
  severity?: number
}

export type ConfidenceLevel = 'High' | 'Medium' | 'Low'
export type TodoKind = 'approve' | 'none' | 'look' | 'wait'
export type StoryTone = 'healthy' | 'warning' | 'critical' | 'info'

export interface IncidentStory {
  what: string
  why: {
    text: string
    confidence: { level: ConfidenceLevel; percent: number } | null
    source: 'ai' | 'rule' | null
    model?: string | null
  }
  did: string
  todo: { kind: TodoKind; label: string; detail: string }
  tone: StoryTone
}

export const TERMINAL_STATES = ['resolved', 'escalated']

const PROBLEMS: { match: RegExp; past: string; soon: string }[] = [
  { match: /cpu|resource|saturat|load/, past: 'was overloaded and started failing requests', soon: 'become overloaded' },
  { match: /mem|oom/, past: 'was running out of memory', soon: 'run out of memory' },
  { match: /latency|slow|timeout/, past: 'became slow and started failing requests', soon: 'become slow' },
  { match: /crash|down|exit|container|unavailable|health/, past: 'stopped working', soon: 'stop working' },
  { match: /deploy|release|config|version/, past: 'started failing after a recent change', soon: 'fail after a recent change' },
  { match: /depend|upstream|database|db|network|connect/, past: 'lost contact with something it depends on', soon: 'lose contact with a dependency' },
  { match: /error|fail/, past: 'started returning errors', soon: 'start returning errors' },
]

function problemFor(category: string | undefined) {
  const c = (category ?? '').toLowerCase()
  return PROBLEMS.find((p) => p.match.test(c))
}

const ACTION_WORDS: Record<string, { noun: string; doing: string; done: string }> = {
  restart: { noun: 'restart', doing: 'restarting', done: 'restarted' },
  rollback: { noun: 'rollback', doing: 'rolling back', done: 'rolled back' },
  scale: { noun: 'scale-up', doing: 'adding capacity to', done: 'added capacity to' },
  scale_up: { noun: 'scale-up', doing: 'adding capacity to', done: 'added capacity to' },
  scale_down: { noun: 'scale-down', doing: 'reducing capacity of', done: 'reduced capacity of' },
}

function actionWords(type: string | undefined) {
  const t = (type ?? '').toLowerCase()
  const base = t.split(':')[0]
  const hit = ACTION_WORDS[t] ?? ACTION_WORDS[base]
  if (hit) return hit
  const noun = t.replace(/_/g, ' ') || 'fix'
  return { noun, doing: `running ${noun} on`, done: `ran ${noun} on` }
}

function clock(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return ''
  const d = new Date(ts * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function firstSentence(text: string): string {
  const t = text.trim()
  const m = t.match(/^.*?[.!?](?=\s|$)/)
  return (m ? m[0] : t).trim()
}

export function confidenceLevel(value: number): ConfidenceLevel {
  return value >= 0.75 ? 'High' : value >= 0.4 ? 'Medium' : 'Low'
}

export function primaryService(inc: StoryIncident, report: RootCause | null): string {
  return report?.affected_service || inc.root_candidate || inc.services?.[0] || 'A service'
}

function describeActions(actions: ActionOutcome[], target: string) {
  const active = actions.filter((a) => a.status !== 'rejected' && a.status !== 'expired')
  const last = active[active.length - 1] ?? actions[actions.length - 1]
  const words = actionWords(last?.type)
  return { last, words, where: last?.target || target }
}

/**
 * Four short blocks a non-expert can read: what happened, why, what Sentinel did, what to do.
 * `source` is the analysis source from the incident detail ('llm' means AI-analysed).
 */
export function buildIncidentStory(
  incident: StoryIncident,
  report: RootCause | null,
  actions: ActionOutcome[],
  approvals: ApprovalItem[],
  verification: VerificationOutcome | null,
  source?: { source?: string | null; model?: string | null } | null,
): IncidentStory {
  const svc = primaryService(incident, report)
  const others = (incident.services ?? []).filter((s) => s !== svc).length
  const alsoText = others > 0 ? ` (${others} other service${others === 1 ? '' : 's'} affected too)` : ''
  const predicted = incident.type === 'predicted'
  const problem = problemFor(report?.category)
  const at = clock(incident.created_ts)

  let what: string
  if (predicted) {
    what = `Sentinel expects ${svc} may soon ${problem ? problem.soon : 'run into trouble'}${alsoText}. Nothing is broken yet.`
  } else if (problem) {
    what = `${svc} ${problem.past}${at ? ` at ${at}` : ''}${alsoText}.`
  } else {
    what = `${svc} started behaving abnormally${at ? ` at ${at}` : ''}${alsoText}.`
  }

  const why: IncidentStory['why'] = report
    ? {
        text: firstSentence(report.root_cause) || 'Sentinel could not describe the cause.',
        confidence: {
          level: confidenceLevel(report.confidence),
          percent: Math.round(Math.max(0, Math.min(1, report.confidence)) * 100),
        },
        source: source?.source === 'llm' ? 'ai' : 'rule',
        model: source?.model ?? null,
      }
    : { text: 'Sentinel is still working out the cause.', confidence: null, source: null }

  const pending = approvals.filter((a) => a.status === 'pending')
  const { last, words, where } = describeActions(actions, svc)
  const pendingAction = pending.length
    ? (actions.find((a) => a.id !== undefined && a.id === pending[0].action_id) ?? last)
    : undefined
  const pendingWords = actionWords(pendingAction?.type ?? report?.recommended_action_type)

  let did: string
  let todo: IncidentStory['todo']
  let tone: StoryTone = 'info'
  const state = incident.state

  if (state === 'resolved') {
    tone = 'healthy'
    const approvedBy = actions.find((a) => a.approval_operator)?.approval_operator
    did = last
      ? `Sentinel ${words.done} ${where}${approvedBy ? ` after ${approvedBy} approved it` : ''}${verification?.passed ? ' and confirmed the problem went away' : ''}.`
      : 'The problem cleared up without any action from Sentinel.'
    todo = { kind: 'none', label: 'Nothing - it is fixed', detail: 'You can read the details below if you are curious.' }
  } else if (state === 'escalated') {
    tone = 'critical'
    did = last
      ? `Sentinel tried ${words.noun === 'fix' ? 'a fix' : `a ${words.noun}`} on ${where}, but the problem did not go away, so it stopped and asked for help.`
      : 'Sentinel could not find a safe automatic fix, so it stopped and asked for help.'
    todo = {
      kind: 'look',
      label: 'Take a look: automatic fixes did not work',
      detail: 'Open the evidence below, fix it by hand, then acknowledge the alert.',
    }
  } else if (state === 'awaiting_approval' || pending.length > 0) {
    tone = 'warning'
    did = `Sentinel suggests a ${pendingWords.noun} on ${pendingAction?.target || svc}. It will not touch anything until you say yes.`
    todo = {
      kind: 'approve',
      label: `Approve ${pendingWords.noun}`,
      detail: 'Check what will be affected below, then approve or reject.',
    }
  } else if (state === 'remediating') {
    did = last ? `Sentinel is ${words.doing} ${where} right now.` : 'Sentinel is applying a fix right now.'
    todo = { kind: 'wait', label: 'Nothing - Sentinel is on it', detail: 'This page updates by itself.' }
  } else if (state === 'verifying') {
    did = 'Sentinel applied the fix and is checking that the problem is really gone.'
    todo = { kind: 'wait', label: 'Nothing - Sentinel is checking', detail: 'This page updates by itself.' }
  } else if (predicted) {
    did = 'Sentinel is keeping an eye on it and will plan a fix if it gets worse.'
    todo = { kind: 'none', label: 'Nothing yet - Sentinel is watching', detail: 'You will be asked only if a risky fix is needed.' }
  } else {
    did = report
      ? `Sentinel found the likely cause and is ${report.recommended_action_type ? `planning a ${actionWords(report.recommended_action_type).noun}` : 'choosing a fix'}.`
      : 'Sentinel is analysing the alerts to find the cause.'
    todo = { kind: 'wait', label: 'Nothing - Sentinel is on it', detail: 'This page updates by itself.' }
  }

  return { what, why, did, todo, tone }
}

// ---- progress stepper ----

export const STEP_LABELS = ['Detected', 'Diagnosed', 'Decided', 'Fixing', 'Verified', 'Learned'] as const
export type StepStatus = 'done' | 'current' | 'todo' | 'failed'
export interface Step {
  label: (typeof STEP_LABELS)[number]
  status: StepStatus
  ts: number | null
}

/** Six-step progress. Steps before the current one are done; an escalated incident stops on a failed step. */
export function buildSteps(
  incident: StoryIncident,
  report: RootCause | null,
  actions: ActionOutcome[],
  approvals: ApprovalItem[],
  verification: VerificationOutcome | null,
  reportTs?: number | null,
): Step[] {
  let current: number
  switch (incident.state) {
    case 'resolved':
      current = 6
      break
    case 'verifying':
      current = 4
      break
    case 'remediating':
      current = 3
      break
    case 'awaiting_approval':
      current = 2
      break
    case 'escalated':
      current = verification ? 4 : actions.length ? 3 : report ? 2 : 1
      break
    default:
      current = 1
  }
  const decided = approvals.map((a) => a.decided_ts).filter((t): t is number => typeof t === 'number')
  const actionTs = actions.map((a) => a.created_ts).filter((t): t is number => typeof t === 'number')
  const times: (number | null)[] = [
    incident.created_ts ?? null,
    reportTs ?? null,
    decided.length ? Math.min(...decided) : (actionTs[0] ?? null),
    actionTs[0] ?? null,
    verification?.ts ?? null,
    incident.state === 'resolved' ? (incident.resolved_ts ?? null) : null,
  ]
  return STEP_LABELS.map((label, i) => {
    const status: StepStatus =
      i < current ? 'done' : i === current ? (incident.state === 'escalated' ? 'failed' : 'current') : 'todo'
    return { label, status, ts: status === 'todo' ? null : times[i] }
  })
}

// ---- list labels ----

export function severityWord(severity: number | undefined | null): 'Critical' | 'High' | 'Medium' | 'Low' {
  const v = Number(severity ?? 0)
  return v >= 75 ? 'Critical' : v >= 50 ? 'High' : v >= 25 ? 'Medium' : 'Low'
}

export function severityTone(word: string): 'critical' | 'warning' | 'info' | 'neutral' {
  return word === 'Critical' ? 'critical' : word === 'High' ? 'warning' : word === 'Medium' ? 'info' : 'neutral'
}

export function plainState(
  state: string,
  opts: { acknowledged?: boolean } = {},
): { label: string; tone: StoryTone } {
  switch (state) {
    case 'awaiting_approval':
      return { label: 'Needs your approval', tone: 'warning' }
    case 'resolved':
      return { label: 'Fixed automatically', tone: 'healthy' }
    case 'escalated':
      return { label: opts.acknowledged ? 'Handed to a human' : 'Needs a human', tone: 'critical' }
    default:
      return { label: 'Being fixed', tone: 'info' }
  }
}

/** One plain sentence for the incident list (no metric names). */
export function incidentHeadline(inc: {
  state: string
  type?: unknown
  services?: unknown
  root_candidate?: unknown
}): string {
  const services = Array.isArray(inc.services) ? (inc.services as string[]) : []
  const svc = (typeof inc.root_candidate === 'string' && inc.root_candidate) || services[0] || 'A service'
  const more = services.filter((s) => s !== svc).length
  const tail = more > 0 ? `, affecting ${more} other service${more === 1 ? '' : 's'}` : ''
  if (inc.type === 'predicted') return `${svc} may have a problem soon${tail}`
  if (inc.state === 'resolved') return `${svc} had a problem that is now fixed${tail}`
  if (inc.state === 'escalated') return `${svc} has a problem Sentinel could not fix${tail}`
  return `${svc} is having a problem${tail}`
}

export type IncidentTab = 'needs' | 'active' | 'resolved' | 'all'

export function matchesTab(
  inc: { state: string },
  tab: IncidentTab,
  acknowledged: boolean,
): boolean {
  switch (tab) {
    case 'needs':
      return inc.state === 'awaiting_approval' || (inc.state === 'escalated' && !acknowledged)
    case 'active':
      return !TERMINAL_STATES.includes(inc.state)
    case 'resolved':
      return inc.state === 'resolved'
    default:
      return true
  }
}
