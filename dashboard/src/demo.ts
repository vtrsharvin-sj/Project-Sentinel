export const STAGES = ['detect', 'diagnose', 'decide', 'act', 'verify', 'record'] as const
export type StageName = (typeof STAGES)[number]
export type StageStatus = 'pending' | 'running' | 'done'

export const STAGE_LABELS: Record<StageName, string> = {
  detect: 'Detect',
  diagnose: 'Diagnose',
  decide: 'Decide',
  act: 'Act',
  verify: 'Verify',
  record: 'Record',
}

export interface Comparison {
  baseline_seconds?: number | null
  ttr_seconds?: number | null
  saved_seconds?: number | null
  percent_faster?: number | null
  faster?: boolean | null
}

export interface DemoResult {
  scenario: string
  title?: string
  stages?: Record<string, number | null>
  marks?: Record<string, number | null>
  ttr?: number | null
  source?: string | null
  comparison?: Comparison
  outcome?: string
  incident_id?: number | null
  needs_approval?: boolean
  llm_enabled?: boolean | null
}

export interface DemoStatus {
  available?: boolean
  running?: boolean
  scenario?: string | null
  title?: string
  stage?: string | null
  stages?: Record<string, number | null>
  marks?: Record<string, number | null>
  state?: string | null
  incident_id?: number | null
  awaiting_approval?: boolean
  outcome?: string | null
  elapsed?: number
  results?: DemoResult[]
  sequence?: string[]
}

export const DEFAULT_SEQUENCE = ['cpu_hog', 'memory_hog', 'database_failure', 'bad_deployment', 'rule_based']

export const SCENARIO_INFO: Record<string, { title: string; blurb: string }> = {
  cpu_hog: { title: 'CPU hog', blurb: 'Runaway process, automatic restart' },
  memory_hog: { title: 'Memory hog', blurb: 'Memory leak, automatic restart' },
  database_failure: { title: 'Database failure', blurb: 'Dependency down, postgres restarted' },
  bad_deployment: { title: 'Bad deployment', blurb: 'Needs Operator approval (human in the loop)' },
  rule_based: { title: 'Rule-based (LLM off)', blurb: 'Deterministic fallback, LLM disabled' },
}

/** The scenario the one-click "Try it" entry starts. */
export const RECOMMENDED_SCENARIO = 'cpu_hog'

export interface ScenarioCard {
  id: string
  title: string
  see: string
  duration: string
  needsApproval?: boolean
}

/** Plain-language scenario cards shown on the Demo page. */
export const SCENARIO_CARDS: ScenarioCard[] = [
  {
    id: 'cpu_hog',
    title: 'A service gets overloaded',
    see: 'A live demo container starts using too much CPU. Sentinel spots it, finds the cause and restarts it.',
    duration: 'About 1 minute',
  },
  {
    id: 'database_failure',
    title: 'The database goes down',
    see: 'The demo database container is stopped. Sentinel traces the damage back to it and brings it back up.',
    duration: 'About 1 minute',
  },
  {
    id: 'bad_deployment',
    title: 'A bad update is released (needs your OK)',
    see: 'A faulty release is deployed to the demo application. Sentinel proposes a rollback and waits for you to approve it.',
    duration: 'About 1-2 minutes, depends on you',
    needsApproval: true,
  },
  {
    id: 'rule_based',
    title: 'Without AI (basic mode)',
    see: 'The same kind of problem, fixed with fixed rules only. Shows Sentinel still works if the AI is off.',
    duration: 'About 1 minute',
  },
]

export const DEMO_FLOW = [
  { n: 1, title: 'Break something', body: 'A real fault is injected into a live demo container.' },
  { n: 2, title: 'Sentinel fixes it', body: 'It detects, diagnoses, acts and checks the result.' },
  { n: 3, title: 'See the result', body: 'Compare its time with a person doing it by hand.' },
] as const

/** Which of the three flow steps is current. */
export function flowStep(running: boolean, hasResult: boolean): 1 | 2 | 3 {
  if (running) return 2
  return hasResult ? 3 : 1
}

/** "44 s", "2 min 5 s", "about 15 min". */
export function humanDuration(seconds: number | null | undefined, approx = false): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return 'unknown time'
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (approx || s >= 600) return `about ${m} min`
  const rem = s % 60
  return rem ? `${Math.floor(s / 60)} min ${rem} s` : `${Math.floor(s / 60)} min`
}

/** One plain-language sentence describing a finished demo run. */
export function plainResult(r: DemoResult | undefined | null): string {
  if (!r) return ''
  const ttr = r.ttr ?? r.comparison?.ttr_seconds ?? null
  const baseline = r.comparison?.baseline_seconds ?? null
  if (r.outcome === 'resolved' && ttr != null) {
    const base = baseline ? ` - a person would need about ${humanDuration(baseline, true).replace('about ', '')}` : ''
    return `Sentinel fixed it in ${humanDuration(ttr)}${base}`
  }
  switch (r.outcome) {
    case 'escalated':
      return 'Sentinel could not fix this one safely and handed it to a person.'
    case 'timeout':
      return 'The demo ran out of time before the problem was fixed.'
    case 'awaiting_approval':
      return 'Sentinel is waiting for your OK before it acts.'
    case 'no_incident':
      return 'Sentinel did not see a problem this time.'
    default:
      return 'The demo finished without a clear result.'
  }
}

export function scenarioTitle(name: string): string {
  return SCENARIO_INFO[name]?.title ?? name
}

/** Status of each stage: done once it has a duration, running for the first unfinished one. */
export function stageStatuses(
  stages: Record<string, number | null | undefined> | undefined,
  running: boolean,
): Record<StageName, StageStatus> {
  const out = {} as Record<StageName, StageStatus>
  let runningAssigned = false
  for (const s of STAGES) {
    const v = stages?.[s]
    if (v !== null && v !== undefined) out[s] = 'done'
    else if (running && !runningAssigned) {
      out[s] = 'running'
      runningAssigned = true
    } else out[s] = 'pending'
  }
  return out
}

export function fmtSeconds(v: number | null | undefined, digits = 1): string {
  return v === null || v === undefined || Number.isNaN(v) ? '-' : `${v.toFixed(digits)}s`
}
