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
