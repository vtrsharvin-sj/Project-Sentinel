import { defaultFault } from './faults'
import { clamp } from './rng'
import type { AiAnalysis } from './record'
import {
  ACTIONS,
  CATEGORIES,
  FAULT_TYPES,
  RAMPS,
  SERVICES,
  type ActionType,
  type Category,
  type FaultType,
  type MetricName,
  type Ramp,
  type Scenario,
  type ServiceName,
} from './types'

/**
 * Strict client-side validation of everything that comes back from the AI proxy.
 * The response is never trusted: enums must match the allowlists, numbers are clamped, text is
 * stripped of markup and control characters, secrets are redacted, and anything unknown is dropped.
 * The limits mirror backend/sentinel/sandbox.py (ScenarioOut and AnalysisOut).
 */
export const LIMITS = {
  name: 60,
  narrative: 600,
  rootCause: 240,
  logLine: 160,
  logLines: 6,
  analysisRootCause: 300,
  reasoning: 800,
  whyNotReason: 200,
  whyNot: 3,
  evidence: 8,
  multiplierMax: 20,
  onsetMax: 300,
  /** Largest response body (characters of JSON) the Lab will look at. */
  bodyMax: 40_000,
} as const

/** Metric names an AI scenario may scale (the sandbox contract minus restart_count and health_ok). */
export const SYMPTOM_METRICS: readonly MetricName[] = [
  'cpu_percent',
  'memory_percent',
  'p95_latency_ms',
  'error_rate',
  'request_rate',
  'container_up',
  'disk_percent',
  'pool_used_percent',
  'cache_hit_ratio',
]
const KNOWN_API_METRICS = new Set<string>([...SYMPTOM_METRICS, 'restart_count'])

const TAG_RE = /<\/?[A-Za-z!][^<>]{0,300}>/g
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g
const THINK_RE = /<think>[\s\S]*?<\/think>/gi
const SECRET_RES: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*\S+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bnvapi-[A-Za-z0-9_-]{8,}/g,
  /\bpt_(?:live|test)_[A-Za-z0-9]{6,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@\S+/gi,
  /\b[A-Za-z0-9_-]{40,}\b/g,
]

export function stripMarkup(text: string): string {
  let s = text.replace(THINK_RE, '')
  let prev: string | null = null
  while (prev !== s) {
    prev = s
    s = s.replace(TAG_RE, ' ')
  }
  return s.replace(/</g, '\u2039').replace(/>/g, '\u203a')
}

export function redactSecrets(text: string): string {
  let s = text
  for (const re of SECRET_RES) s = s.replace(re, '[REDACTED]')
  return s
}

/** Clean one text value, or null when it is not text. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  const s = redactSecrets(stripMarkup(String(value)).replace(CONTROL_RE, ' '))
  return s.replace(/\s+/g, ' ').trim().slice(0, max)
}

const normEnum = (v: unknown): string | null => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : null)
const normService = (v: unknown): ServiceName | null => {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase().replace(/[\s_]+/g, '-')
  return (SERVICES as readonly string[]).includes(s) ? (s as ServiceName) : null
}

function num(v: unknown): number | null {
  if (typeof v === 'boolean') return null
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && !Number.isNaN(n) ? n : null
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)

export type Validation<T> = { ok: true; value: T } | { ok: false; error: string }

// ------------------------------------------------------------------------------------ scenario
export interface ScenarioSpec {
  name: string
  narrative: string
  service: ServiceName
  fault_type: FaultType
  severity: number
  onset_seconds: number
  ramp: Ramp
  symptoms: { metric_multipliers: Partial<Record<MetricName, number>>; log_lines: string[] }
  expected_root_cause: string
  plausible_fixes: ActionType[]
}

export function validateScenarioSpec(raw: unknown): Validation<ScenarioSpec> {
  if (!isPlainObject(raw)) return { ok: false, error: 'The answer was not a JSON object.' }
  const name = cleanText(raw.name, LIMITS.name)
  const narrative = cleanText(raw.narrative, LIMITS.narrative)
  const expected = cleanText(raw.expected_root_cause, LIMITS.rootCause)
  if (!name) return { ok: false, error: 'The scenario has no name.' }
  if (!narrative) return { ok: false, error: 'The scenario has no description.' }
  if (!expected) return { ok: false, error: 'The scenario has no expected root cause.' }

  const service = normService(raw.service)
  if (!service) return { ok: false, error: 'The scenario names an unknown service.' }
  const faultRaw = normEnum(raw.fault_type ?? raw.fault)
  if (!faultRaw || !(FAULT_TYPES as readonly string[]).includes(faultRaw)) return { ok: false, error: 'The scenario names an unknown fault type.' }
  const ramp = normEnum(raw.ramp)
  if (!ramp || !(RAMPS as readonly string[]).includes(ramp)) return { ok: false, error: 'The scenario has an unknown ramp.' }
  const sev = num(raw.severity)
  const onset = num(raw.onset_seconds)
  if (sev === null || onset === null) return { ok: false, error: 'The scenario has a non-numeric severity or onset.' }

  const symRaw = isPlainObject(raw.symptoms) ? raw.symptoms : {}
  const multipliers: Partial<Record<MetricName, number>> = {}
  if (isPlainObject(symRaw.metric_multipliers)) {
    for (const [k, v] of Object.entries(symRaw.metric_multipliers)) {
      const key = normEnum(k)
      const n = num(v)
      if (!key || n === null || !KNOWN_API_METRICS.has(key) || key === 'restart_count') continue
      multipliers[key as MetricName] = Math.round(clamp(n, 0, LIMITS.multiplierMax) * 1000) / 1000
    }
  }
  const lines: string[] = []
  if (Array.isArray(symRaw.log_lines)) {
    for (const item of symRaw.log_lines) {
      const line = cleanText(item, LIMITS.logLine)
      if (line) lines.push(line)
      if (lines.length >= LIMITS.logLines) break
    }
  }

  const fixes: ActionType[] = []
  if (Array.isArray(raw.plausible_fixes)) {
    for (const item of raw.plausible_fixes) {
      const a = normEnum(item)
      if (a && (ACTIONS as readonly string[]).includes(a) && !fixes.includes(a as ActionType)) fixes.push(a as ActionType)
    }
  }
  if (fixes.length === 0) return { ok: false, error: 'The scenario lists no allowed fix.' }

  return {
    ok: true,
    value: {
      name,
      narrative,
      service,
      fault_type: faultRaw as FaultType,
      severity: Math.round(clamp(sev, 1, 5)),
      onset_seconds: Math.round(clamp(onset, 0, LIMITS.onsetMax)),
      ramp: ramp as Ramp,
      symptoms: { metric_multipliers: multipliers, log_lines: lines },
      expected_root_cause: expected,
      plausible_fixes: fixes,
    },
  }
}

/** Seconds of lead time kept when a scenario is compiled, so a run stays watchable. */
export const MAX_COMPILED_ONSET = 60

function hash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

/** Turn a validated spec into a simulator scenario (a fault with onset, ramp and log lines). */
export function compileScenario(spec: ScenarioSpec, source: 'custom-ai' | 'custom-offline'): Scenario {
  const base = defaultFault(spec.fault_type)
  return {
    id: `custom-${hash(spec.name + spec.narrative + spec.service + spec.fault_type)}`,
    name: spec.name,
    narrative: spec.narrative,
    source,
    fault: {
      ...base,
      type: spec.fault_type,
      service: spec.service,
      severity: spec.severity,
      ramp: spec.ramp,
      onsetSeconds: Math.min(spec.onset_seconds, MAX_COMPILED_ONSET),
      logLines: spec.symptoms.log_lines,
      multipliers: spec.symptoms.metric_multipliers,
    },
    load: 'wave',
    expectedRootCause: spec.expected_root_cause,
    plausibleFixes: spec.plausible_fixes,
    expectation: 'recovers',
  }
}

// ------------------------------------------------------------------------------------ analysis
export interface AnalysisContext {
  snapshotCount: number
  logCount: number
}

export function validateAnalysis(raw: unknown, ctx: AnalysisContext): Validation<AiAnalysis> {
  if (!isPlainObject(raw)) return { ok: false, error: 'The answer was not a JSON object.' }
  const rootCause = cleanText(raw.root_cause, LIMITS.analysisRootCause)
  if (!rootCause) return { ok: false, error: 'The analysis has no root cause.' }
  const cat = normEnum(raw.category)
  if (!cat || !(CATEGORIES as readonly string[]).includes(cat)) return { ok: false, error: 'The analysis names an unknown category.' }
  const service = normService(raw.service)
  if (!service) return { ok: false, error: 'The analysis names an unknown service.' }
  const action = normEnum(raw.recommended_action)
  if (!action || !(ACTIONS as readonly string[]).includes(action)) return { ok: false, error: 'The analysis recommends an action that is not allowed.' }
  const conf = num(raw.confidence)
  if (conf === null) return { ok: false, error: 'The analysis has no confidence.' }
  let confidence = clamp(conf, 0, 100)
  if (confidence > 1) confidence /= 100
  confidence = Math.round(confidence * 1000) / 1000

  const evidence: string[] = []
  if (Array.isArray(raw.evidence)) {
    for (const item of raw.evidence) {
      const ref = typeof item === 'string' || typeof item === 'number' ? String(item).trim().toLowerCase() : ''
      const m = /^([sl])(\d{1,3})$/.exec(ref)
      if (!m) continue
      const idx = Number(m[2])
      const limit = m[1] === 's' ? ctx.snapshotCount : ctx.logCount
      if (idx < limit && !evidence.includes(ref)) evidence.push(ref)
      if (evidence.length >= LIMITS.evidence) break
    }
  }
  // an answer that cites nothing verifiable is low confidence (same rule as the proxy)
  if (evidence.length === 0) confidence = Math.min(confidence, 0.3)

  const reasoning = cleanText(raw.reasoning, LIMITS.reasoning) ?? ''
  const whyNot: AiAnalysis['why_not'] = []
  const list: unknown[] = Array.isArray(raw.why_not)
    ? raw.why_not
    : isPlainObject(raw.why_not)
      ? Object.entries(raw.why_not).map(([k, v]) => ({ action: k, reason: v }))
      : []
  for (const item of list) {
    if (!isPlainObject(item)) continue
    const a = normEnum(item.action)
    const reason = cleanText(item.reason, LIMITS.whyNotReason)
    if (!a || !(ACTIONS as readonly string[]).includes(a) || a === action || !reason) continue
    if (whyNot.some((w) => w.action === a)) continue
    whyNot.push({ action: a as ActionType, reason })
    if (whyNot.length >= LIMITS.whyNot) break
  }
  return {
    ok: true,
    value: {
      root_cause: rootCause,
      category: cat as Category,
      service,
      confidence,
      evidence,
      recommended_action: action as ActionType,
      reasoning,
      why_not: whyNot,
    },
  }
}
