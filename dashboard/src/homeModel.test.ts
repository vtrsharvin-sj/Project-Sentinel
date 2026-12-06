import { describe, expect, it } from 'vitest'
import {
  activitySentence,
  buildActivity,
  headlineNumbers,
  humanDuration,
  nextSteps,
  budgetNote,
  serviceLine,
  statusBanner,
} from './homeModel'
import type { HomeState } from './homeModel'
import { GLOSSARY } from './glossary'

const healthy = (name: string) => ({ name, status: 'healthy' })
const base = (over: Partial<HomeState> = {}): HomeState => ({
  loaded: true,
  services: [healthy('a'), healthy('b'), healthy('c'), healthy('d')],
  incidents: [],
  approvals: [],
  acknowledged: {},
  health: { status: 'ok' },
  demoed: false,
  ...over,
})

describe('nextSteps', () => {
  it('shows a waiting card before any data arrives', () => {
    const s = nextSteps(base({ loaded: false, services: [], health: {} }))
    expect(s).toHaveLength(1)
    expect(s[0].title).toMatch(/Waiting for data/)
  })

  it('puts a pending approval first, linking to approvals', () => {
    const s = nextSteps(
      base({
        approvals: [{ id: 1, status: 'pending', impact_preview: { type: 'rollback' } }],
        incidents: [{ id: 9, state: 'escalated', root_candidate: 'orders-api' }],
      }),
    )
    expect(s[0].title).toBe('Review and approve the rollback')
    expect(s[0].to).toBe('/approvals')
    expect(s[1].title).toContain('orders-api')
    expect(s[1].to).toBe('/incidents/9')
  })

  it('shows one escalation card however many incidents escalated', () => {
    const one = nextSteps(base({ incidents: [{ id: 9, state: 'escalated', root_candidate: 'orders-api' }] }))
    expect(one.filter((x) => x.id.startsWith('escalated'))).toHaveLength(1)
    expect(one[0].to).toBe('/incidents/9')
    const many = nextSteps(base({ incidents: Array.from({ length: 26 }, (_, n) => ({ id: n + 1, state: 'escalated' as const })) }))
    expect(many.filter((x) => x.id.startsWith('escalated'))).toHaveLength(1)
    expect(many[0].title).toBe('26 problems are waiting for you')
    expect(many[0].to).toBe('/incidents?tab=needs')
  })

  it('ignores decided approvals and acknowledged escalations', () => {
    const s = nextSteps(
      base({
        approvals: [{ id: 1, status: 'approved' }],
        incidents: [{ id: 2, state: 'escalated' }],
        acknowledged: { '2': true },
        demoed: true,
      }),
    )
    expect(s.map((x) => x.id)).toEqual(['reliability', 'report'])
  })

  it('offers the demo when healthy and never demoed', () => {
    const s = nextSteps(base())
    expect(s[0].cta).toBe('Run demo')
    expect(s[0].to).toBe('/demo')
  })

  it('degraded backend yields a waiting step first', () => {
    const s = nextSteps(base({ health: { status: 'degraded' } }))
    expect(s[0].id).toBe('degraded')
  })

  it('never returns more than three cards', () => {
    const s = nextSteps(
      base({
        approvals: [{ id: 1, status: 'pending' }],
        incidents: [1, 2, 3].map((n) => ({ id: n, state: 'escalated' as const })),
        health: { status: 'degraded' },
      }),
    )
    expect(s.length).toBeLessThanOrEqual(3)
    expect(s.length).toBeGreaterThan(0)
  })
})

describe('statusBanner', () => {
  it('is green when everything is fine', () => {
    const b = statusBanner(base())
    expect(b.tone).toBe('healthy')
    expect(b.headline).toBe('Everything is running normally. Sentinel is watching 4 services.')
  })
  it('stays green when healthy services only have a low error budget', () => {
    const services = [
      { name: 'gateway', status: 'healthy', error_budget: { error_budget_remaining_pct: 0, error_budget_status: 'exhausted' } },
      { name: 'orders-api', status: 'healthy', error_budget: { error_budget_remaining_pct: 10, error_budget_status: 'low' } },
    ] as HomeState['services']
    const b = statusBanner(base({ services }))
    expect(b.tone).toBe('healthy')
    expect(b.headline).toContain('Everything is running normally')
  })
  it('is amber while Sentinel fixes a slow service', () => {
    const b = statusBanner(base({ services: [{ name: 'orders-api', status: 'degraded' }] }))
    expect(b.tone).toBe('warning')
    expect(b.headline).toBe('Sentinel is fixing a problem (orders-api is slow)')
  })
  it('is red and counts decisions', () => {
    const b = statusBanner(
      base({ approvals: [{ id: 1, status: 'pending' }], incidents: [{ id: 3, state: 'escalated' }] }),
    )
    expect(b.tone).toBe('critical')
    expect(b.headline).toBe('2 things need your decision')
  })
  it('uses the singular for one decision', () => {
    expect(statusBanner(base({ approvals: [{ id: 1, status: 'pending' }] })).headline).toBe('1 thing needs your decision')
  })
  it('is neutral before data loads', () => {
    expect(statusBanner(base({ loaded: false, services: [], health: {} })).tone).toBe('neutral')
  })
  it('warns when the backend is degraded', () => {
    expect(statusBanner(base({ health: { database: { status: 'error' } } as unknown as HomeState['health'] })).tone).toBe('warning')
  })
})

describe('activity sentences', () => {
  it('builds the restart-and-recovered sentence', () => {
    const s = activitySentence(
      { type: 'action_executed', incident_id: 5, payload: { type: 'restart', target: 'orders-api', status: 'executed', metric: 'CPU', value: 97.2 } },
      [{ id: 5, state: 'resolved', ttr_seconds: 38 }],
    )
    expect(s?.text).toBe('Sentinel restarted orders-api after CPU hit 97 - recovered in 38 s')
    expect(s?.tone).toBe('healthy')
  })
  it('handles failed actions and escalations', () => {
    expect(activitySentence({ type: 'action_executed', payload: { type: 'restart', target: 'x', status: 'failed' } })?.tone).toBe('warning')
    expect(activitySentence({ type: 'escalation', payload: {} }, [])?.text).toContain('asked a person')
  })
  it('skips noise such as llm calls', () => {
    expect(activitySentence({ type: 'llm_call', payload: {} })).toBeNull()
  })
  it('sorts newest first and respects the limit', () => {
    const audit = [1, 2, 3, 4].map((n) => ({ id: n, ts: n, type: 'escalation', payload: { target: `s${n}` } }))
    const out = buildActivity(audit, [], 2)
    expect(out.map((o) => o.id)).toEqual(['4', '3'])
  })
})

describe('helpers', () => {
  it('formats durations', () => {
    expect(humanDuration(38)).toBe('38 s')
    expect(humanDuration(125)).toBe('2 min 5 s')
    expect(humanDuration(null)).toBe('unknown')
  })
  it('describes a service in plain words', () => {
    expect(serviceLine({ name: 'a', status: 'healthy', metrics: { p95_latency_ms: 85 } }).line).toBe('Responding in 85 ms')
    expect(serviceLine({ name: 'a', status: 'down' }).label).toBe('Down')
  })
  it('computes headline numbers with missing data', () => {
    expect(headlineNumbers(undefined, undefined)).toEqual({ fixedAutomatically: null, avgTimeToFix: '-', downtimeAvoided: '-' })
    const n = headlineNumbers({ counts_by_state: { resolved: 4 }, autonomous_resolution_rate: 0.5, mean_time_to_recovery: 40 }, { total_downtime_avoided_seconds: 600 })
    expect(n.fixedAutomatically).toBe(2)
    expect(n.downtimeAvoided).toBe('10 min saved')
  })
  it('defines every required glossary term', () => {
    for (const id of ['root-cause', 'slo', 'error-budget', 'mttr', 'blast-radius', 'dry-run', 'rollback', 'isolate', 'z-score']) {
      expect(GLOSSARY).toHaveProperty(id)
    }
  })
})

describe('error budget is a reliability note, not a status', () => {
  it('keeps a healthy service Running normally and adds the note', () => {
    const s = {
      name: 'gateway',
      status: 'healthy',
      metrics: { p95_latency_ms: 12 },
      error_budget: { error_budget_remaining_pct: 10, error_budget_status: 'low' },
    } as HomeState['services'][number]
    const l = serviceLine(s)
    expect(l.label).toBe('Running normally')
    expect(l.tone).toBe('healthy')
    expect(l.line).toBe('Responding in 12 ms. Error budget low')
    expect(budgetNote({ ...s, error_budget: { error_budget_remaining_pct: 0, error_budget_status: 'exhausted' } })).toBe('Error budget used up')
    expect(budgetNote({ name: 'a', status: 'healthy' })).toBeNull()
  })
})
