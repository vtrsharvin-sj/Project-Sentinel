import { analyze, CATEGORY_OF, escalationOrder, type RootCauseResult } from './analyzer'
import { FAULT_LIBRARY } from './faults'
import type { AiAnalysis } from './record'
import { LIMITS, cleanText, validateScenarioSpec, type ScenarioSpec } from './schema'
import { ACTIONS, type ActionType, type FaultType, type ServiceName } from './types'
import type { Alert } from './detector'
import type { SimEvent } from './types'

/**
 * Offline fallbacks: a keyword-based scenario author (used when the AI is unreachable or its answer
 * fails validation) and a rule-based explainer shaped like the AI analysis.
 */

interface Rule {
  fault: FaultType
  words: RegExp[]
  service?: ServiceName
  ramp?: 'sudden' | 'gradual'
}

// Order matters only for ties; the score is the number of matching words.
const RULES: Rule[] = [
  { fault: 'cpu_hog', words: [/\bcpu\b/, /processor/, /\bspin/, /\bbusy\b/, /100\s?%/, /infinite loop/, /\bhot\b/, /compute/, /runaway/] },
  { fault: 'memory_leak', words: [/memory/, /\bleak/, /\boom\b/, /out of memory/, /\bheap\b/, /\bram\b/, /\bgc\b/, /garbage/], ramp: 'gradual' },
  { fault: 'latency', words: [/\bslow/, /latency/, /sluggish/, /\blag/, /takes? (?:too )?long/, /response time/, /delay/] },
  { fault: 'crash', words: [/crash/, /\bdies?\b/, /\bdied\b/, /segfault/, /panic/, /\bkilled\b/, /exits?\b/, /not running/, /stopped responding/] },
  { fault: 'dependency_down', words: [/database (?:is )?down/, /db (?:is )?down/, /connection refused/, /cannot connect/, /can't connect/, /database.*(?:stopped|unreachable)/, /postgres.*(?:down|stopped|unreachable)/], service: 'postgres' },
  { fault: 'bad_deploy', words: [/deploy/, /release/, /rollout/, /new version/, /\bv\d/, /after (?:the )?(?:update|upgrade|push|merge)/, /\bbug\b/, /regression/, /\bbuild\b/] },
  { fault: 'disk_full', words: [/disk/, /storage/, /no space/, /volume (?:is )?full/, /\bfull\b/, /inode/], service: 'postgres', ramp: 'gradual' },
  { fault: 'pool_exhaustion', words: [/\bpool\b/, /too many connections/, /connections? (?:are )?(?:exhausted|used up|leak)/, /max_connections/, /waiting for a (?:free )?connection/] },
  { fault: 'dns_timeout', words: [/\bdns\b/, /resolv/, /name resolution/, /lookup/, /hostname/] },
  { fault: 'cache_eviction', words: [/cache/, /evict/, /cache miss/, /hit ratio/, /redis (?:is )?(?:full|out of memory)/], service: 'redis', ramp: 'gradual' },
]

const SERVICE_WORDS: { service: ServiceName; words: RegExp[] }[] = [
  { service: 'redis', words: [/redis/, /cache/, /memcache/] },
  { service: 'postgres', words: [/postgres/, /database/, /\bdb\b/, /\bsql\b/] },
  { service: 'gateway', words: [/gateway/, /proxy/, /\bedge\b/, /nginx/, /frontend/, /load balancer/] },
  { service: 'orders-api', words: [/orders?/, /checkout/, /\bapi\b/, /backend/, /payment/, /\bapp\b/] },
]

export interface OfflineAuthor {
  spec: ScenarioSpec
  /** True when no keyword matched and a generic slowdown was used. */
  guessed: boolean
}

export function authorOffline(description: string): OfflineAuthor {
  const text = ` ${description.toLowerCase().replace(/\s+/g, ' ')} `
  let best: { rule: Rule; score: number } | null = null
  for (const rule of RULES) {
    const score = rule.words.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0)
    if (score > 0 && (!best || score > best.score)) best = { rule, score }
  }
  const guessed = best === null
  const rule: Rule = best?.rule ?? { fault: 'latency', words: [] }
  const def = FAULT_LIBRARY[rule.fault]

  // a service the text names explicitly beats the fault's usual service
  let service: ServiceName | null = null
  let top = 0
  for (const sw of SERVICE_WORDS) {
    const n = sw.words.reduce((c, re) => c + (re.test(text) ? 1 : 0), 0)
    if (n > top) {
      top = n
      service = sw.service
    }
  }
  if (rule.fault === 'cache_eviction') service = 'redis'
  if (rule.fault === 'disk_full' && service !== 'redis' && service !== 'orders-api') service = 'postgres'
  if (rule.fault === 'dependency_down' && service !== 'redis') service = 'postgres'
  const chosen: ServiceName = service ?? rule.service ?? def.defaultService

  let severity = 3
  if (/critical|outage|severe|all users|everything|completely|total|major/.test(text)) severity = 5
  else if (/bad|serious|many users|badly|really/.test(text)) severity = 4
  else if (/minor|slight|small|a little|somewhat|mild/.test(text)) severity = 2
  const ramp = /gradual|slowly|creeping|over time|over hours|keeps? (?:growing|climbing)/.test(text)
    ? 'gradual'
    : /sudden|instantly|immediately|all at once|right after/.test(text)
      ? 'sudden'
      : (rule.ramp ?? def.defaultRamp)

  const shortDesc = cleanText(description, 80) || def.label
  const name = guessed ? 'Unclassified slowdown' : `${def.label} on ${chosen}`
  const narrative = guessed
    ? `The offline author could not match your description to a known failure, so it generates a generic slowdown of ${chosen}. Your words: "${shortDesc}".`
    : `${def.summary} Lab data generated for ${chosen}, from your description: "${shortDesc}".`
  const fixes = (Object.keys(def.remedies) as ActionType[]).filter((a) => (ACTIONS as readonly string[]).includes(a))

  const v = validateScenarioSpec({
    name: name.slice(0, LIMITS.name),
    narrative,
    service: chosen,
    fault_type: rule.fault,
    severity,
    onset_seconds: 8,
    ramp,
    symptoms: { metric_multipliers: {}, log_lines: def.logs.slice(0, 4).map((l) => l.replace(/\{svc\}/g, chosen).replace(/\{port\}/g, '0')) },
    expected_root_cause: `${def.summary.replace(/\.$/, '')} (${chosen}).`.slice(0, LIMITS.rootCause),
    plausible_fixes: fixes.length ? fixes : ['restart'],
  })
  if (!v.ok) {
    // cannot happen with the fixed inputs above, but never throw in the UI path
    throw new Error(`offline author produced an invalid scenario: ${v.error}`)
  }
  return { spec: v.value, guessed }
}

const WHY_NOT: Record<ActionType, string> = {
  restart: 'A restart clears transient faults only; the signature points to something that survives a restart.',
  scale: 'Scaling out spreads load but does not repair a fault inside one instance, and not every service can scale.',
  rollback: 'No release event is tied to the first symptoms, so reverting a version is not justified.',
  isolate: 'Cutting a service off causes an outage for its dependents; it is a last resort that needs approval.',
}

/** Rule-based explainer in the shape of the AI analysis (used as the offline fallback). */
export function analysisFromRules(result: RootCauseResult, alerts: Alert[], index: { snapshots: { t: number; service: ServiceName }[]; logService: ServiceName[] }): AiAnalysis {
  const service: ServiceName = result.service === 'unknown' ? (alerts[0]?.service ?? 'orders-api') : result.service
  const evidence: string[] = []
  const firstAlertT = Math.min(...alerts.map((a) => a.firstT), Infinity)
  const idx = index.snapshots.findIndex((s) => s.service === service && s.t >= firstAlertT)
  if (idx >= 0) evidence.push(`s${idx}`)
  const lg = index.logService.findIndex((s) => s === service)
  if (lg >= 0) evidence.push(`l${lg}`)
  const order = escalationOrder(result.ruleCategory)
  const rec = result.recommendedAction
  const whyNot: AiAnalysis['why_not'] = ACTIONS.filter((a) => a !== rec)
    .slice(0, 3)
    .map((a) => ({ action: a, reason: order.includes(a) ? `${a} is next in the escalation order if "${rec}" does not fix it.` : WHY_NOT[a] }))
  return {
    root_cause: result.rootCause.slice(0, LIMITS.analysisRootCause),
    category: CATEGORY_OF[result.ruleCategory],
    service,
    confidence: result.confidence,
    evidence,
    recommended_action: rec,
    reasoning: result.checks.join(' ').slice(0, LIMITS.reasoning),
    why_not: whyNot,
  }
}

/** Convenience: analyse alerts with the rules and shape the result like an AI analysis. */
export function explainOffline(alerts: Alert[], events: SimEvent[], index: Parameters<typeof analysisFromRules>[2]): { analysis: AiAnalysis; rules: RootCauseResult } {
  const rules = analyze({ alerts, events })
  return { analysis: analysisFromRules(rules, alerts, index), rules }
}
