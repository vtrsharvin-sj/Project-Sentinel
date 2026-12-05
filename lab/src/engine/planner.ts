import { nextUntriedAction, type RootCauseResult } from './analyzer'
import { graph } from './graph'
import type { ActionType, ServiceName } from './types'

/**
 * Rule-based planner: walk the escalation order of the diagnosed category, skipping actions that
 * make no sense for the target (scale on a service that cannot scale) and actions already tried.
 */
export interface Plan {
  action: ActionType
  target: ServiceName
  reason: string
}

export interface TriedAction {
  action: ActionType
  target: ServiceName
}

export function planNext(diagnosis: RootCauseResult, rootCandidate: ServiceName | null, tried: TriedAction[]): Plan | null {
  const target: ServiceName | null = diagnosis.service === 'unknown' ? rootCandidate : diagnosis.service
  if (!target) return null
  const attempted = tried.filter((t) => t.target === target).map((t) => t.action)
  let next = nextUntriedAction(diagnosis.ruleCategory, attempted)
  while (next === 'scale' && !graph.node(target).scalable) {
    attempted.push('scale')
    next = nextUntriedAction(diagnosis.ruleCategory, attempted)
  }
  if (!next) return null
  const first = attempted.length === 0
  return {
    action: next,
    target,
    reason: first
      ? `${diagnosis.rootCause}. First choice for this kind of problem is "${next}".`
      : `Earlier actions (${attempted.join(', ')}) did not fix it. Next in the escalation order: "${next}".`,
  }
}
