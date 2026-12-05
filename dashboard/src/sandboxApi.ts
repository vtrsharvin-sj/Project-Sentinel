import { DESCRIPTION_MAX, DESCRIPTION_MIN, matchDescription, validateAuthored } from './scenarioMap'
import type { AuthoredScenario } from './scenarioMap'

/**
 * Client of the AI scenario author, `POST /api/sandbox/author` (backend/sentinel/sandbox.py).
 * The dashboard calls it through its own nginx, so it is same-origin and never holds an API key
 * or a model name. The endpoint is public (rate limited per client address), so no token is sent.
 *
 * Contract: `{description}` (3 to 500 characters) -> the scenario object itself on success, or
 * `{error, fallback: true}` with 400/413/415 (request declined), 429 + Retry-After (rate limit),
 * or 5xx (sandbox unavailable).
 */
export const AUTHOR_PATH = '/api/sandbox/author'
export const AUTHOR_TIMEOUT_MS = 30_000
const BODY_MAX_CHARS = 20_000

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

export type AuthorResult =
  /** The AI wrote the scenario and it passed the checks. */
  | { kind: 'ai'; scenario: AuthoredScenario }
  /** The AI was not available, so keyword matching built the scenario. */
  | { kind: 'basic'; scenario: AuthoredScenario; guessed: boolean; why: 'unavailable' | 'invalid' | 'offline' }
  /** Too many requests: try again after `retryAfter` seconds (null when unknown). */
  | { kind: 'rate_limited'; retryAfter: number | null }
  /** The request was declined (too short or too long, or the text was not accepted). */
  | { kind: 'declined'; message: string }

export function cleanDescription(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX)
}

/** Seconds from a Retry-After header, or null. Capped at one hour. */
export function parseRetryAfter(value: string | null | undefined): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 3600) : null
}

/** Basic matching result, used whenever the AI is not available. */
export function basicResult(description: string, why: 'unavailable' | 'invalid' | 'offline'): AuthorResult {
  const m = matchDescription(description)
  return { kind: 'basic', scenario: m.scenario, guessed: m.guessed, why }
}

/** Free text -> a validated scenario. Never throws and never returns anything outside the allowlists. */
export async function authorScenario(
  description: string,
  opts: { fetcher?: Fetcher; timeoutMs?: number } = {},
): Promise<AuthorResult> {
  const text = cleanDescription(description)
  if (text.length < DESCRIPTION_MIN) return { kind: 'declined', message: 'Describe the problem in at least a few words.' }

  const fetcher: Fetcher = opts.fetcher ?? ((i, o) => fetch(i, o))
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? AUTHOR_TIMEOUT_MS)
  try {
    const res = await fetcher(AUTHOR_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ description: text }),
      signal: ctrl.signal,
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (res.status === 429) return { kind: 'rate_limited', retryAfter: parseRetryAfter(res.headers.get('Retry-After')) }
    if (res.status === 400 || res.status === 413 || res.status === 415) {
      return {
        kind: 'declined',
        message: 'The AI could not use that description. Try again with different words, in one or two plain sentences.',
      }
    }
    if (!res.ok) return basicResult(text, 'unavailable')
    const raw = await res.text()
    if (raw.length > BODY_MAX_CHARS) return basicResult(text, 'invalid')
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return basicResult(text, 'invalid')
    }
    if (typeof body === 'object' && body !== null && (body as { fallback?: unknown }).fallback === true) {
      return basicResult(text, 'unavailable')
    }
    const v = validateAuthored(body)
    if (!v.ok) return basicResult(text, 'invalid')
    return { kind: 'ai', scenario: v.value }
  } catch {
    return basicResult(text, 'offline')
  } finally {
    clearTimeout(timer)
  }
}
