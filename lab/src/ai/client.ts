import { authorOffline } from '../engine/offline'
import type { AiAnalysis } from '../engine/record'
import { LIMITS, compileScenario, validateAnalysis, validateScenarioSpec, type ScenarioSpec } from '../engine/schema'
import type { AnalyzePayload } from '../engine/aiPayload'
import type { Scenario } from '../engine/types'

/**
 * Client of the public sandbox proxy (backend/sentinel/sandbox.py). The Lab never holds an API key
 * or a model name: the proxy does. Every call has an offline fallback, and every answer is
 * validated again here before it is used.
 *
 * Contract:
 *   POST {API}/api/sandbox/author   {description}                 -> scenario object (returned directly)
 *   POST {API}/api/sandbox/analyze  {scenario, snapshots, logs}   -> analysis object (evidence ids s<i>, l<i>)
 *   GET  {API}/api/sandbox/status                                -> {available, mode, limits}
 *   failures                                                     -> {error, fallback: true}
 */
export const DEFAULT_SANDBOX_API = 'https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech'

export function sandboxBase(): string {
  const fromEnv = (import.meta.env?.VITE_SANDBOX_API as string | undefined)?.trim()
  return (fromEnv || DEFAULT_SANDBOX_API).replace(/\/+$/, '')
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

export type FailReason = 'rate_limit' | 'offline' | 'invalid' | 'unavailable' | 'too_large'

export type AiResult<T> = { ok: true; data: T } | { ok: false; reason: FailReason; message: string; retryAfter?: number }

export const AUTHOR_TIMEOUT_MS = 40_000
export const ANALYZE_TIMEOUT_MS = 30_000
export const STATUS_TIMEOUT_MS = 6_000

interface CallOptions {
  fetcher?: Fetcher
  base?: string
  timeoutMs?: number
}

async function call(path: string, init: RequestInit, opts: CallOptions, timeoutMs: number): Promise<AiResult<unknown>> {
  const fetcher: Fetcher = opts.fetcher ?? ((i, o) => fetch(i, o))
  const base = (opts.base ?? sandboxBase()).replace(/\/+$/, '')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? timeoutMs)
  try {
    const res = await fetcher(`${base}${path}`, { ...init, signal: ctrl.signal, credentials: 'omit', cache: 'no-store' })
    if (res.status === 429) {
      const ra = Number(res.headers.get('Retry-After'))
      const retryAfter = Number.isFinite(ra) && ra > 0 ? Math.min(Math.ceil(ra), 3600) : undefined
      return {
        ok: false,
        reason: 'rate_limit',
        retryAfter,
        message: `The AI is rate limited to keep the demo free${retryAfter ? `. Try again in about ${retryAfter} s` : '. Try again in a minute'}. The built-in offline engine takes over meanwhile.`,
      }
    }
    if (res.status === 413) return { ok: false, reason: 'too_large', message: 'The request was too large for the AI. Using the offline engine.' }
    const text = await res.text()
    if (text.length > LIMITS.bodyMax) return { ok: false, reason: 'invalid', message: 'The AI answer was larger than expected and was ignored.' }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, reason: res.ok ? 'invalid' : 'unavailable', message: 'The AI did not return usable JSON. Using the offline engine.' }
    }
    if (!res.ok) {
      return { ok: false, reason: 'unavailable', message: 'The AI sandbox is not available right now. Using the offline engine.' }
    }
    if (typeof body === 'object' && body !== null && (body as { fallback?: unknown }).fallback === true) {
      return { ok: false, reason: 'unavailable', message: 'The AI could not answer this time. Using the offline engine.' }
    }
    return { ok: true, data: body }
  } catch {
    return { ok: false, reason: 'offline', message: 'Could not reach the AI service. You are in offline mode: everything still works with the built-in engine.' }
  } finally {
    clearTimeout(timer)
  }
}

export interface SandboxStatus {
  available: boolean
  mode: 'ai' | 'offline'
}

export async function fetchStatus(opts: CallOptions = {}): Promise<SandboxStatus> {
  const r = await call('/api/sandbox/status', { method: 'GET' }, opts, STATUS_TIMEOUT_MS)
  if (!r.ok || typeof r.data !== 'object' || r.data === null) return { available: false, mode: 'offline' }
  const d = r.data as { available?: unknown }
  const available = d.available === true
  return { available, mode: available ? 'ai' : 'offline' }
}

export interface AuthorOutcome {
  scenario: Scenario
  spec: ScenarioSpec
  source: 'ai' | 'offline'
  /** Why the offline author was used (shown to the user), when it was. */
  notice?: string
  rateLimited?: boolean
  /** True when the offline author could not match any keyword. */
  guessed?: boolean
}

export const DESCRIPTION_MIN = 3
export const DESCRIPTION_MAX = 500

/** Free text -> validated, compiled scenario. Never throws; falls back to the offline author. */
export async function createScenario(description: string, opts: CallOptions = {}): Promise<AuthorOutcome> {
  const text = description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX)
  const offline = (notice?: string, rateLimited = false): AuthorOutcome => {
    const o = authorOffline(text)
    return { scenario: compileScenario(o.spec, 'custom-offline'), spec: o.spec, source: 'offline', notice, rateLimited, guessed: o.guessed }
  }
  if (text.length < DESCRIPTION_MIN) return offline('Describe the problem in at least a few words.')
  const r = await call(
    '/api/sandbox/author',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description: text }) },
    opts,
    AUTHOR_TIMEOUT_MS,
  )
  if (!r.ok) return offline(r.message, r.reason === 'rate_limit')
  const v = validateScenarioSpec(r.data)
  if (!v.ok) return offline(`The AI answer did not pass the Lab's safety check (${v.error}) so it was not used. The offline author built this instead.`)
  return { scenario: compileScenario(v.value, 'custom-ai'), spec: v.value, source: 'ai' }
}

export interface AnalyzeOutcome {
  analysis: AiAnalysis | null
  source: 'ai' | 'offline'
  notice?: string
  rateLimited?: boolean
}

/** Ask the AI to diagnose. On any failure, returns `analysis: null` and the caller shows the rule-based explainer. */
export async function analyzeIncident(payload: AnalyzePayload, opts: CallOptions = {}): Promise<AnalyzeOutcome> {
  const r = await call(
    '/api/sandbox/analyze',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    opts,
    ANALYZE_TIMEOUT_MS,
  )
  if (!r.ok) return { analysis: null, source: 'offline', notice: r.message, rateLimited: r.reason === 'rate_limit' }
  const v = validateAnalysis(r.data, { snapshotCount: payload.snapshots.length, logCount: payload.logs.length })
  if (!v.ok) return { analysis: null, source: 'offline', notice: `The AI answer did not pass the Lab's safety check (${v.error}) so it was not used.` }
  return { analysis: v.value, source: 'ai' }
}
