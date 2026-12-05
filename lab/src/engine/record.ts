import type { ActionType, Category, FaultSpec, LoadPattern, LogLine, MetricName, Scenario, ServiceName } from './types'
import type { BlastRadius } from './impact'

/** Everything the Lab stores about one run. Plain JSON: saved in localStorage and exported as-is. */

export type TimelineKind =
  | 'onset'
  | 'alert'
  | 'detected'
  | 'diagnosed'
  | 'planned'
  | 'approval'
  | 'acted'
  | 'verified'
  | 'recovered'
  | 'escalated'
  | 'note'

export interface TimelineEvent {
  t: number
  kind: TimelineKind
  text: string
  service?: ServiceName
}

export type DecisionStage = 'detect' | 'diagnose' | 'plan' | 'guard' | 'approve' | 'act' | 'verify' | 'escalate' | 'ai'
export type DecisionStatus = 'ok' | 'warn' | 'fail' | 'info'

export interface Decision {
  t: number
  stage: DecisionStage
  title: string
  detail: string
  source: 'rules' | 'ai' | 'user' | 'system'
  status: DecisionStatus
}

export interface Approval {
  id: number
  action: ActionType
  target: ServiceName
  reason: string
  origin: 'rules' | 'ai' | 'user'
  requestedT: number
  expiresT: number
  decidedT: number | null
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  blast: BlastRadius
}

export interface AlertRecord {
  id: number
  service: ServiceName
  metric: MetricName
  observed: number
  baseline: number | null
  method: 'rule' | 'zscore' | 'ewma'
  firstT: number
  lastT: number
  cleared: boolean
}

export interface ActionRecord {
  t: number
  action: ActionType
  target: ServiceName
  origin: 'rules' | 'ai' | 'user'
  result: 'applied' | 'dry_run' | 'refused' | 'rejected' | 'failed'
  note: string
}

export interface RunSeries {
  length: number
  data: Record<ServiceName, Record<MetricName, number[]>>
}

export interface RunTimes {
  onsetT: number
  detectedT: number | null
  diagnosedT: number | null
  actedT: number | null
  recoveredT: number | null
  escalatedT: number | null
  endedT: number | null
}

export type Outcome = 'recovered' | 'escalated' | 'dry_run' | 'undetected' | 'stopped' | 'running'

/** Validated AI (or offline) analysis of an incident. Shape follows backend/sentinel/sandbox.py AnalysisOut. */
export interface AiAnalysis {
  root_cause: string
  category: Category
  service: ServiceName
  confidence: number
  evidence: string[]
  recommended_action: ActionType
  reasoning: string
  why_not: { action: ActionType; reason: string }[]
}

export interface AiRecord {
  analysis: AiAnalysis
  source: 'ai' | 'offline'
  /** Index of snapshots and logs that evidence ids (s<i>, l<i>) refer to. */
  snapshots: { t: number; service: ServiceName }[]
  logIndex: number[]
  executed: boolean
}

export interface RunConfig {
  dryRun: boolean
  approval: 'manual' | 'auto-approve' | 'auto-reject'
  stabilizationSeconds: number
  retryLimit: number
}

export interface RunRecord {
  version: 1
  id: string
  createdAt: string
  scenario: Pick<Scenario, 'id' | 'name' | 'narrative' | 'source' | 'expectedRootCause' | 'plausibleFixes'> & {
    fault: FaultSpec
    load: LoadPattern
  }
  seed: number
  config: RunConfig
  outcome: Outcome
  times: RunTimes
  /** Seconds from fault onset to first detection. */
  mttd: number | null
  /** Seconds from fault onset to verified recovery. */
  ttr: number | null
  /** Seconds the user-facing gateway was failing or slow. */
  downtimeSeconds: number
  attempts: number
  /** Ground truth: the injected fault was still active when the run ended. */
  faultStillPresent: boolean
  timeline: TimelineEvent[]
  decisions: Decision[]
  approvals: Approval[]
  actions: ActionRecord[]
  alerts: AlertRecord[]
  logs: LogLine[]
  series: RunSeries
  /** Intervals [from, to] (seconds) where users saw failures. */
  downtime: [number, number][]
  ai?: AiRecord
}
