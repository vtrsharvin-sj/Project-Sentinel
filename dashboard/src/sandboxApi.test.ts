import { describe, expect, it, vi } from 'vitest'
import { authorScenario, cleanDescription, parseRetryAfter } from './sandboxApi'
import type { Fetcher } from './sandboxApi'

const SCENARIO = {
  name: 'Checkout memory leak',
  narrative: 'After the release the checkout service keeps memory it should free.',
  service: 'orders-api',
  fault_type: 'memory_leak',
  severity: 4,
  onset_seconds: 20,
  ramp: 'gradual',
  symptoms: { metric_multipliers: { memory_percent: 2.5 }, log_lines: ['WARN heap usage 91%'] },
  expected_root_cause: 'An unbounded cache introduced by the release.',
  plausible_fixes: ['rollback', 'restart'],
}

const json = (body: unknown, init: ResponseInit = { status: 200 }) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' }, ...init })

describe('authorScenario', () => {
  it('posts the cleaned description same-origin and returns the validated AI scenario', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(json(SCENARIO))
    const r = await authorScenario('  my checkout   leaks memory  ', { fetcher })
    expect(r.kind).toBe('ai')
    if (r.kind === 'ai') expect(r.scenario.fault_type).toBe('memory_leak')
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe('/api/sandbox/author')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ description: 'my checkout leaks memory' })
    expect(JSON.stringify(init?.headers)).not.toMatch(/authorization/i)
  })

  it('reports a rate limit with the Retry-After seconds', async () => {
    const fetcher: Fetcher = async () => json({ error: 'slow down', fallback: true }, { status: 429, headers: { 'Retry-After': '42' } })
    expect(await authorScenario('database is down', { fetcher })).toEqual({ kind: 'rate_limited', retryAfter: 42 })
  })

  it('has no retry time when the header is missing', async () => {
    const fetcher: Fetcher = async () => json({ error: 'x', fallback: true }, { status: 429 })
    expect(await authorScenario('database is down', { fetcher })).toEqual({ kind: 'rate_limited', retryAfter: null })
  })

  it.each([400, 413, 415])('treats HTTP %i as a declined request without falling back', async (status) => {
    const fetcher: Fetcher = async () => json({ error: 'invalid request', fallback: true }, { status })
    const r = await authorScenario('database is down', { fetcher })
    expect(r.kind).toBe('declined')
  })

  it.each([502, 503, 500, 403])('uses basic matching when the sandbox answers HTTP %i', async (status) => {
    const fetcher: Fetcher = async () => json({ error: 'the AI sandbox is not available', fallback: true }, { status })
    const r = await authorScenario('The CPU is spinning at 100%', { fetcher })
    expect(r.kind).toBe('basic')
    if (r.kind === 'basic') {
      expect(r.scenario.fault_type).toBe('cpu_hog')
      expect(r.why).toBe('unavailable')
    }
  })

  it('uses basic matching when the network fails or times out', async () => {
    const down: Fetcher = async () => {
      throw new TypeError('Failed to fetch')
    }
    const r = await authorScenario('the database is down', { fetcher: down })
    expect(r.kind === 'basic' && r.why === 'offline' && r.scenario.fault_type === 'dependency_down').toBe(true)

    const hang: Fetcher = (_u, init) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))
    const t = await authorScenario('the database is down', { fetcher: hang, timeoutMs: 20 })
    expect(t.kind).toBe('basic')
  })

  it('uses basic matching when the answer is not JSON, flagged fallback, or fails validation', async () => {
    const notJson: Fetcher = async () => new Response('<html>502</html>', { status: 200 })
    expect((await authorScenario('crash everywhere', { fetcher: notJson })).kind).toBe('basic')
    const flagged: Fetcher = async () => json({ error: 'x', fallback: true })
    expect((await authorScenario('crash everywhere', { fetcher: flagged })).kind).toBe('basic')
    const badFault: Fetcher = async () => json({ ...SCENARIO, fault_type: 'launch_missiles' })
    const r = await authorScenario('crash everywhere', { fetcher: badFault })
    expect(r.kind === 'basic' && r.why === 'invalid').toBe(true)
  })

  it('does not call the network for text that is too short', async () => {
    const fetcher = vi.fn<Fetcher>()
    const r = await authorScenario('  ab ', { fetcher })
    expect(r.kind).toBe('declined')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('caps the description at 500 characters before sending', async () => {
    const fetcher = vi.fn<Fetcher>().mockResolvedValue(json(SCENARIO))
    await authorScenario('x'.repeat(900), { fetcher })
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body)).description).toHaveLength(500)
  })
})

describe('helpers', () => {
  it('parses Retry-After', () => {
    expect(parseRetryAfter('7')).toBe(7)
    expect(parseRetryAfter('2.2')).toBe(3)
    expect(parseRetryAfter('99999')).toBe(3600)
    expect(parseRetryAfter('soon')).toBeNull()
    expect(parseRetryAfter(null)).toBeNull()
    expect(parseRetryAfter('0')).toBeNull()
  })
  it('collapses whitespace', () => {
    expect(cleanDescription(' a \n b\t c ')).toBe('a b c')
  })
})
