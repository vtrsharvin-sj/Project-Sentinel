/**
 * Pure helpers for "Create your own problem": map an AI-authored scenario onto a fault the demo
 * environment can really inject, describe exactly what will happen, validate the AI's answer,
 * and match a description to a scenario by keywords when the AI is offline. No React, no fetch.
 *
 * The AI never picks a container or a command. Its `fault_type` is only a label that this module
 * turns into one of six allowlisted scenarios. The backend (FaultInjector) re-checks the scenario
 * name and the `sentinel.managed` label before anything is touched.
 */

/** The six faults the FaultInjector can really inject (backend/sentinel/faults.py SCENARIOS). */
export const REAL_FAULTS = ['cpu_hog', 'memory_hog', 'latency', 'crash', 'database_failure', 'bad_deployment'] as const
export type RealFault = (typeof REAL_FAULTS)[number]

/** Fault types the AI author may return (backend/sentinel/sandbox.py FAULTS). */
export const AI_FAULT_TYPES = [
  'cpu_hog',
  'memory_leak',
  'latency',
  'crash',
  'dependency_down',
  'bad_deploy',
  'disk_full',
  'pool_exhaustion',
  'dns_timeout',
  'cache_eviction',
] as const
export type AiFaultType = (typeof AI_FAULT_TYPES)[number]

export const DEMO_SERVICES = ['gateway', 'orders-api', 'postgres', 'redis'] as const
export type DemoService = (typeof DEMO_SERVICES)[number]

export const AI_ACTIONS = ['restart', 'scale', 'rollback', 'isolate'] as const

/** Plain-language names for the AI's fault types and fixes. */
export const AI_FAULT_LABEL: Record<AiFaultType, string> = {
  cpu_hog: 'CPU overload',
  memory_leak: 'Memory leak',
  latency: 'Slow responses',
  crash: 'Crash',
  dependency_down: 'A dependency is down',
  bad_deploy: 'Bad release',
  disk_full: 'Disk full',
  pool_exhaustion: 'Connections used up',
  dns_timeout: 'Name lookups time out',
  cache_eviction: 'Cache losing entries',
}

export const FIX_LABEL: Record<string, string> = {
  restart: 'Restart the service',
  scale: 'Add capacity',
  rollback: 'Roll back the last update',
  isolate: 'Cut the service off',
}

export function severityWord(n: number): string {
  return n >= 5 ? 'Critical' : n === 4 ? 'High' : n === 3 ? 'Medium' : 'Low'
}

/** Plain-language name of each real fault (also the label of its quick-scenario button). */
export const FAULT_LABEL: Record<RealFault, string> = {
  cpu_hog: 'Overload a service',
  memory_hog: 'Leak memory',
  latency: 'Slow responses',
  crash: 'Crash a service',
  database_failure: 'Take the database down',
  bad_deployment: 'Release a bad update',
}

/** Real fault for each AI fault type. Types without a real injector map to the closest one. */
const FAULT_MAP: Record<AiFaultType, { fault: RealFault; exact: boolean }> = {
  cpu_hog: { fault: 'cpu_hog', exact: true },
  memory_leak: { fault: 'memory_hog', exact: true },
  latency: { fault: 'latency', exact: true },
  crash: { fault: 'crash', exact: true },
  dependency_down: { fault: 'database_failure', exact: true },
  bad_deploy: { fault: 'bad_deployment', exact: true },
  // No real injector: the closest real fault is used and the screen says so.
  disk_full: { fault: 'database_failure', exact: false },
  pool_exhaustion: { fault: 'latency', exact: false },
  dns_timeout: { fault: 'latency', exact: false },
  cache_eviction: { fault: 'latency', exact: false },
}

/** Containers that have a fault endpoint (backend HTTP_FAULT_TARGETS). */
const HTTP_TARGETS: readonly string[] = ['orders-api', 'gateway']

export interface FaultMapping {
  /** The AI's own label, kept for display. */
  requestedFault: string
  /** The real scenario that will be injected. */
  fault: RealFault
  /** The demo container that will be changed. */
  target: string
  /** True when the AI's fault type has a real injector of its own. */
  exact: boolean
  /** Honest note when the fault is only the closest real one, otherwise null. */
  note: string | null
  /** Note when the container had to change (the AI named one that cannot be hit this way), else null. */
  targetNote: string | null
}

function defaultTarget(fault: RealFault): string {
  if (fault === 'database_failure') return 'postgres'
  return 'orders-api'
}

/**
 * Map an AI fault type (and the service it named) to a real injectable scenario and container.
 * Unknown types fall back to the mildest real fault (slow responses) with an honest note.
 */
export function mapScenarioToFault(faultType: string, service?: string | null): FaultMapping {
  const known = (AI_FAULT_TYPES as readonly string[]).includes(faultType)
  const entry = known ? FAULT_MAP[faultType as AiFaultType] : { fault: 'latency' as RealFault, exact: false }
  const fault = entry.fault

  let target = defaultTarget(fault)
  let targetNote: string | null = null
  if (fault === 'database_failure' || fault === 'bad_deployment') {
    // These always hit one container: the database, or the orders application.
    if (service && service !== target) targetNote = `The demo can only do this to ${target}, so ${target} will be used instead of ${service}.`
  } else if (service && HTTP_TARGETS.includes(service)) {
    target = service
  } else if (service) {
    targetNote = `${service} cannot be broken this way in the demo, so ${target} will be used instead.`
  }

  const note = entry.exact
    ? null
    : `The demo cannot inject "${faultType.replace(/_/g, ' ')}" itself. The closest real fault we can inject: ${FAULT_LABEL[fault]}.`
  return { requestedFault: faultType, fault, target, exact: entry.exact, note, targetNote }
}

export interface FaultPlan {
  /** What will be changed and where, in one sentence. */
  headline: string
  /** What the operator should expect, in order. */
  steps: string[]
  /** Always true: only containers labelled sentinel.managed are touched. */
  managedOnly: true
  needsApproval: boolean
}

/** Exactly what will be done to which container, shown before anything happens. */
export function describePlan(m: Pick<FaultMapping, 'fault' | 'target'>): FaultPlan {
  const t = m.target
  const what: Record<RealFault, string> = {
    cpu_hog: `Start a CPU-heavy process inside the ${t} container so it uses far more CPU than normal.`,
    memory_hog: `Make the ${t} container hold on to a large block of memory, like a memory leak.`,
    latency: `Add about half a second of delay to every response from the ${t} container.`,
    crash: `Stop the application process in the ${t} container so the service goes down.`,
    database_failure: `Stop the ${t} container, which is the demo database.`,
    bad_deployment: `Replace the running ${t} container with a faulty build of the same application.`,
  }
  const then: Record<RealFault, string> = {
    cpu_hog: 'Sentinel should notice the CPU spike, find the cause and restart the container.',
    memory_hog: 'Sentinel should notice memory climbing, find the cause and restart the container.',
    latency: 'Sentinel should notice the slow responses, find the cause and fix it.',
    crash: `Sentinel should notice that ${t} stopped and bring it back.`,
    database_failure: 'Sentinel should trace the errors back to the database and start it again.',
    bad_deployment: 'Sentinel should link the errors to the new release and propose a rollback. It waits for your approval before rolling back.',
  }
  return {
    headline: what[m.fault],
    steps: [
      what[m.fault],
      then[m.fault],
      'You can watch each step here, and the full story is saved as an incident.',
    ],
    managedOnly: true,
    needsApproval: m.fault === 'bad_deployment',
  }
}

// ---------------------------------------------------------------------------------- AI answer

export interface AuthoredScenario {
  name: string
  narrative: string
  service: DemoService
  fault_type: AiFaultType
  severity: number
  expected_root_cause: string
  plausible_fixes: string[]
}

export const TEXT_LIMITS = { name: 60, narrative: 600, rootCause: 240 } as const

const TAG_RE = /<\/?[A-Za-z!][^<>]{0,300}>/g
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g

/** Plain text only: tags and control characters removed, whitespace collapsed, truncated. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  let text = String(value)
  let prev = ''
  while (prev !== text) {
    prev = text
    text = text.replace(TAG_RE, ' ')
  }
  return text.replace(CONTROL_RE, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
}

const normEnum = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : '')
const normService = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_]+/g, '-') : '')

export type Validated = { ok: true; value: AuthoredScenario } | { ok: false; error: string }

/** Check the AI's JSON again in the browser. Anything outside the allowlists is rejected. */
export function validateAuthored(raw: unknown): Validated {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not an object' }
  const r = raw as Record<string, unknown>
  const fault = normEnum(r.fault_type ?? r.fault)
  if (!(AI_FAULT_TYPES as readonly string[]).includes(fault)) return { ok: false, error: 'unknown fault type' }
  const service = normService(r.service)
  if (!(DEMO_SERVICES as readonly string[]).includes(service)) return { ok: false, error: 'unknown service' }
  const name = cleanText(r.name, TEXT_LIMITS.name)
  const narrative = cleanText(r.narrative, TEXT_LIMITS.narrative)
  const rootCause = cleanText(r.expected_root_cause, TEXT_LIMITS.rootCause)
  if (!name || !narrative || !rootCause) return { ok: false, error: 'missing text' }
  const sev = Number(r.severity)
  if (!Number.isFinite(sev)) return { ok: false, error: 'bad severity' }
  const fixes: string[] = []
  if (Array.isArray(r.plausible_fixes)) {
    for (const f of r.plausible_fixes) {
      const a = normEnum(f)
      if ((AI_ACTIONS as readonly string[]).includes(a) && !fixes.includes(a)) fixes.push(a)
    }
  }
  if (fixes.length === 0) return { ok: false, error: 'no usable fixes' }
  return {
    ok: true,
    value: {
      name,
      narrative,
      service: service as DemoService,
      fault_type: fault as AiFaultType,
      severity: Math.min(5, Math.max(1, Math.round(sev))),
      expected_root_cause: rootCause,
      plausible_fixes: fixes.slice(0, 4),
    },
  }
}

/** The 200-character summary stored in the audit log. The operator's own text is never sent. */
export function auditNote(s: AuthoredScenario, m: FaultMapping, basic = false): string {
  const how = basic ? 'basic matching' : 'AI-authored'
  return cleanText(`${how}: ${s.name}. ${m.requestedFault.replace(/_/g, ' ')} on ${s.service}, injected as ${m.fault} on ${m.target}.`, 200)
}

// ---------------------------------------------------------------------------------- offline matcher

interface Rule {
  fault: AiFaultType
  service?: DemoService
  words: RegExp[]
}

// Same vocabulary as the Lab's offline author. The score is the number of words that match.
const RULES: Rule[] = [
  { fault: 'cpu_hog', words: [/\bcpu\b/, /processor/, /\bspin/, /\bbusy\b/, /100\s?%/, /infinite loop/, /\bhot\b/, /compute/, /runaway/, /overload/] },
  { fault: 'memory_leak', words: [/memory/, /\bleak/, /\boom\b/, /out of memory/, /\bheap\b/, /\bram\b/, /\bgc\b/, /garbage/] },
  { fault: 'latency', words: [/\bslow/, /latency/, /sluggish/, /\blag/, /takes? (?:too )?long/, /response time/, /delay/] },
  { fault: 'crash', words: [/crash/, /\bdies?\b/, /\bdied\b/, /segfault/, /panic/, /\bkilled\b/, /exits?\b/, /not running/, /stopped responding/, /\bdown\b/] },
  {
    fault: 'dependency_down',
    service: 'postgres',
    words: [/(?:database|\bdb\b|postgres|\bsql\b).*\bdown\b/, /database (?:is )?down/, /db (?:is )?down/, /connection refused/, /cannot connect/, /can't connect/, /database.*(?:stopped|unreachable|offline)/, /postgres.*(?:down|stopped|unreachable)/],
  },
  { fault: 'bad_deploy', words: [/deploy/, /release/, /rollout/, /new version/, /\bv\d/, /after (?:the )?(?:update|upgrade|push|merge)/, /\bbug\b/, /regression/, /\bbuild\b/, /bad update/] },
  { fault: 'disk_full', service: 'postgres', words: [/disk/, /storage/, /no space/, /volume (?:is )?full/, /\bfull\b/, /inode/] },
  { fault: 'pool_exhaustion', words: [/\bpool\b/, /too many connections/, /connections? (?:are )?(?:exhausted|used up|leak)/, /max_connections/, /waiting for a (?:free )?connection/] },
  { fault: 'dns_timeout', words: [/\bdns\b/, /resolv/, /name resolution/, /lookup/, /hostname/] },
  { fault: 'cache_eviction', service: 'redis', words: [/cache/, /evict/, /cache miss/, /hit ratio/] },
]

const SERVICE_WORDS: { service: DemoService; words: RegExp[] }[] = [
  { service: 'redis', words: [/redis/, /cache/, /memcache/] },
  { service: 'postgres', words: [/postgres/, /database/, /\bdb\b/, /\bsql\b/] },
  { service: 'gateway', words: [/gateway/, /proxy/, /\bedge\b/, /nginx/, /frontend/, /load balancer/] },
  { service: 'orders-api', words: [/orders?/, /checkout/, /\bapi\b/, /backend/, /payment/, /\bapp\b/] },
]

const SUMMARY: Record<AiFaultType, { label: string; cause: (svc: string) => string; fixes: string[] }> = {
  cpu_hog: { label: 'Runaway CPU use', cause: (s) => `A runaway process is using all the CPU of ${s}.`, fixes: ['restart', 'scale'] },
  memory_leak: { label: 'Memory leak', cause: (s) => `${s} keeps memory it should free and runs out.`, fixes: ['restart', 'rollback'] },
  latency: { label: 'Slow responses', cause: (s) => `${s} answers slowly although its resources look normal.`, fixes: ['restart', 'scale'] },
  crash: { label: 'Service crash', cause: (s) => `The ${s} process crashed.`, fixes: ['restart'] },
  dependency_down: { label: 'Database outage', cause: (s) => `${s} is down, so the services that need it fail.`, fixes: ['restart'] },
  bad_deploy: { label: 'Bad release', cause: (s) => `A faulty release of ${s} went live.`, fixes: ['rollback', 'restart'] },
  disk_full: { label: 'Disk full', cause: (s) => `The storage used by ${s} is full.`, fixes: ['restart'] },
  pool_exhaustion: { label: 'Connections used up', cause: (s) => `${s} ran out of database connections.`, fixes: ['restart', 'scale'] },
  dns_timeout: { label: 'Name lookups time out', cause: (s) => `${s} cannot look up the names of the services it calls.`, fixes: ['restart'] },
  cache_eviction: { label: 'Cache keeps evicting', cause: (s) => `The cache used by ${s} throws entries away, so most lookups miss.`, fixes: ['restart', 'scale'] },
}

export interface MatchResult {
  scenario: AuthoredScenario
  /** True when no keyword matched and a generic slowdown was used. */
  guessed: boolean
}

/**
 * Keyword matcher used when the AI is offline. It maps the description onto the closest scenario
 * with the same vocabulary as the Lab's offline author. Never throws.
 */
export function matchDescription(description: string): MatchResult {
  const text = ` ${description.toLowerCase().replace(/\s+/g, ' ')} `
  let best: { rule: Rule; score: number } | null = null
  for (const rule of RULES) {
    const score = rule.words.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0)
    if (score > 0 && (!best || score > best.score)) best = { rule, score }
  }
  const guessed = best === null
  const rule: Rule = best?.rule ?? { fault: 'latency', words: [] }

  let service: DemoService | null = null
  let top = 0
  for (const sw of SERVICE_WORDS) {
    const n = sw.words.reduce((c, re) => c + (re.test(text) ? 1 : 0), 0)
    if (n > top) {
      top = n
      service = sw.service
    }
  }
  if (rule.fault === 'cache_eviction') service = 'redis'
  if (rule.fault === 'dependency_down') service = 'postgres'
  if (rule.fault === 'disk_full' && service !== 'orders-api' && service !== 'redis') service = 'postgres'
  const chosen: DemoService = service ?? rule.service ?? 'orders-api'

  let severity = 3
  if (/critical|outage|severe|all users|everything|completely|total|major/.test(text)) severity = 5
  else if (/bad|serious|many users|badly|really/.test(text)) severity = 4
  else if (/minor|slight|small|a little|somewhat|mild/.test(text)) severity = 2

  const info = SUMMARY[rule.fault]
  const short = cleanText(description, 80)
  const scenario: AuthoredScenario = {
    name: guessed ? 'Unclassified slowdown' : `${info.label} on ${chosen}`,
    narrative: guessed
      ? `No known problem matched your words, so a generic slowdown of ${chosen} is used. You wrote: "${short}".`
      : `${info.cause(chosen)} Matched by keywords from what you wrote: "${short}".`,
    service: chosen,
    fault_type: rule.fault,
    severity,
    expected_root_cause: info.cause(chosen),
    plausible_fixes: info.fixes,
  }
  return { scenario, guessed }
}

/** Sample sentences shown under the text box. */
export const SAMPLE_PROBLEMS = [
  'My checkout service leaks memory after the 3 pm release',
  'The database server went down and orders cannot be saved',
  'Every page on the shop got very slow after lunch',
] as const

export const DESCRIPTION_MIN = 3
export const DESCRIPTION_MAX = 500
