import { describe, expect, it } from 'vitest'
import { SentinelAgent } from '../engine/agent'
import { buildAnalyzePayload } from '../engine/aiPayload'
import { getScenario } from '../engine/scenarios'
import type { Scenario } from '../engine/types'
import { DEFAULT_SANDBOX_API, analyzeIncident, createScenario, fetchStatus, sandboxBase, type Fetcher } from './client'

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

const goodScenario = {
  name: 'Checkout leaks memory',
  narrative: 'Memory climbs after the deploy.',
  service: 'orders-api',
  fault_type: 'memory_leak',
  severity: 4,
  onset_seconds: 12,
  ramp: 'gradual',
  symptoms: { metric_multipliers: { memory_percent: 1.7 }, log_lines: ['heap usage 80%'] },
  expected_root_cause: 'Leak in the latest release.',
  plausible_fixes: ['rollback', 'restart'],
}

describe('AI client: contract with the sandbox proxy', () => {
  it('defaults to the public Instabox URL and never needs a key', () => {
    expect(DEFAULT_SANDBOX_API).toBe('https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech')
    expect(sandboxBase()).toBe(DEFAULT_SANDBOX_API)
  })

  it('author: POSTs {description} as JSON to /api/sandbox/author and compiles the returned scenario object', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetcher: Fetcher = async (url, init) => {
      calls.push({ url, init })
      return json(goodScenario)
    }
    const out = await createScenario('my checkout service leaks memory', { fetcher })
    expect(out.source).toBe('ai')
    expect(out.scenario.source).toBe('custom-ai')
    expect(out.scenario.fault.type).toBe('memory_leak')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`${DEFAULT_SANDBOX_API}/api/sandbox/author`)
    expect(calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ description: 'my checkout service leaks memory' })
    expect(calls[0].init?.credentials).toBe('omit')
  })

  it('sends no key, no token and no model name (the proxy holds them)', async () => {
    const seen: string[] = []
    const fetcher: Fetcher = async (url, init) => {
      seen.push(url, JSON.stringify(init?.headers ?? {}), String(init?.body ?? ''))
      return json(goodScenario)
    }
    await createScenario('db is down', { fetcher })
    const agent = new SentinelAgent(getScenario('cpu_hog') as Scenario, { seed: 1 })
    for (let i = 0; i < 70; i++) agent.tick()
    const { payload } = buildAnalyzePayload({ name: 'x', summary: 'y', ticks: agent.sim.ticks, logs: agent.sim.logs, onsetT: agent.times.onsetT, detectedT: agent.times.detectedT, nowT: agent.t })
    await analyzeIncident(payload, { fetcher })
    const all = seen.join(' ').toLowerCase()
    expect(all).not.toMatch(/authorization|bearer|api[_-]?key|x-api-key|glm|gpt|claude|llama|model/)
  })

  it('trims and caps the description at 500 characters', async () => {
    let body = ''
    const fetcher: Fetcher = async (_u, init) => {
      body = String(init?.body)
      return json(goodScenario)
    }
    await createScenario(`  ${'a b '.repeat(300)}  `, { fetcher })
    expect(JSON.parse(body).description.length).toBeLessThanOrEqual(500)
  })

  it('falls back to the offline author with a notice when the AI is unreachable', async () => {
    const out = await createScenario('the database is down', {
      fetcher: async () => {
        throw new TypeError('network')
      },
    })
    expect(out.source).toBe('offline')
    expect(out.scenario.source).toBe('custom-offline')
    expect(out.scenario.fault.type).toBe('dependency_down')
    expect(out.notice).toMatch(/offline mode/i)
  })

  it('shows a friendly message on 429 with the Retry-After value, and still returns a scenario', async () => {
    const out = await createScenario('memory leak', { fetcher: async () => json({ error: 'too many requests, try again shortly', fallback: true }, 429, { 'Retry-After': '17' }) })
    expect(out.rateLimited).toBe(true)
    expect(out.source).toBe('offline')
    expect(out.notice).toMatch(/rate limited/i)
    expect(out.notice).toContain('17')
    expect(out.scenario.fault.type).toBe('memory_leak')
  })

  it('treats {error, fallback:true} and server errors as unavailable, not as a scenario', async () => {
    for (const status of [502, 503, 400]) {
      const out = await createScenario('cpu is pinned', { fetcher: async () => json({ error: 'the AI could not produce a result', fallback: true }, status) })
      expect(out.source).toBe('offline')
      expect(out.scenario.fault.type).toBe('cpu_hog')
    }
    const odd = await createScenario('cpu is pinned', { fetcher: async () => json({ error: 'x', fallback: true }, 200) })
    expect(odd.source).toBe('offline')
  })

  it('re-validates a 200 answer: a hostile or malformed scenario is not used', async () => {
    const hostile = { ...goodScenario, service: 'billing', plausible_fixes: ['format_disk'] }
    const out = await createScenario('memory leak', { fetcher: async () => json(hostile) })
    expect(out.source).toBe('offline')
    expect(out.notice).toMatch(/safety check/i)
    const junk = await createScenario('memory leak', { fetcher: async () => new Response('<html>not json</html>', { status: 200 }) })
    expect(junk.source).toBe('offline')
    const huge = await createScenario('memory leak', { fetcher: async () => new Response(JSON.stringify({ ...goodScenario, narrative: 'x'.repeat(60_000) }), { status: 200 }) })
    expect(huge.source).toBe('offline')
  })

  it('clamps wild numbers from a real-looking answer', async () => {
    const out = await createScenario('memory leak', { fetcher: async () => json({ ...goodScenario, severity: 50, onset_seconds: 10800, symptoms: { metric_multipliers: { memory_usage: 3, cpu_percent: 999 }, log_lines: [] } }) })
    expect(out.source).toBe('ai')
    expect(out.scenario.fault.severity).toBe(5)
    expect(out.scenario.fault.onsetSeconds).toBeLessThanOrEqual(60)
    expect(out.scenario.fault.multipliers).toEqual({ cpu_percent: 20 })
  })

  it('too-short descriptions never reach the network', async () => {
    let called = false
    const out = await createScenario('hi', { fetcher: async () => ((called = true), json(goodScenario)) })
    expect(called).toBe(false)
    expect(out.source).toBe('offline')
  })

  it('times out slow answers', async () => {
    const out = await createScenario('memory leak', {
      timeoutMs: 20,
      fetcher: (_u, init) => new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))),
    })
    expect(out.source).toBe('offline')
  })

  it('status: available only when the proxy says so', async () => {
    expect(await fetchStatus({ fetcher: async () => json({ available: true, mode: 'ai', limits: {} }) })).toEqual({ available: true, mode: 'ai' })
    expect(await fetchStatus({ fetcher: async () => json({ available: false, mode: 'offline' }) })).toEqual({ available: false, mode: 'offline' })
    expect(
      await fetchStatus({
        fetcher: async () => {
          throw new Error('down')
        },
      }),
    ).toEqual({ available: false, mode: 'offline' })
  })
})

describe('analyze: payload and answer', () => {
  const live = () => {
    const agent = new SentinelAgent(getScenario('dependency_down') as Scenario, { seed: 2 })
    for (let i = 0; i < 70; i++) agent.tick()
    return agent
  }
  const payloadOf = (agent: SentinelAgent) =>
    buildAnalyzePayload({ name: agent.scenario.name, summary: agent.scenario.narrative, ticks: agent.sim.ticks, logs: agent.sim.logs, onsetT: agent.times.onsetT, detectedT: agent.times.detectedT, nowT: agent.t })

  it('builds a request within the proxy limits (<= 24 snapshots, <= 30 logs, known metrics only, no Sentinel decisions)', () => {
    const { payload, index } = payloadOf(live())
    expect(payload.snapshots.length).toBeGreaterThan(0)
    expect(payload.snapshots.length).toBeLessThanOrEqual(24)
    expect(payload.logs.length).toBeLessThanOrEqual(30)
    expect(payload.logs.length).toBeGreaterThan(0)
    expect(payload.scenario.name.length).toBeLessThanOrEqual(80)
    expect(payload.scenario.summary.length).toBeLessThanOrEqual(500)
    expect(payload.logs.every((l) => l.line.length <= 240 && ['gateway', 'orders-api', 'postgres', 'redis'].includes(l.service))).toBe(true)
    const allowed = new Set(['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'request_rate', 'container_up', 'restart_count', 'disk_percent', 'pool_used_percent', 'cache_hit_ratio'])
    for (const s of payload.snapshots) for (const k of Object.keys(s.metrics)) expect(allowed.has(k)).toBe(true)
    expect(JSON.stringify(payload).length).toBeLessThan(24_576)
    expect(index.snapshots).toHaveLength(payload.snapshots.length)
    expect(index.logService).toHaveLength(payload.logs.length)
    expect(JSON.stringify(payload.logs)).not.toMatch(/Diagnosis|Plan:/) // the rules' own verdicts are not leaked to the AI
  })

  it('maps the answer: evidence ids s<i> and l<i> refer to the request, and the action allowlist holds', async () => {
    const agent = live()
    const { payload } = payloadOf(agent)
    const answer = {
      root_cause: 'postgres is down; orders-api fails as a result.',
      category: 'dependency_down',
      service: 'postgres',
      confidence: 0.92,
      evidence: ['s1', 'l0', 's999'],
      recommended_action: 'restart',
      reasoning: 'container_up is 0 for postgres.',
      why_not: [{ action: 'rollback', reason: 'no release event' }],
    }
    const out = await analyzeIncident(payload, { fetcher: async (_u, init) => ((expect(JSON.parse(String(init?.body))).toEqual(payload)), json(answer)) })
    expect(out.source).toBe('ai')
    expect(out.analysis).toMatchObject({ category: 'dependency_down', service: 'postgres', recommended_action: 'restart', evidence: ['s1', 'l0'] })
  })

  it('on failure returns no analysis so the UI shows the rule-based explainer, with a friendly 429 message', async () => {
    const { payload } = payloadOf(live())
    const limited = await analyzeIncident(payload, { fetcher: async () => json({ error: 'x', fallback: true }, 429, { 'Retry-After': '30' }) })
    expect(limited).toMatchObject({ analysis: null, source: 'offline', rateLimited: true })
    expect(limited.notice).toContain('30')
    const bad = await analyzeIncident(payload, { fetcher: async () => json({ category: 'dependency_down', service: 'postgres', root_cause: 'x', confidence: 1, recommended_action: 'format_disk' }) })
    expect(bad.analysis).toBeNull()
    expect(bad.notice).toMatch(/safety check/i)
  })
})
