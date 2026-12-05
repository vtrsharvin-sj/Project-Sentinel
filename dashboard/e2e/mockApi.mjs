// Mock of the Sentinel backend for the browser checks. The fixtures in ./fixtures were
// captured from the live API (GET, public read-only) and have the exact backend shapes.
// Timestamps are shifted so the data looks recent; the pending approval is synthesised.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('./fixtures/', import.meta.url))
const load = (name) => JSON.parse(readFileSync(dir + name + '.json', 'utf8'))

const CAPTURED_AT = 1796491367 // `ts` of the captured /api/health
const isTs = (n) => typeof n === 'number' && n > 1.7e9 && n < 1.9e9

export function createMock(nowSec = Date.now() / 1000) {
  const delta = nowSec - CAPTURED_AT - 20
  const shift = (v) =>
    Array.isArray(v)
      ? v.map(shift)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shift(x)]))
        : isTs(v)
          ? v + delta
          : v
  const fx = (name) => shift(load(name))

  const incidents = fx('incidents')
  const detail39 = fx('incidents_39')

  // A live problem that needs approval: the "Problem detail" screen.
  const created = nowSec - 95
  const pending = {
    id: 15,
    action_id: 210,
    incident_id: 41,
    status: 'pending',
    operator: null,
    decided_ts: null,
    expires_ts: nowSec + 505,
    reason: null,
    impact_preview: detail39.approvals[0].impact_preview,
    created_ts: nowSec - 60,
  }
  const detail41 = {
    ...detail39,
    incident: { ...detail39.incident, id: 41, state: 'awaiting_approval', created_ts: created, resolved_ts: null, ttr_seconds: undefined },
    alerts: detail39.alerts.map((a, i) => ({ ...a, id: 140 + i, incident_id: 41, state: 'active', first_ts: created + i * 5, last_ts: nowSec - 4 })),
    report: { ...detail39.report },
    report_source: { ...detail39.report_source, created_ts: created + 8 },
    status: 'awaiting_approval',
    summary: 'Incident 41 is waiting for approval.',
    actions: [
      { id: 210, type: 'rollback', target: 'orders-api', reason: 'Recent deployment to orders-api caused a high error rate', status: 'pending', attempt: 1, created_ts: nowSec - 60, approval_status: 'pending', approval_operator: null },
    ],
    approvals: [pending],
    verification: null,
    time_to_detect: 0,
    time_to_recovery: null,
    acknowledged: null,
  }
  const list = [
    { id: 41, state: 'awaiting_approval', severity: 85, rank: null, root_candidate: 'orders-api', created_ts: created, resolved_ts: null, ttr_seconds: null, type: 'active', services: ['gateway', 'orders-api'] },
    ...incidents,
  ]
  // One escalated incident acknowledged by nobody shows the "needs a human" state in the list.
  const services = fx('services')

  function metrics(url) {
    const service = url.searchParams.get('service') ?? 'gateway'
    const metric = url.searchParams.get('metric') ?? 'cpu_percent'
    const win = url.searchParams.get('window') ?? '15m'
    const secs = { '5m': 300, '15m': 900, '1h': 3600 }[win] ?? 900
    const base = { cpu_percent: 9, memory_percent: 14, request_rate: 20, p95_latency_ms: 9, error_rate: 0.0 }[metric] ?? 1
    const n = 60
    const samples = Array.from({ length: n }, (_, i) => {
      const t = nowSec - secs + (secs * i) / (n - 1)
      const wave = Math.sin(i / 5 + service.length) * base * 0.12 + Math.cos(i / 2.3) * base * 0.05
      return { ts: t, service, metric, value: Math.max(0, base + wave) }
    })
    return { samples }
  }

  const answer = {
    answer:
      'orders-api had a bad deployment 12 minutes ago: the faulty image tag raised the error rate to 79% [incident:40]. Sentinel rolled it back to the latest image and the service is healthy again [audit:1198].',
    citations: ['incident:40', 'audit:1198'],
    tools_used: ['get_incident', 'search_audit'],
    source: 'llm',
    declined: false,
    note: null,
    retrieved_ids: ['incident:40', 'audit:1198'],
  }

  /** Returns [status, body] or null when the path is unknown. */
  function handle(method, url) {
    const p = url.pathname.replace(/^\/api/, '')
    if (method === 'GET') {
      switch (p) {
        case '/health': return [200, { ...fx('health'), ts: nowSec }]
        case '/services': return [200, services]
        case '/incidents': return [200, list]
        case '/approvals': return [200, [pending]]
        case '/config': return [200, load('config')]
        case '/graph': return [200, load('graph')]
        case '/slo': return [200, load('slo')]
        case '/resilience': return [200, fx('resilience')]
        case '/value': return [200, fx('value')]
        case '/summary': return [200, load('summary')]
        case '/runbooks': return [200, fx('runbooks')]
        case '/demo/status': return [200, fx('demo_status')]
        case '/audit': return [200, fx('audit')]
        case '/knowledge': return [200, fx('knowledge')]
        case '/predictions': return [200, load('predictions')]
        case '/metrics': return [200, metrics(url)]
      }
      let m
      if ((m = p.match(/^\/incidents\/(\d+)$/))) return [200, m[1] === '41' ? detail41 : { ...detail39, incident: { ...detail39.incident, id: Number(m[1]) } }]
      if ((m = p.match(/^\/incidents\/(\d+)\/timeline$/))) return [200, fx('incidents_39_timeline')]
      if ((m = p.match(/^\/incidents\/(\d+)\/review$/))) return [200, fx('incidents_39_review')]
      if ((m = p.match(/^\/incidents\/(\d+)\/similar$/))) return [200, fx('incidents_39_similar')]
      if ((m = p.match(/^\/agents\/(\d+)\/activity$/))) return [200, fx('agents_39_activity')]
      if ((m = p.match(/^\/approvals\/(\d+)\/impact$/))) return [200, { impact: pending.impact_preview }]
      if (p.startsWith('/evidence/')) return [200, { id: decodeURIComponent(p.slice(10)), kind: 'metric', summary: 'orders-api error_rate 0.79 (baseline 0.05)' }]
    }
    if (method === 'POST' && p === '/copilot/ask') return [200, answer]
    return null
  }

  return { handle }
}
