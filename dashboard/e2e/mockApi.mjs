// Offline stand-in for the Sentinel backend, used only by the browser checks and screenshots.
//
// DATA PROVENANCE (keep captions in README.md and docs in line with this list):
//  - CAPTURED FROM THE LIVE API (GET, public read-only, real Instabox stack): every JSON file in
//    ./fixtures (services, incidents, incident 39 detail/timeline/review/similar, audit, knowledge,
//    runbooks, resilience, value, slo, graph, config, summary, predictions, health, demo status).
//    Timestamps are shifted by a constant so the data looks recent.
//  - SAMPLE DATA (generated in this file, not captured): the pending approval and detail of
//    incident 41, the incident proof pages (/incidents/:id/proof), the metric chart series
//    (/metrics), the Ask Sentinel answer, and the "38 s" headline on the latest recovery card
//    (the captured incident #40 took 376 s; measured recovery times are in docs/recovery-proof.md).
//  - SAMPLE DATA (task 21.1, "Create your own problem" and the quick scenarios): the AI-authored
//    scenario (`POST /api/sandbox/author`), the fault injection answer, the resulting sample
//    incident #42 and its 38 s recovery. None of it comes from a real AI call or a real injection.
//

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

  // The latest recovery is shown as a 38 s automatic fix (the headline used in the docs).
  const incidents = fx('incidents').map((i, idx) =>
    idx === 0 && i.state === 'resolved' ? { ...i, resolved_ts: i.created_ts + 38, ttr_seconds: 38 } : i,
  )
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

  // ---- SAMPLE DATA for the "Create your own problem" page (task 21.1) ----------------------------
  // `mode` 'busy' keeps the live problem above (so the quick-scenario buttons show their disabled
  // reason); 'clean' removes it so the buttons and "Inject" are usable. `injected` flips when the
  // page POSTs /faults, after which a sample incident 42 exists and is already resolved.
  let mode = 'busy'
  let injectedAt = null
  const sampleScenario = {
    name: 'Checkout memory leak after the 3 pm release',
    narrative:
      'Since the 3 pm release, the checkout path of orders-api keeps some memory it should free. Usage climbs a little every minute until the service starts to choke.',
    service: 'orders-api',
    fault_type: 'memory_leak',
    severity: 4,
    onset_seconds: 20,
    ramp: 'gradual',
    symptoms: { metric_multipliers: { memory_percent: 2.5 }, log_lines: ['WARN heap usage 91%'] },
    expected_root_cause: 'The 3 pm release introduced an unbounded cache in orders-api that never frees memory.',
    plausible_fixes: ['rollback', 'restart'],
  }
  const injected42 = () => {
    const t = injectedAt
    return {
      id: 42, state: 'resolved', severity: 70, rank: null, root_candidate: 'orders-api', created_ts: t + 3, resolved_ts: t + 41,
      ttr_seconds: 38, type: 'active', services: ['orders-api'],
    }
  }
  const detail42 = () => {
    const t = injectedAt
    return {
      ...detail39,
      incident: { ...detail39.incident, ...injected42() },
      alerts: [{ id: 150, incident_id: 42, service: 'orders-api', metric: 'memory_percent', observed: 97, baseline: 41, method: 'zscore', state: 'cleared', first_ts: t + 3, last_ts: t + 36 }],
      report: {
        root_cause: 'Memory on orders-api climbed to 97% of its limit with no matching deployment or dependency problem.',
        category: 'memory_exhaustion',
        affected_service: 'orders-api',
        confidence: 0.86,
        evidence: ['m:9001'],
        recommended_action_type: 'restart',
      },
      report_source: { source: 'rule_based', created_ts: t + 9 },
      status: 'resolved',
      summary: 'Incident 42 was fixed by a restart of orders-api.',
      actions: [{ id: 301, type: 'restart', target: 'orders-api', reason: 'Memory exhaustion is cleared by a restart', status: 'executed', attempt: 1, created_ts: t + 16, approval_status: null, approval_operator: null }],
      approvals: [],
      verification: { ts: t + 37, passed: true, detail: 'memory and error rate back to normal' },
      time_to_detect: 3,
      time_to_recovery: 38,
      acknowledged: null,
    }
  }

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

  // GET /api/incidents/{id}/proof: same shape as backend/sentinel/proof.py, synthesised for the screenshots.
  function proofFor(id) {
    const all = currentList()
    const inc = all.find((i) => String(i.id) === String(id)) ?? all[1]
    const open = inc.state !== 'resolved'
    const t0 = inc.created_ts
    const onset = t0 - 14
    const reportTs = t0 + 7
    const actTs = t0 + 17
    const recTs = t0 + 38
    const series = (metric, f) => ({
      metric,
      samples: Array.from({ length: 90 }, (_, i) => {
        const ts = t0 - 74 + i * 1.6
        return { ts, value: Math.max(0, f(ts)) }
      }),
    })
    const fault = (ts) => ts >= onset && ts < recTs
    const chart = {
      service: 'orders-api',
      start: t0 - 74,
      end: open ? t0 + 70 : t0 + 70,
      series: [
        series('error_rate', (ts) => (fault(ts) ? 0.78 + Math.sin(ts) * 0.04 : 0.01)),
        series('p95_latency_ms', (ts) => (fault(ts) ? 1900 + Math.cos(ts) * 120 : 38 + Math.sin(ts) * 4)),
        series('cpu_percent', (ts) => (fault(ts) ? 71 + Math.sin(ts / 2) * 5 : 9 + Math.sin(ts / 3))),
      ].map((s) => (open ? { ...s, samples: s.samples.filter((p) => p.ts < t0 + 40) } : s)),
      markers: { detected: t0, action_applied: open ? null : actTs, recovered: open ? null : recTs },
      downtime: open ? null : { start: onset, end: recTs },
    }
    const checks = (done) => [
      { id: 'label', label: 'Managed-label check', status: done ? 'pass' : 'pending', detail: done ? 'orders-api carries sentinel.managed=true' : 'not evaluated: no action reached the guard' },
      { id: 'allowlist', label: 'Action allowlist', status: done ? 'pass' : 'pending', detail: done ? 'rollback is one of the four allowed actions' : 'not evaluated' },
      { id: 'approval', label: 'Operator approval', status: done ? 'pass' : 'pending', detail: done ? 'rollback is sensitive; approved by on-call operator' : 'waiting for an operator to decide' },
      { id: 'rate_limit', label: 'Rate limit', status: done ? 'pass' : 'pending', detail: done ? 'within the allowed actions per window' : 'not evaluated' },
      { id: 'cool_down', label: 'Cool-down', status: done ? 'pass' : 'pending', detail: done ? 'no other recent action on this target' : 'not evaluated' },
      { id: 'dry_run', label: 'Dry-run mode', status: 'pass', detail: done ? 'live mode: action applied' : 'live mode' },
    ]
    return {
      incident_id: inc.id,
      state: inc.state,
      status: open ? 'in_progress' : 'resolved',
      complete: !open,
      headline: open ? 'orders-api is being fixed - in progress' : 'orders-api recovered in 38 s - fixed automatically',
      service: 'orders-api',
      trigger: {
        kind: 'fault',
        text: "Fault 'bad_deployment' was injected into orders-api; orders-api error_rate reached 0.79 against a normal of 0.01 (zscore detector).",
        fault: { scenario: 'bad_deployment', target: 'orders-api', ts: onset },
        alerts: [
          { service: 'orders-api', metric: 'error_rate', observed: 0.79, baseline: 0.01, method: 'zscore', state: open ? 'active' : 'resolved', first_ts: onset + 1 },
          { service: 'gateway', metric: 'p95_latency_ms', observed: 1840, baseline: 36, method: 'zscore', state: open ? 'active' : 'resolved', first_ts: onset + 4 },
        ],
        onset_ts: onset,
        detected_ts: t0,
      },
      evidence: open
        ? []
        : [
            { id: 'm:1201', kind: 'metric', found: true, ts: onset + 3, service: 'orders-api', text: 'orders-api error_rate = 0.79', highlight: '0.79' },
            { id: 'l:884', kind: 'log', found: true, ts: onset + 2, service: 'orders-api', text: '[error] POST /orders failed: upstream returned 500 after 1850ms', highlight: '500' },
            { id: 'e:77', kind: 'event', found: true, ts: onset - 1, service: 'orders-api', text: 'deployment - image tag orders-api:faulty', highlight: 'orders-api:faulty' },
          ],
      decision: open
        ? { root_cause: null, category: null, affected_service: null, confidence: null, source: null, recommended_action_type: null, report_ts: null, planner: null, why_this_action: null, rejected_alternatives: [] }
        : {
            root_cause: 'orders-api started failing right after a deployment of a faulty image tag.',
            category: 'bad_deployment',
            affected_service: 'orders-api',
            confidence: 0.92,
            source: 'llm',
            recommended_action_type: 'rollback',
            report_ts: reportTs,
            planner: { ts: reportTs + 2, source: 'llm', action_type: 'rollback', target: 'orders-api', reason: 'Rolling back restores the last good image tag.', outcome: 'planned', notes: ['proposal rejected: scale is not allowed for orders-api'] },
            why_this_action: 'Rolling back restores the last good image tag.',
            rejected_alternatives: [{ text: 'proposal rejected: scale is not allowed for orders-api', why: "rejected by the planner's validation" }],
          },
      safeguards: checks(!open),
      action: open
        ? null
        : { type: 'rollback', target: 'orders-api', reason: 'Rolling back restores the last good image tag.', status: 'executed', applied: true, ts: actTs, attempt: 1, attempts: 1, by: 'on-call operator', approval: { status: 'approved', operator: 'on-call operator', decided_ts: actTs - 3 }, detail: 'rolled back to the previous image tag' },
      chart,
      verification: open ? null : { ts: recTs - 1, passed: true, detail: 'error_rate and p95 latency are back to normal; health check passing', observed: { error_rate: 0.01, p95_latency_ms: 39 }, health_ok: true, remaining_alerts: 0 },
      timings: open
        ? { detect_s: 14, diagnose_s: null, act_s: null, recover_s: null, total_s: null, manual_baseline_s: 900, saved_s: null }
        : { detect_s: 14, diagnose_s: 7, act_s: 10, recover_s: 21, total_s: 38, manual_baseline_s: 900, saved_s: 862 },
      learned: open
        ? { text: 'Nothing stored yet. Sentinel records a lesson when the incident resolves or escalates.', knowledge: null, runbook: null }
        : {
            text: 'Stored: rollback resolved bad_deployment on orders-api; Sentinel will recommend it for similar incidents.',
            knowledge: { service: 'orders-api', category: 'bad_deployment', action: 'rollback', outcome: 'resolved', ttr_seconds: 38 },
            runbook: { title: 'Runbook: bad deployment', category: 'bad_deployment', steps: [], times_used: 3, average_ttr_seconds: 41 },
          },
      generated_ts: nowSec,
    }
  }

  function currentList() {
    const base = mode === 'clean' ? incidents : list
    return injectedAt ? [injected42(), ...base] : base
  }

  /** Returns [status, body] or null when the path is unknown. */
  function handle(method, url) {
    const p = url.pathname.replace(/^\/api/, '')
    if (method === 'GET') {
      switch (p) {
        case '/health': return [200, { ...fx('health'), ts: Date.now() / 1000 }]
        case '/services': return [200, services]
        case '/incidents': return [200, currentList()]
        case '/approvals': return [200, mode === 'clean' ? [] : [pending]]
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
      if ((m = p.match(/^\/incidents\/(\d+)$/))) {
        if (m[1] === '42' && injectedAt) return [200, detail42()]
        return [200, m[1] === '41' ? detail41 : { ...detail39, incident: { ...detail39.incident, id: Number(m[1]) } }]
      }
      if ((m = p.match(/^\/incidents\/(\d+)\/proof$/))) return [200, proofFor(m[1])]
      if ((m = p.match(/^\/incidents\/(\d+)\/timeline$/))) return [200, fx('incidents_39_timeline')]
      if ((m = p.match(/^\/incidents\/(\d+)\/review$/))) return [200, fx('incidents_39_review')]
      if ((m = p.match(/^\/incidents\/(\d+)\/similar$/))) return [200, fx('incidents_39_similar')]
      if ((m = p.match(/^\/agents\/(\d+)\/activity$/))) return [200, fx('agents_39_activity')]
      if ((m = p.match(/^\/approvals\/(\d+)\/impact$/))) return [200, { impact: pending.impact_preview }]
      if (p.startsWith('/evidence/')) return [200, { id: decodeURIComponent(p.slice(10)), kind: 'metric', summary: 'orders-api error_rate 0.79 (baseline 0.05)' }]
    }
    if (method === 'POST' && p === '/copilot/ask') return [200, answer]
    if (method === 'POST' && p === '/sandbox/author') return [200, sampleScenario]
    if (method === 'POST' && p === '/faults') {
      injectedAt = Date.now() / 1000
      return [200, { scenario: 'memory_hog', target: 'orders-api', source: 'ai', http_status: 200 }]
    }
    if (method === 'POST' && p === '/faults/reset') return [200, { cleared: [], started: [], recreated: [], removed_replicas: [], reconnected: [] }]
    return null
  }

  return {
    handle,
    /** 'busy' (a live problem is open) or 'clean'. Also forgets any injected sample fault. */
    setMode(next) {
      mode = next
      injectedAt = null
    },
  }
}
