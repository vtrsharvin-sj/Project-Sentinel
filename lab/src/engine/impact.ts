import { graph } from './graph'
import type { ActionType, ServiceName } from './types'

/** Blast radius shown on the approval card: who depends on the target and for how long they are hit. */
export interface BlastRadius {
  target: ServiceName
  action: ActionType
  /** Services that transitively depend on the target. */
  affected: ServiceName[]
  /** Estimated seconds of disruption, or null when it lasts until someone undoes it. */
  disruptionSeconds: number | null
  /** 0 to 1: highest criticality among the target and the services that depend on it. */
  criticality: number
  summary: string
}

const DISRUPTION: Record<ActionType, number | null> = { restart: 4, scale: 0, rollback: 6, isolate: null }

export function blastRadius(action: ActionType, target: ServiceName): BlastRadius {
  const affected = [...graph.ancestors(target)].sort()
  const criticality = Math.max(graph.node(target).criticality, ...affected.map((s) => graph.node(s).criticality))
  const disruptionSeconds = DISRUPTION[action]
  const who = affected.length ? `${affected.join(', ')} depend${affected.length === 1 ? 's' : ''} on ${target}` : `nothing depends on ${target}`
  const how =
    disruptionSeconds === null
      ? `${target} stays cut off until a person restores it`
      : disruptionSeconds === 0
        ? 'no interruption expected'
        : `about ${disruptionSeconds}s of interruption`
  return { target, action, affected, disruptionSeconds, criticality, summary: `${who}; ${how}.` }
}
