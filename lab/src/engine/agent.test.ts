import { describe, expect, it } from 'vitest'
import { SentinelAgent } from './agent'
import { runScenario } from './runner'
import { SCENARIOS, getScenario } from './scenarios'
import { verify } from './verifier'
import { DetectorCore } from './detector'
import type { Scenario, Tick } from './types'

const sc = (id: string): Scenario => getScenario(id) as Scenario

describe('every library scenario recovers or escalates as expected', () => {
  it.each(SCENARIOS.map((s) => [s.id, s.expectation] as const))('%s -> %s', (id, expectation) => {
    const { record, agent } = runScenario(sc(id), { seed: 21 })
    if (expectation === 'recovers') {
      expect(record.outcome).toBe('recovered')
      expect(record.ttr).not.toBeNull()
      expect(record.mttd).not.toBeNull()
      expect(record.faultStillPresent).toBe(false) // ground truth agrees with the verifier
      expect(record.times.detectedT).toBeGreaterThanOrEqual(record.times.onsetT)
      expect((record.times.actedT ?? 0) > (record.times.detectedT ?? 1e9)).toBe(true)
      expect((record.times.recoveredT ?? 0) > (record.times.actedT ?? 1e9)).toBe(true)
      expect(agent.work?.incident.state).toBe('resolved')
    } else {
      expect(record.outcome).toBe('escalated')
      expect(record.ttr).toBeNull()
      expect(record.faultStillPresent).toBe(true)
      expect(record.decisions.some((d) => d.stage === 'escalate')).toBe(true)
    }
  })

  it('picks the right target and action for the root cause, not for the loudest symptom', () => {
    const expected: Record<string, [string, string]> = {
      cpu_hog: ['restart', 'orders-api'],
      memory_leak: ['restart', 'orders-api'],
      latency: ['restart', 'orders-api'],
      crash: ['restart', 'orders-api'],
      dependency_down: ['restart', 'postgres'],
      bad_deploy: ['rollback', 'orders-api'],
      disk_full: ['restart', 'postgres'],
      pool_exhaustion: ['restart', 'orders-api'],
      dns_timeout: ['restart', 'orders-api'],
      cache_eviction: ['restart', 'redis'],
    }
    for (const [id, [action, target]] of Object.entries(expected)) {
      const { record } = runScenario(sc(id), { seed: 5 })
      const first = record.actions[0]
      expect([id, first.action, first.target]).toEqual([id, action, target])
    }
  })

  it('the corrupted-volume scenario tries restart, then isolate, then hands over to a person', () => {
    const { record } = runScenario(sc('corrupted_volume'), { seed: 3 })
    expect(record.actions.map((a) => `${a.action}:${a.result}`)).toEqual(['restart:applied', 'isolate:applied'])
    expect(record.outcome).toBe('escalated')
    expect(record.attempts).toBe(2)
  })
})

describe('determinism', () => {
  it('the same scenario and seed give an identical run record', () => {
    const a = runScenario(sc('memory_leak'), { seed: 99 }).record
    const b = runScenario(sc('memory_leak'), { seed: 99 }).record
    expect(a).toEqual(b)
  })
  it('different seeds give different noise and slightly different timings', () => {
    const ttrs = new Set([1, 2, 3, 4, 5, 6].map((seed) => runScenario(sc('cpu_hog'), { seed }).record.ttr))
    expect(ttrs.size).toBeGreaterThan(1)
  })
})

describe('approvals', () => {
  it('a rollback waits for a person: manual mode pauses on the approval card with its blast radius', () => {
    const agent = new SentinelAgent(sc('bad_deploy'), { seed: 4, config: { approval: 'manual' } })
    let n = 0
    while (!agent.pendingApproval && n++ < 200) agent.tick()
    const ap = agent.pendingApproval
    expect(ap).toMatchObject({ action: 'rollback', target: 'orders-api', status: 'pending' })
    expect(ap?.blast.affected).toEqual(['gateway'])
    expect(agent.phase).toBe('awaiting_approval')
    expect(agent.actions).toHaveLength(0) // nothing applied yet
    for (let i = 0; i < 20; i++) agent.tick()
    expect(agent.actions).toHaveLength(0) // still waiting; the system keeps degrading meanwhile
    agent.approve(ap!.id)
    for (let i = 0; i < 80 && !agent.finished; i++) agent.tick()
    expect(agent.actions[0]).toMatchObject({ action: 'rollback', result: 'applied' })
    expect(agent.outcome).toBe('recovered')
  })

  it('rejecting the rollback moves on to the next action in the order, and escalates when nothing is left', () => {
    const agent = new SentinelAgent(sc('bad_deploy'), { seed: 4, config: { approval: 'manual' } })
    let n = 0
    while (!agent.pendingApproval && n++ < 200) agent.tick()
    agent.reject(agent.pendingApproval!.id)
    n = 0
    while (!agent.finished && n++ < 600) agent.tick()
    // restart does not fix a bad deploy
    expect(agent.actions.map((a) => `${a.action}:${a.result}`)).toEqual(['rollback:rejected', 'restart:applied'])
    expect(agent.outcome).toBe('escalated')
    expect(agent.approvals[0].status).toBe('rejected')
  })

  it('auto-reject and an unanswered approval both end in escalation', () => {
    expect(runScenario(sc('bad_deploy'), { seed: 4, config: { approval: 'auto-reject' } }).record.outcome).toBe('escalated')
    const agent = new SentinelAgent(sc('bad_deploy'), { seed: 4, config: { approval: 'manual', approvalTimeoutSeconds: 30 } })
    let n = 0
    while (!agent.finished && n++ < 400) agent.tick()
    expect(agent.approvals[0].status).toBe('expired')
    expect(agent.outcome).toBe('escalated')
  })
})

describe('safeguards inside the loop', () => {
  it('dry-run records the plan but changes nothing', () => {
    const { record, agent } = runScenario(sc('cpu_hog'), { seed: 2, config: { dryRun: true } })
    expect(record.outcome).toBe('dry_run')
    expect(record.actions).toHaveLength(1)
    expect(record.actions[0].result).toBe('dry_run')
    expect(agent.sim.faultActive()).toBe(true)
  })

  it('cool-down defers a second action on the same target, then runs it', () => {
    // restart cannot fix this one, so the planner must act on orders-api again (scale) within 60 s of the restart
    const stubborn: Scenario = { ...sc('cpu_hog'), fault: { ...sc('cpu_hog').fault, unfixable: true } }
    const agent = new SentinelAgent(stubborn, { seed: 4, config: { stabilizationSeconds: 5 } })
    let n = 0
    while (!agent.finished && n++ < 800) agent.tick()
    const wait = agent.decisions.find((d) => d.stage === 'guard' && d.title.startsWith('Waiting'))
    expect(wait?.detail).toContain('cool-down')
    expect(agent.actions.map((a) => a.action)).toEqual(['restart', 'scale'])
    const gap = agent.actions[1].t - agent.actions[0].t
    expect(gap).toBeGreaterThanOrEqual(60)
  })
  it('refuses anything outside the managed allowlist: no action reaches the simulator', () => {
    const agent = new SentinelAgent(sc('cpu_hog'), { seed: 2 })
    expect(agent.guard.check('delete_everything', 'orders-api', true, 0).kind).toBe('refuse')
    expect(agent.guard.check('restart', 'billing-db', true, 0).kind).toBe('refuse')
  })
})

describe('manual and AI-suggested actions still go through the safeguards', () => {
  it('cannot act before an incident exists', () => {
    const agent = new SentinelAgent(sc('cpu_hog'), { seed: 2 })
    expect(agent.requestAction('restart', 'orders-api', 'user')).toMatchObject({ ok: false })
  })

  it("an AI-suggested rollback needs approval like any other, and can rescue an escalated run", () => {
    const agent = new SentinelAgent(sc('bad_deploy'), { seed: 6, config: { approval: 'auto-reject', escalationGraceSeconds: 400 } })
    let n = 0
    while (agent.phase !== 'escalated' && n++ < 600) agent.tick()
    expect(agent.phase).toBe('escalated')
    agent.setApprovalMode('manual')
    expect(agent.requestAction('rollback', 'orders-api', 'ai').ok).toBe(true)
    n = 0
    while (!agent.pendingApproval && n++ < 20) agent.tick()
    expect(agent.pendingApproval).toMatchObject({ action: 'rollback', origin: 'ai' })
    agent.approve(agent.pendingApproval!.id)
    n = 0
    while (agent.phase !== 'recovered' && n++ < 120) agent.tick()
    expect(agent.outcome).toBe('recovered')
    expect(agent.actions.at(-1)).toMatchObject({ action: 'rollback', origin: 'ai', result: 'applied' })
  })

  it('refuses a second request while one is awaiting approval or being verified', () => {
    const agent = new SentinelAgent(sc('bad_deploy'), { seed: 4, config: { approval: 'manual' } })
    let n = 0
    while (!agent.pendingApproval && n++ < 200) agent.tick()
    expect(agent.requestAction('restart', 'orders-api', 'user').ok).toBe(false)
  })
})

describe('verifier', () => {
  const tickWith = (patch: (t: Tick) => void): Tick => {
    const agent = new SentinelAgent(sc('cpu_hog'), { seed: 1 })
    const t = JSON.parse(JSON.stringify(agent.sim.lastTick)) as Tick
    patch(t)
    return t
  }

  it('passes when health is fine and nothing is left', () => {
    const latest = tickWith(() => undefined)
    const r = verify({ target: 'orders-api', alerts: [], detector: new DetectorCore(), latest, probe: () => true, isolated: new Set() })
    expect(r.resolved).toBe(true)
  })

  it('fails when the health probe fails, or an alert is still breaching', () => {
    const latest = tickWith((t) => (t.services.gateway.error_rate = 0.4))
    const detector = new DetectorCore()
    const ev = detector.process({ service: 'gateway', metric: 'error_rate', value: 0.4, t: 1 })
    const failing = verify({ target: 'orders-api', alerts: [ev[0].alert], detector, latest, probe: () => false, isolated: new Set() })
    expect(failing.resolved).toBe(false)
    expect(failing.detail).toContain('health check failing')
    expect(failing.remaining[0]).toMatchObject({ service: 'gateway', metric: 'error_rate' })
  })

  it('an isolated target is judged by its dependents and reported as contained', () => {
    const latest = tickWith(() => undefined)
    const ok = verify({ target: 'redis', alerts: [], detector: new DetectorCore(), latest, probe: () => true, isolated: new Set(['redis']) })
    expect(ok).toMatchObject({ resolved: true, contained: true })
    const bad = verify({ target: 'postgres', alerts: [], detector: new DetectorCore(), latest, probe: (s) => s !== 'orders-api', isolated: new Set(['postgres']) })
    expect(bad.resolved).toBe(false)
  })
})

describe('outcomes beyond the happy path', () => {
  it('when no alert is raised the run ends as undetected, never as a made-up recovery', () => {
    const mild: Scenario = { ...sc('latency'), fault: { ...sc('latency').fault, severity: 1 } }
    const { record } = runScenario(mild, { seed: 1, config: { undetectedAfterSeconds: 0 } })
    expect(record.outcome).toBe('undetected')
    expect(record.ttr).toBeNull()
    expect(record.mttd).toBeNull()
  })
  it('records the run for history: timeline, decisions, alerts, series, downtime', () => {
    const { record } = runScenario(sc('crash'), { seed: 8 })
    expect(record.timeline.map((e) => e.kind)).toEqual(expect.arrayContaining(['onset', 'detected', 'diagnosed', 'planned', 'acted', 'recovered']))
    expect(record.decisions.map((d) => d.stage)).toEqual(expect.arrayContaining(['detect', 'diagnose', 'plan', 'act', 'verify']))
    expect(record.alerts.length).toBeGreaterThan(0)
    expect(record.series.length).toBe(record.series.data.gateway.cpu_percent.length)
    expect(record.downtime.length).toBeGreaterThan(0)
    expect(record.downtimeSeconds).toBeGreaterThan(5)
    expect(record.logs.some((l) => l.service === 'sentinel')).toBe(true)
  })
})
