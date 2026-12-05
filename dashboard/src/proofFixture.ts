import type { ProofDoc } from './incidentProof'

/** A complete, resolved incident proof used by unit tests. */
export function resolvedProof(over: Partial<ProofDoc> = {}): ProofDoc {
  return {
    incident_id: 39,
    state: 'resolved',
    status: 'resolved',
    complete: true,
    headline: 'orders-api recovered in 38 s - fixed automatically',
    service: 'orders-api',
    trigger: {
      kind: 'fault',
      text: "Fault 'bad_deployment' was injected into orders-api; orders-api error_rate reached 0.79 against a normal of 0.01 (zscore detector).",
      fault: { scenario: 'bad_deployment', target: 'orders-api', ts: 984 },
      alerts: [{ service: 'orders-api', metric: 'error_rate', observed: 0.79, baseline: 0.01, method: 'zscore', state: 'active', first_ts: 985 }],
      onset_ts: 984,
      detected_ts: 1000,
    },
    evidence: [
      { id: 'm:1', kind: 'metric', found: true, ts: 990, service: 'orders-api', text: 'orders-api error_rate = 0.79', highlight: '0.79' },
      { id: 'l:2', kind: 'log', found: true, ts: 995, service: 'orders-api', text: '[error] upstream timeout after 3000ms', highlight: '3000ms' },
      { id: 'e:3', kind: 'event', found: true, ts: 980, service: 'orders-api', text: 'deployment - tag bad', highlight: 'deployment' },
      { id: 'm:99', kind: 'metric', found: false, ts: null, service: null, text: 'no longer stored', highlight: null },
    ],
    decision: {
      root_cause: 'A bad deployment of orders-api is returning errors.',
      category: 'bad_deployment',
      affected_service: 'orders-api',
      confidence: 0.9,
      source: 'llm',
      model: 'm1',
      recommended_action_type: 'rollback',
      report_ts: 1008,
      planner: { ts: 1010, source: 'llm', action_type: 'rollback', target: 'orders-api', reason: 'bad deploy', outcome: 'planned', notes: [] },
      why_this_action: 'Rolling back removes the faulty image tag.',
      rejected_alternatives: [{ text: 'proposal rejected: scale not allowed', why: "rejected by the planner's validation" }],
    },
    safeguards: [
      { id: 'label', label: 'Managed-label check', status: 'pass', detail: 'orders-api carries sentinel.managed=true' },
      { id: 'allowlist', label: 'Action allowlist', status: 'pass', detail: 'rollback is one of the four allowed actions' },
      { id: 'approval', label: 'Operator approval', status: 'pass', detail: 'rollback is sensitive; approved by alice' },
      { id: 'rate_limit', label: 'Rate limit', status: 'pass', detail: 'within the allowed actions per window' },
      { id: 'cool_down', label: 'Cool-down', status: 'pass', detail: 'no other recent action on this target' },
      { id: 'dry_run', label: 'Dry-run mode', status: 'pass', detail: 'live mode: action applied' },
    ],
    action: {
      type: 'rollback', target: 'orders-api', reason: 'bad deploy', status: 'executed', applied: true, ts: 1020,
      attempt: 1, attempts: 1, by: 'alice', approval: { status: 'approved', operator: 'alice', decided_ts: 1012 }, detail: 'rolled back',
    },
    chart: {
      service: 'orders-api',
      start: 920,
      end: 1100,
      series: [{ metric: 'error_rate', samples: [{ ts: 980, value: 0 }, { ts: 1000, value: 0.8 }, { ts: 1040, value: 0 }] }],
      markers: { detected: 1000, action_applied: 1020, recovered: 1038 },
      downtime: { start: 984, end: 1038 },
    },
    verification: { ts: 1037, passed: true, detail: 'error_rate back to normal', observed: { error_rate: 0 }, health_ok: true, remaining_alerts: 0 },
    timings: { detect_s: 15, diagnose_s: 8, act_s: 12, recover_s: 18, total_s: 38, manual_baseline_s: 900, saved_s: 862 },
    learned: {
      text: 'Stored: rollback resolved bad_deployment on orders-api; Sentinel will recommend it for similar incidents.',
      knowledge: { service: 'orders-api', category: 'bad_deployment', action: 'rollback', outcome: 'resolved', ttr_seconds: 38 },
      runbook: { title: 'Runbook: bad deployment', category: 'bad_deployment', steps: [], times_used: 2, average_ttr_seconds: 40 },
    },
    generated_ts: 2000,
    ...over,
  }
}

/** An incident that is still being worked on: later sections are empty. */
export function inProgressProof(): ProofDoc {
  return resolvedProof({
    state: 'investigating',
    status: 'in_progress',
    complete: false,
    headline: 'orders-api is being fixed - in progress',
    evidence: [],
    decision: {
      root_cause: null, category: null, affected_service: null, confidence: null, source: null, recommended_action_type: null,
      report_ts: null, planner: null, why_this_action: null, rejected_alternatives: [],
    },
    safeguards: [{ id: 'label', label: 'Managed-label check', status: 'pending', detail: 'not evaluated: no action reached the guard' }],
    action: null,
    chart: { service: 'orders-api', start: 920, end: 1100, series: [], markers: { detected: 1000, action_applied: null, recovered: null }, downtime: null },
    verification: null,
    timings: { detect_s: 15, diagnose_s: null, act_s: null, recover_s: null, total_s: null, manual_baseline_s: 900, saved_s: null },
    learned: { text: 'Nothing stored yet. Sentinel records a lesson when the incident resolves or escalates.', knowledge: null, runbook: null },
  })
}

export function escalatedProof(): ProofDoc {
  return resolvedProof({
    state: 'escalated',
    status: 'escalated',
    complete: false,
    headline: 'orders-api could not be fixed automatically - handed to a human',
    verification: null,
    timings: { detect_s: 15, diagnose_s: 8, act_s: 12, recover_s: null, total_s: null, manual_baseline_s: 900, saved_s: null },
  })
}
