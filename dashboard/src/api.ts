import type { Approval, Health, Incident, SentinelConfig, Service } from './types'

export const API_BASE = '/api'

export class ApiError extends Error {
  status: number
  body: unknown
  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

type TokenProvider = () => Promise<string | null | undefined>
let tokenProvider: TokenProvider = async () => null
const unauthorizedHandlers = new Set<() => void>()

/** Wire Clerk's getToken() in once the session is available. */
export function setTokenProvider(fn: TokenProvider): void {
  tokenProvider = fn
}

export async function getAuthToken(): Promise<string | null> {
  try {
    return (await tokenProvider()) ?? null
  } catch {
    return null
  }
}

export function onUnauthorized(fn: () => void): () => void {
  unauthorizedHandlers.add(fn)
  return () => unauthorizedHandlers.delete(fn)
}

export interface RequestOptions {
  method?: string
  body?: unknown
  query?: Record<string, string | number | boolean | undefined | null>
  signal?: AbortSignal
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  let url = API_BASE + path
  if (query) {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
    }
    const s = qs.toString()
    if (s) url += '?' + s
  }
  return url
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const token = await getAuthToken()
  if (token) headers.Authorization = `Bearer ${token}`
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'

  let res: Response
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    })
  } catch (e) {
    throw new ApiError(0, e instanceof Error ? e.message : 'Network error')
  }

  const text = await res.text()
  let data: unknown = undefined
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }

  if (!res.ok) {
    if (res.status === 401) unauthorizedHandlers.forEach((h) => h())
    const detail =
      data && typeof data === 'object' && 'detail' in data ? String((data as any).detail) : res.statusText
    const message =
      res.status === 401
        ? 'Not authenticated. Sign in again.'
        : res.status === 403
          ? 'You are not allowed to perform this action.'
          : detail || `Request failed (${res.status})`
    throw new ApiError(res.status, message, data)
  }
  return data as T
}

export const api = {
  health: () => request<Health>('/health'),
  services: () => request<Service[]>('/services'),
  incidents: () => request<Incident[]>('/incidents'),
  incident: (id: string | number) => request<Incident>(`/incidents/${id}`),
  approvals: () => request<Approval[]>('/approvals'),
  config: () => request<SentinelConfig>('/config'),
  graph: () => request<unknown>('/graph'),
  evidence: (id: string) => request<Record<string, unknown>>(`/evidence/${encodeURIComponent(id)}`),
  audit: (q?: { incident?: string | number; type?: string }) => request<unknown[]>('/audit', { query: q }),
  metrics: (q: { service: string; metric: string; window: string }) => request<unknown>('/metrics', { query: q }),
  ackIncident: (id: string | number) => request<unknown>(`/incidents/${id}/ack`, { method: 'POST' }),
  approve: (id: string | number) => request<unknown>(`/approvals/${id}/approve`, { method: 'POST' }),
  reject: (id: string | number, reason?: string) =>
    request<unknown>(`/approvals/${id}/reject`, { method: 'POST', body: { reason } }),
  slo: () => request<any>('/slo'),
  resilience: () => request<any>('/resilience'),
  value: () => request<any>('/value'),
  summary: () => request<any>('/summary'),
  runbooks: () => request<any[]>('/runbooks'),
  copilotAsk: (question: string) => request<any>('/copilot/ask', { method: 'POST', body: { question } }),
  demoRun: (scenario: string) => request<any>('/demo/run', { method: 'POST', body: { scenario } }),
  demoStatus: () => request<any>('/demo/status'),
  resetFaults: () => request<unknown>('/faults/reset', { method: 'POST' }),
  /**
   * Inject one allowlisted fault into the demo containers. `source: 'ai'` and a short `note`
   * (at most 200 characters, never the operator's prompt) are recorded in the audit log.
   */
  injectFault: (body: { scenario: string; target?: string; source?: 'manual' | 'ai'; note?: string }) =>
    request<{ scenario: string; target: string; source?: string }>('/faults', { method: 'POST', body }),
  approvalImpact: (id: string | number) => request<any>(`/approvals/${id}/impact`),
  setDryRun: (enabled: boolean) => request<unknown>('/config/dry-run', { method: 'PUT', body: { enabled } }),
}

