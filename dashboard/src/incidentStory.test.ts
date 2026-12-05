import { describe, expect, it } from 'vitest'
import type { ActionOutcome, ApprovalItem, RootCause } from './incidentApi'
import { buildIncidentStory, buildSteps, incidentHeadline, matchesTab, plainState, severityWord } from './incidentStory'

const TS = Math.floor(new Date(2024, 0, 1, 14, 2, 0).getTime() / 1000)
const report: RootCause = {
  root_cause: 'A bad deploy raised latency. Rolling back should fix it.',
  category: 'latency',
  affected_service: 'orders-api',
  confidence: 0.82,
  evidence: [],
  recommended_action_type: 'rollback',
}
const inc = (state: string, extra: Record<string, unknown> = {}) => ({
  state,
  created_ts: TS,
  services: ['orders-api', 'gateway'],
  ...extra,
})
const act = (over: Partial<ActionOutcome> = {}): ActionOutcome => ({
  id: 1,
  type: 'rollback',
  target: 'orders-api',
  status: 'succeeded',
  ...over,
})

describe('buildIncidentStory', () => {
  it('auto-fixed: nothing to do', () => {
    const s = buildIncidentStory(inc('resolved'), report, [act()], [], { ts: TS + 60, passed: true }, { source: 'llm', model: 'm' })
    expect(s.what).toBe('orders-api became slow and started failing requests at 14:02 (1 other service affected too).')
    expect(s.why.text).toBe('A bad deploy raised latency.')
    expect(s.why.confidence).toEqual({ level: 'High', percent: 82 })
    expect(s.why.source).toBe('ai')
    expect(s.did).toContain('rolled back orders-api')
    expect(s.did).toContain('confirmed')
    expect(s.todo).toMatchObject({ kind: 'none', label: 'Nothing - it is fixed' })
    expect(s.tone).toBe('healthy')
  })

  it('awaiting approval: asks for a single approval', () => {
    const approval: ApprovalItem = { id: 9, action_id: 1, status: 'pending' }
    const s = buildIncidentStory(inc('awaiting_approval'), report, [act({ status: 'pending' })], [approval], null, { source: 'rules' })
    expect(s.todo).toMatchObject({ kind: 'approve', label: 'Approve rollback' })
    expect(s.did).toContain('until you say yes')
    expect(s.why.source).toBe('rule')
    expect(s.tone).toBe('warning')
  })

  it('being fixed: Sentinel is on it', () => {
    const s = buildIncidentStory(inc('remediating'), report, [act({ type: 'restart', status: 'running' })], [], null)
    expect(s.did).toBe('Sentinel is restarting orders-api right now.')
    expect(s.todo.kind).toBe('wait')
  })

  it('escalated: asks a human to take a look', () => {
    const s = buildIncidentStory(inc('escalated'), report, [act({ status: 'failed' })], [], { ts: TS + 90, passed: false })
    expect(s.todo).toMatchObject({ kind: 'look', label: 'Take a look: automatic fixes did not work' })
    expect(s.did).toContain('did not go away')
    expect(s.tone).toBe('critical')
  })

  it('escalated without any action says no safe fix was found', () => {
    const s = buildIncidentStory(inc('escalated'), null, [], [], null)
    expect(s.did).toContain('could not find a safe automatic fix')
    expect(s.why.text).toContain('still working out')
    expect(s.why.confidence).toBeNull()
  })

  it('predicted: nothing is broken yet', () => {
    const s = buildIncidentStory(inc('open', { type: 'predicted' }), { ...report, category: 'memory' }, [], [], null)
    expect(s.what).toContain('may soon run out of memory')
    expect(s.what).toContain('Nothing is broken yet')
    expect(s.todo.kind).toBe('none')
  })

  it('maps confidence to High / Medium / Low', () => {
    const lvl = (c: number) => buildIncidentStory(inc('open'), { ...report, confidence: c }, [], [], null).why.confidence?.level
    expect([lvl(0.9), lvl(0.5), lvl(0.1)]).toEqual(['High', 'Medium', 'Low'])
  })
})

describe('buildSteps', () => {
  it('highlights the current step and shows times for reached steps', () => {
    const steps = buildSteps(inc('awaiting_approval'), report, [], [], null, TS + 5)
    expect(steps.map((s) => s.status)).toEqual(['done', 'done', 'current', 'todo', 'todo', 'todo'])
    expect(steps[0].ts).toBe(TS)
    expect(steps[1].ts).toBe(TS + 5)
    expect(steps[3].ts).toBeNull()
  })

  it('marks every step done when resolved and failed on the stopping step when escalated', () => {
    expect(buildSteps(inc('resolved', { resolved_ts: TS + 99 }), report, [act()], [], null).every((s) => s.status === 'done')).toBe(true)
    const esc = buildSteps(inc('escalated'), report, [act({ status: 'failed' })], [], null)
    expect(esc.map((s) => s.status)).toEqual(['done', 'done', 'done', 'failed', 'todo', 'todo'])
  })
})

describe('list helpers', () => {
  it('uses plain words for severity and state', () => {
    expect([90, 60, 30, 5].map(severityWord)).toEqual(['Critical', 'High', 'Medium', 'Low'])
    expect(plainState('awaiting_approval').label).toBe('Needs your approval')
    expect(plainState('remediating').label).toBe('Being fixed')
    expect(plainState('resolved').label).toBe('Fixed automatically')
    expect(plainState('escalated').label).toBe('Needs a human')
  })

  it('writes a sentence title without metric names', () => {
    expect(incidentHeadline({ state: 'open', services: ['orders-api', 'gateway'], root_candidate: 'orders-api' })).toBe(
      'orders-api is having a problem, affecting 1 other service',
    )
    expect(incidentHeadline({ state: 'open', type: 'predicted', services: ['db'] })).toBe('db may have a problem soon')
  })

  it('filters by tab', () => {
    expect(matchesTab({ state: 'awaiting_approval' }, 'needs', false)).toBe(true)
    expect(matchesTab({ state: 'escalated' }, 'needs', true)).toBe(false)
    expect(matchesTab({ state: 'remediating' }, 'active', false)).toBe(true)
    expect(matchesTab({ state: 'resolved' }, 'resolved', false)).toBe(true)
    expect(matchesTab({ state: 'escalated' }, 'resolved', false)).toBe(false)
  })
})
