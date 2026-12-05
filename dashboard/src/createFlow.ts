import type { IncidentDetailData } from './incidentApi'
import type { Incident } from './types'
import { STAGES } from './demo'
import type { RealFault } from './scenarioMap'

/** Pure helpers for the live view of the "Create your own problem" page. No React, no fetch. */

const TERMINAL = ['resolved', 'escalated']

export function isTerminal(state: string | undefined | null): boolean {
  return !!state && TERMINAL.includes(state)
}

/** The first incident opened after the fault was injected (lowest id above `baselineId`). */
export function findNewIncident(incidents: Incident[], baselineId: number): Incident | null {
  const fresh = incidents
    .filter((i) => Number(i.id) > baselineId && i.type !== 'predicted')
    .sort((a, b) => Number(a.id) - Number(b.id))
  return fresh[0] ?? null
}

/** Highest incident id in a list (0 when there are none). */
export function maxIncidentId(incidents: Incident[]): number {
  return incidents.reduce((m, i) => Math.max(m, Number(i.id) || 0), 0)
}

export interface FollowView {
  /** Seconds each stage took, measured from the previous finished stage (null until reached). */
  stages: Record<string, number | null>
  /** Seconds since the fault was injected at which each stage finished. */
  marks: Record<string, number | null>
  state: string
  running: boolean
  awaitingApproval: boolean
  outcome: 'resolved' | 'escalated' | null
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/**
 * Stage timings of one incident, derived from its detail record, in the shape the pipeline
 * component expects. Times are approximate: they come from row timestamps, not the audit log.
 */
export function followStages(d: IncidentDetailData, startTs: number): FollowView {
  const state = d.incident.state
  const resolved = state === 'resolved'
  const terminal = isTerminal(state)
  const created = num(d.incident.created_ts)

  const actionTs = d.actions.map((a) => num(a.created_ts)).filter((t): t is number => t !== null)
  const approvalTs = d.approvals.map((a) => num(a.created_ts)).filter((t): t is number => t !== null)
  const decidedTs = d.approvals.map((a) => num(a.decided_ts)).filter((t): t is number => t !== null)
  const executed = d.actions.filter((a) => a.status === 'executed')

  const raw: Record<(typeof STAGES)[number], number | null> = {
    detect: created,
    diagnose: d.report ? (num(d.report_source?.created_ts) ?? created) : null,
    decide:
      d.actions.length > 0 || d.approvals.length > 0 || ['awaiting_approval', 'remediating', 'verifying'].includes(state)
        ? ([...actionTs, ...approvalTs].length ? Math.min(...actionTs, ...approvalTs) : (num(d.report_source?.created_ts) ?? created))
        : null,
    act: executed.length
      ? (decidedTs.length ? Math.max(...decidedTs) : (Math.max(...executed.map((a) => num(a.created_ts) ?? 0)) || created))
      : null,
    verify: num(d.verification?.ts),
    record: resolved ? num(d.incident.resolved_ts) : null,
  }
  if (resolved) {
    // A resolved incident has finished every stage. A stage without its own row (for example no
    // action because the problem cleared on its own) counts as instant, at the previous time.
    let last: number | null = null
    for (const s of STAGES) {
      if (raw[s] === null) raw[s] = last ?? created
      last = raw[s]
    }
    raw.record = num(d.incident.resolved_ts) ?? raw.verify ?? last
  }

  const stages: Record<string, number | null> = {}
  const marks: Record<string, number | null> = {}
  let prev = startTs
  for (const s of STAGES) {
    const t = raw[s]
    if (t === null) {
      stages[s] = null
      marks[s] = null
      continue
    }
    const at = Math.max(t, prev)
    stages[s] = Math.round((at - prev) * 1000) / 1000
    marks[s] = Math.round((at - startTs) * 1000) / 1000
    prev = at
  }

  return {
    stages,
    marks,
    state,
    running: !terminal,
    awaitingApproval: state === 'awaiting_approval',
    outcome: resolved ? 'resolved' : state === 'escalated' ? 'escalated' : null,
  }
}

// ---------------------------------------------------------------------------------- AI vs Sentinel

/** Real fault each investigator category corresponds to (backend/sentinel/analyzer.py). */
const CATEGORY_FAULT: Record<string, RealFault> = {
  cpu_saturation: 'cpu_hog',
  memory_exhaustion: 'memory_hog',
  latency: 'latency',
  crash: 'crash',
  dependency_failure: 'database_failure',
  bad_deployment: 'bad_deployment',
}

export type Agreement = 'same' | 'different' | 'unknown'

/** Does Sentinel's category describe the same kind of problem as the injected fault? */
export function categoryAgreement(fault: RealFault, category: string | null | undefined): Agreement {
  if (!category) return 'unknown'
  const mapped = CATEGORY_FAULT[category.toLowerCase()]
  if (!mapped) return 'unknown'
  return mapped === fault ? 'same' : 'different'
}

export function agreementText(a: Agreement, exact: boolean): string {
  if (a === 'same') return 'Sentinel found the same kind of problem that was injected.'
  if (a === 'different') {
    return exact
      ? 'Sentinel named a different kind of problem than the one that was injected.'
      : 'Sentinel named a different kind of problem. The demo could only inject the closest real fault, so a gap is expected.'
  }
  return 'Sentinel has not named a clear category for this problem.'
}

/** "38 s", "2 min 5 s", for the recovery comparison. */
export function recoveryLine(ttr: number | null | undefined, baseline: number | null | undefined): string {
  const fmt = (v: number) => (v < 60 ? `${Math.round(v)} s` : `${Math.floor(v / 60)} min${Math.round(v % 60) ? ` ${Math.round(v % 60)} s` : ''}`)
  if (ttr == null || !Number.isFinite(ttr)) return 'No recovery time yet.'
  if (!baseline || baseline <= 0) return `Sentinel recovered it in ${fmt(ttr)}.`
  return ttr < baseline
    ? `Sentinel recovered it in ${fmt(ttr)}. A person doing it by hand takes about ${fmt(baseline)}.`
    : `Sentinel recovered it in ${fmt(ttr)}, which is not faster than the manual estimate of ${fmt(baseline)}.`
}
