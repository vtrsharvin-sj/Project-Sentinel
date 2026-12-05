import { describe, expect, it } from 'vitest'
import { agreementText, categoryAgreement, findNewIncident, followStages, isTerminal, maxIncidentId, recoveryLine } from './createFlow'
import type { IncidentDetailData } from './incidentApi'
import type { Incident } from './types'

const T0 = 1_000_000

function detail(over: Partial<IncidentDetailData> & { state?: string } = {}): IncidentDetailData {
  const { state = 'open', ...rest } = over
  return {
    incident: { id: 7, state, created_ts: T0 + 10, resolved_ts: null, services: ['orders-api'] },
    alerts: [],
    report: null,
    report_source: null,
    summary: '',
    status: state,
    actions: [],
    approvals: [],
    verification: null,
    acknowledged: null,
    ...rest,
  } as IncidentDetailData
}

describe('findNewIncident', () => {
  const list = [
    { id: 5, state: 'resolved' },
    { id: 9, state: 'open' },
    { id: 8, state: 'investigating' },
    { id: 10, state: 'open', type: 'predicted' },
  ] as Incident[]
  it('returns the earliest incident created after the fault, skipping predictions', () => {
    expect(findNewIncident(list, 5)?.id).toBe(8)
    expect(findNewIncident(list, 8)?.id).toBe(9)
    expect(findNewIncident(list, 10)).toBeNull()
  })
  it('knows the highest id', () => {
    expect(maxIncidentId(list)).toBe(10)
    expect(maxIncidentId([])).toBe(0)
  })
})

describe('followStages', () => {
  it('shows only detect while an incident has just opened', () => {
    const v = followStages(detail(), T0)
    expect(v.stages.detect).toBe(10)
    expect(v.stages.diagnose).toBeNull()
    expect(v.running).toBe(true)
    expect(v.outcome).toBeNull()
  })

  it('reaches diagnose and decide, and flags a pending approval', () => {
    const v = followStages(
      detail({
        state: 'awaiting_approval',
        report: { root_cause: 'x', category: 'bad_deployment', affected_service: 'orders-api', confidence: 0.9, evidence: [], recommended_action_type: 'rollback' },
        report_source: { source: 'llm', created_ts: T0 + 18 },
        actions: [{ type: 'rollback', target: 'orders-api', status: 'planned', created_ts: T0 + 20 }],
      }),
      T0,
    )
    expect(v.stages.diagnose).toBe(8)
    expect(v.stages.decide).toBe(2)
    expect(v.stages.act).toBeNull()
    expect(v.awaitingApproval).toBe(true)
    expect(v.running).toBe(true)
  })

  it('completes all six stages for a resolved incident with monotonic marks', () => {
    const v = followStages(
      detail({
        state: 'resolved',
        incident: { id: 7, state: 'resolved', created_ts: T0 + 10, resolved_ts: T0 + 60, services: [] },
        report: { root_cause: 'x', category: 'cpu_saturation', affected_service: 'orders-api', confidence: 0.9, evidence: [], recommended_action_type: 'restart' },
        report_source: { source: 'rule_based', created_ts: T0 + 20 },
        actions: [{ type: 'restart', target: 'orders-api', status: 'executed', created_ts: T0 + 30 }],
        verification: { ts: T0 + 55, passed: true },
      }),
      T0,
    )
    expect(Object.values(v.stages).every((x) => x !== null)).toBe(true)
    expect(v.outcome).toBe('resolved')
    expect(v.running).toBe(false)
    const marks = Object.values(v.marks) as number[]
    expect([...marks].sort((a, b) => a - b)).toEqual(marks)
    expect(v.marks.record).toBe(60)
  })

  it('counts skipped stages as instant when the problem cleared on its own', () => {
    const v = followStages(detail({ state: 'resolved', incident: { id: 7, state: 'resolved', created_ts: T0 + 10, resolved_ts: T0 + 40, services: [] } }), T0)
    expect(v.stages.diagnose).toBe(0)
    expect(v.stages.act).toBe(0)
    expect(v.marks.record).toBe(40)
  })

  it('stops, without a recovery, when the incident is escalated', () => {
    const v = followStages(detail({ state: 'escalated' }), T0)
    expect(v.running).toBe(false)
    expect(v.outcome).toBe('escalated')
    expect(v.stages.record).toBeNull()
  })

  it('never produces negative durations when clocks disagree', () => {
    const v = followStages(detail({ state: 'resolved', incident: { id: 7, state: 'resolved', created_ts: T0 - 30, resolved_ts: T0 - 5, services: [] } }), T0)
    expect(Object.values(v.stages).every((x) => x === null || x >= 0)).toBe(true)
  })
})

describe('AI prediction vs Sentinel', () => {
  it('compares the investigator category with the injected fault', () => {
    expect(categoryAgreement('memory_hog', 'memory_exhaustion')).toBe('same')
    expect(categoryAgreement('bad_deployment', 'bad_deployment')).toBe('same')
    expect(categoryAgreement('database_failure', 'dependency_failure')).toBe('same')
    expect(categoryAgreement('latency', 'cpu_saturation')).toBe('different')
    expect(categoryAgreement('crash', 'something_new')).toBe('unknown')
    expect(categoryAgreement('crash', null)).toBe('unknown')
  })
  it('explains a gap honestly for substituted faults', () => {
    expect(agreementText('different', false)).toMatch(/closest real fault/)
    expect(agreementText('different', true)).not.toMatch(/closest real fault/)
    expect(agreementText('same', true)).toMatch(/same kind/)
  })
  it('writes the recovery line against the manual baseline', () => {
    expect(recoveryLine(38, 900)).toBe('Sentinel recovered it in 38 s. A person doing it by hand takes about 15 min.')
    expect(recoveryLine(38, null)).toBe('Sentinel recovered it in 38 s.')
    expect(recoveryLine(1000, 900)).toMatch(/not faster/)
    expect(recoveryLine(null, 900)).toBe('No recovery time yet.')
  })
  it('knows terminal states', () => {
    expect(isTerminal('resolved')).toBe(true)
    expect(isTerminal('escalated')).toBe(true)
    expect(isTerminal('open')).toBe(false)
  })
})
