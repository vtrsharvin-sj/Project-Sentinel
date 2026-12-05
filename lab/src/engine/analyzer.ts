import type { Alert } from './detector'
import { graph } from './graph'
import type { ActionType, Category, ServiceName, SimEvent } from './types'

/**
 * Port of backend/sentinel/analyzer.py: the deterministic, rule-based root-cause analyzer.
 * Rule order is the original one: bad deployment, dependency failure, crash, CPU, memory, latency.
 *
 * Lab extensions (marked `extension: true` in the result and documented on the Docs page):
 *  - three extra signatures for metrics the real collector does not export: disk full, connection
 *    pool exhaustion and cache eviction;
 *  - CPU and memory also count when they are far above their own baseline, because the Lab detector
 *    fires well before the 90 % limits;
 *  - among several latency alerts the deepest service wins.
 */
export const CPU_THRESHOLD = 90
export const MEMORY_THRESHOLD = 90
export const CPU_DEVIATION = 20
export const MEMORY_DEVIATION = 10
export const DEPLOY_WINDOW_SECONDS = 300
export const DEPLOY_LEAD_SECONDS = 10
export const DEPENDENCY_SERVICES: readonly ServiceName[] = ['postgres', 'redis']
export const APP_SERVICE: ServiceName = 'orders-api'

export type RuleCategory =
  | 'cpu_saturation'
  | 'memory_exhaustion'
  | 'latency'
  | 'crash'
  | 'dependency_failure'
  | 'bad_deployment'
  | 'disk_full'
  | 'pool_exhaustion'
  | 'cache_eviction'
  | 'unknown'

export const ESCALATION_ORDER: Record<RuleCategory, ActionType[]> = {
  cpu_saturation: ['restart', 'scale'],
  memory_exhaustion: ['restart', 'scale'],
  latency: ['restart', 'scale'],
  crash: ['restart', 'rollback'],
  dependency_failure: ['restart', 'isolate'],
  bad_deployment: ['rollback', 'restart'],
  disk_full: ['restart', 'isolate'],
  pool_exhaustion: ['restart', 'scale'],
  cache_eviction: ['restart', 'isolate'],
  unknown: ['restart'],
}

/** Rule category -> the fault vocabulary shared with the AI analysis. */
export const CATEGORY_OF: Record<RuleCategory, Category> = {
  cpu_saturation: 'cpu_hog',
  memory_exhaustion: 'memory_leak',
  latency: 'latency',
  crash: 'crash',
  dependency_failure: 'dependency_down',
  bad_deployment: 'bad_deploy',
  disk_full: 'disk_full',
  pool_exhaustion: 'pool_exhaustion',
  cache_eviction: 'cache_eviction',
  unknown: 'unknown',
}

export interface RootCauseResult {
  category: Category
  ruleCategory: RuleCategory
  service: ServiceName | 'unknown'
  rootCause: string
  confidence: number
  /** Evidence ids: `a<alert id>` for alerts, `e<index>` for deployment events. */
  evidence: string[]
  recommendedAction: ActionType
  source: 'rules'
  extension: boolean
  /** Human-readable trace of the checks, in the order they ran. */
  checks: string[]
}

export function escalationOrder(category: RuleCategory): ActionType[] {
  return [...ESCALATION_ORDER[category]]
}

export function nextUntriedAction(category: RuleCategory, attempted: Iterable<ActionType>): ActionType | null {
  const done = new Set(attempted)
  return ESCALATION_ORDER[category].find((a) => !done.has(a)) ?? null
}

export interface AnalyzerContext {
  alerts: Alert[]
  events: SimEvent[]
}

function isBadDeploySignal(e: SimEvent): boolean {
  if (e.type !== 'deployment') return false
  if (e.detail.kind !== 'deploy') return false
  return e.detail.image_tag !== e.detail.previous_tag
}

export function analyze(ctx: AnalyzerContext): RootCauseResult {
  const alerts = [...ctx.alerts]
  const events = ctx.events
  const checks: string[] = []
  const make = (
    rc: RuleCategory,
    service: ServiceName | 'unknown',
    text: string,
    confidence: number,
    evidence: string[],
    extension = false,
  ): RootCauseResult => ({
    category: CATEGORY_OF[rc],
    ruleCategory: rc,
    service,
    rootCause: text,
    confidence,
    evidence,
    recommendedAction: ESCALATION_ORDER[rc][0],
    source: 'rules',
    extension,
    checks,
  })
  const ev = (...as: Alert[]) => as.map((a) => `a${a.id}`)

  if (alerts.length === 0) {
    checks.push('No alerts in this incident, nothing to analyse.')
    return make('unknown', 'unknown', 'No alerts to analyze', 0.1, [])
  }
  const of = (metric: string) => alerts.filter((a) => a.metric === metric)
  const errors = of('error_rate')

  // 1. Bad deployment: errors shortly after a new image went live on the service or one it depends on.
  const newest = new Map<ServiceName, { e: SimEvent; i: number }>()
  events.forEach((e, i) => {
    if (e.type !== 'deployment') return
    const cur = newest.get(e.service)
    if (!cur || e.t >= cur.e.t) newest.set(e.service, { e, i })
  })
  const deploys = [...newest.values()].filter((d) => isBadDeploySignal(d.e))
  const sortedErrors = [...errors].sort((a, b) => {
    const ka = deploys.some((d) => d.e.service === a.service) ? 0 : 1
    const kb = deploys.some((d) => d.e.service === b.service) ? 0 : 1
    return ka - kb
  })
  for (const err of sortedErrors) {
    for (const d of deploys) {
      const explains = err.service === d.e.service || graph.descendants(err.service).has(d.e.service)
      if (!explains) continue
      const delta = err.firstT - d.e.t
      if (delta >= -DEPLOY_LEAD_SECONDS && delta <= DEPLOY_WINDOW_SECONDS) {
        checks.push(`Recent deployment of ${d.e.service}:${d.e.detail.image_tag} and errors on ${err.service} ${Math.max(0, delta).toFixed(0)}s later: match.`)
        const r = make(
          'bad_deployment',
          d.e.service,
          `Errors on ${err.service} began ${Math.max(0, delta).toFixed(0)}s after the deployment of ${d.e.service}:${d.e.detail.image_tag}`,
          0.85,
          [...ev(err), `e${d.i}`],
        )
        return r
      }
    }
  }
  checks.push(deploys.length ? 'A deployment exists but no errors followed it closely: not a bad deployment.' : 'No recent deployment: not a bad deployment.')

  // Lab extension signatures (disk, pool, cache).
  const disk = of('disk_percent').filter((a) => a.observed > 90)
  if (disk.length) {
    const a = disk.reduce((x, y) => (y.observed > x.observed ? y : x))
    checks.push(`Disk on ${a.service} is at ${a.observed.toFixed(0)}%: disk-full signature (Lab extension).`)
    return make('disk_full', a.service, `Disk on ${a.service} is at ${a.observed.toFixed(0)}%, writes are failing`, 0.75, ev(a), true)
  }
  const pool = of('pool_used_percent').filter((a) => a.observed > 90)
  if (pool.length) {
    const a = pool.reduce((x, y) => (y.observed > x.observed ? y : x))
    checks.push(`Connection pool on ${a.service} is at ${a.observed.toFixed(0)}%: pool-exhaustion signature (Lab extension).`)
    return make('pool_exhaustion', a.service, `The connection pool of ${a.service} is ${a.observed.toFixed(0)}% used, requests are queueing`, 0.75, ev(a), true)
  }
  const cache = of('cache_hit_ratio').filter((a) => a.observed < 0.5)
  const crashedNow = alerts.some((a) => a.metric === 'container_up' && a.observed === 0)
  if (cache.length && !crashedNow) {
    const a = cache[0]
    checks.push(`Cache hit ratio on ${a.service} fell to ${(a.observed * 100).toFixed(0)}%: cache-eviction signature (Lab extension).`)
    return make('cache_eviction', a.service, `The cache hit ratio on ${a.service} fell to ${(a.observed * 100).toFixed(0)}%, the database is taking the load`, 0.75, ev(a), true)
  }

  // 2. Dependency failure: postgres/redis failing together with orders-api errors.
  const failingDeps = alerts.filter(
    (a) => DEPENDENCY_SERVICES.includes(a.service) && (a.metric === 'container_up' || a.metric === 'health_ok') && a.observed === 0,
  )
  const appErrors = errors.filter((a) => a.service === APP_SERVICE)
  if (failingDeps.length && appErrors.length) {
    const target = failingDeps.reduce((x, y) => {
      const dx = graph.depth(x.service)
      const dy = graph.depth(y.service)
      return dy > dx || (dy === dx && y.service > x.service) ? y : x
    })
    checks.push(`${target.service} is failing and ${APP_SERVICE} reports errors: dependency failure.`)
    return make(
      'dependency_failure',
      target.service,
      `${target.service} is failing and ${APP_SERVICE} is reporting errors as a result`,
      0.85,
      ev(...failingDeps.filter((a) => a.service === target.service), ...appErrors),
    )
  }
  checks.push('No failing dependency together with application errors.')

  // 3. Crash: container not running.
  const crashed = alerts.filter((a) => a.metric === 'container_up' && a.observed === 0)
  if (crashed.length) {
    // prefer the deepest crashed service (the others are usually its victims)
    const a = [...crashed].sort((x, y) => graph.depth(y.service) - graph.depth(x.service))[0]
    checks.push(`Container ${a.service} is not running: crash.`)
    return make('crash', a.service, `Container ${a.service} is not running`, 0.9, ev(a))
  }
  checks.push('All containers are running.')

  // 4. CPU saturation.
  const cpu = of('cpu_percent').filter((a) => a.observed > CPU_THRESHOLD || (a.baseline !== null && a.observed - a.baseline >= CPU_DEVIATION))
  if (cpu.length) {
    const a = cpu.reduce((x, y) => (y.observed > x.observed ? y : x))
    checks.push(`CPU on ${a.service} is ${a.observed.toFixed(0)}%: CPU saturation.`)
    return make('cpu_saturation', a.service, `CPU on ${a.service} is at ${a.observed.toFixed(0)}%${a.baseline !== null ? `, normally ${a.baseline.toFixed(0)}%` : ''}`, 0.85, ev(a))
  }
  checks.push('CPU is not saturated.')

  // 5. Memory exhaustion.
  const mem = of('memory_percent').filter((a) => a.observed > MEMORY_THRESHOLD || (a.baseline !== null && a.observed - a.baseline >= MEMORY_DEVIATION))
  if (mem.length) {
    const a = mem.reduce((x, y) => (y.observed > x.observed ? y : x))
    checks.push(`Memory on ${a.service} is ${a.observed.toFixed(0)}%: memory exhaustion.`)
    return make('memory_exhaustion', a.service, `Memory on ${a.service} is at ${a.observed.toFixed(0)}%${a.baseline !== null ? `, normally ${a.baseline.toFixed(0)}%` : ''} and climbing`, 0.85, ev(a))
  }
  checks.push('Memory is not exhausted.')

  // 6. Latency with normal CPU and memory.
  const lat = of('p95_latency_ms')
  if (lat.length) {
    const a = [...lat].sort((x, y) => graph.depth(y.service) - graph.depth(x.service))[0]
    checks.push(`p95 latency on ${a.service} rose to ${a.observed.toFixed(0)} ms with CPU and memory normal: latency.`)
    return make('latency', a.service, `p95 latency on ${a.service} rose to ${a.observed.toFixed(0)} ms with CPU and memory normal`, 0.7, ev(a))
  }

  const a = alerts[0]
  checks.push('No known signature matched.')
  return make('unknown', a.service, `Unrecognized alert signature on ${a.service}`, 0.2, ev(a))
}
