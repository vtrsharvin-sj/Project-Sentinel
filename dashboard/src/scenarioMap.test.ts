import { describe, expect, it } from 'vitest'
import {
  AI_FAULT_TYPES,
  REAL_FAULTS,
  SAMPLE_PROBLEMS,
  auditNote,
  cleanText,
  describePlan,
  mapScenarioToFault,
  matchDescription,
  validateAuthored,
} from './scenarioMap'

const GOOD = {
  name: 'Checkout memory leak',
  narrative: 'After the 3 pm release the checkout service keeps memory it should free.',
  service: 'orders-api',
  fault_type: 'memory_leak',
  severity: 4,
  expected_root_cause: 'A release introduced an unbounded cache in orders-api.',
  plausible_fixes: ['rollback', 'restart'],
}

describe('mapScenarioToFault', () => {
  it.each([
    ['cpu_hog', 'cpu_hog'],
    ['memory_leak', 'memory_hog'],
    ['latency', 'latency'],
    ['crash', 'crash'],
    ['dependency_down', 'database_failure'],
    ['bad_deploy', 'bad_deployment'],
  ])('maps %s to the real %s injector with no caveat', (ai, real) => {
    const m = mapScenarioToFault(ai)
    expect(m.fault).toBe(real)
    expect(m.exact).toBe(true)
    expect(m.note).toBeNull()
  })

  it.each(['disk_full', 'pool_exhaustion', 'dns_timeout', 'cache_eviction'])(
    'maps the novel type %s to a real fault and says so honestly',
    (ai) => {
      const m = mapScenarioToFault(ai)
      expect((REAL_FAULTS as readonly string[]).includes(m.fault)).toBe(true)
      expect(m.exact).toBe(false)
      expect(m.note).toMatch(/closest real fault we can inject: /)
    },
  )

  it('names the real fault in the note', () => {
    expect(mapScenarioToFault('disk_full').note).toContain('closest real fault we can inject: Take the database down')
    expect(mapScenarioToFault('dns_timeout').note).toContain('closest real fault we can inject: Slow responses')
  })

  it('always returns an allowlisted scenario, even for unknown input', () => {
    for (const t of [...AI_FAULT_TYPES, 'rm -rf /', '', '__proto__', 'CPU_HOG']) {
      expect((REAL_FAULTS as readonly string[]).includes(mapScenarioToFault(t).fault)).toBe(true)
    }
    expect(mapScenarioToFault('rm -rf /').exact).toBe(false)
  })

  it('picks the container: database for dependency faults, orders-api otherwise, gateway when named', () => {
    expect(mapScenarioToFault('dependency_down', 'postgres').target).toBe('postgres')
    expect(mapScenarioToFault('memory_leak', 'orders-api').target).toBe('orders-api')
    expect(mapScenarioToFault('latency', 'gateway').target).toBe('gateway')
    expect(mapScenarioToFault('bad_deploy', 'orders-api').target).toBe('orders-api')
  })

  it('never aims at a container without a fault endpoint, and says when it changed the target', () => {
    const redis = mapScenarioToFault('crash', 'redis')
    expect(redis.target).toBe('orders-api')
    expect(redis.targetNote).toMatch(/redis cannot be broken this way/)
    const db = mapScenarioToFault('bad_deploy', 'postgres')
    expect(db.target).toBe('orders-api')
    expect(db.targetNote).toMatch(/orders-api will be used instead of postgres/)
    const dep = mapScenarioToFault('dependency_down', 'redis')
    expect(dep.target).toBe('postgres')
    expect(dep.targetNote).not.toBeNull()
    expect(mapScenarioToFault('crash', 'orders-api').targetNote).toBeNull()
  })
})

describe('describePlan', () => {
  it('states what is done to which container and that approval is needed only for a bad update', () => {
    const p = describePlan({ fault: 'database_failure', target: 'postgres' })
    expect(p.headline).toContain('postgres')
    expect(p.managedOnly).toBe(true)
    expect(p.needsApproval).toBe(false)
    expect(describePlan({ fault: 'bad_deployment', target: 'orders-api' }).needsApproval).toBe(true)
    for (const f of REAL_FAULTS) {
      const plan = describePlan({ fault: f, target: 'orders-api' })
      expect(plan.steps.length).toBeGreaterThanOrEqual(3)
    }
  })
})

describe('validateAuthored', () => {
  it('accepts a good scenario and normalises it', () => {
    const v = validateAuthored({ ...GOOD, service: 'Orders API', fault_type: 'Memory-Leak', severity: 9.2 })
    expect(v.ok).toBe(true)
    if (v.ok) {
      expect(v.value.service).toBe('orders-api')
      expect(v.value.fault_type).toBe('memory_leak')
      expect(v.value.severity).toBe(5)
    }
  })

  it('accepts the `fault` alias the backend also allows', () => {
    const { fault_type: _f, ...rest } = GOOD
    expect(validateAuthored({ ...rest, fault: 'crash' }).ok).toBe(true)
  })

  it.each([
    ['unknown fault', { ...GOOD, fault_type: 'meteor' }],
    ['unknown service', { ...GOOD, service: 'payroll' }],
    ['no fixes', { ...GOOD, plausible_fixes: ['format_disk'] }],
    ['missing text', { ...GOOD, name: '   ' }],
    ['bad severity', { ...GOOD, severity: 'high' }],
    ['not an object', 'text'],
    ['array', []],
    ['null', null],
  ])('rejects %s', (_label, raw) => {
    expect(validateAuthored(raw).ok).toBe(false)
  })

  it('strips markup and control characters and truncates long text', () => {
    const v = validateAuthored({ ...GOOD, name: '<b>Hello</b>\u0000 <script>x</script>world', narrative: 'n'.repeat(900) })
    expect(v.ok).toBe(true)
    if (v.ok) {
      expect(v.value.name).not.toMatch(/[<>\u0000]/)
      expect(v.value.narrative.length).toBe(600)
    }
    expect(cleanText('<scr<b>ipt>alert(1)', 50)).not.toMatch(/[<>]/)
  })
})

describe('auditNote', () => {
  it('is a short summary of the scenario, at most 200 characters, never the prompt', () => {
    const v = validateAuthored({ ...GOOD, name: 'N'.repeat(60) })
    if (!v.ok) throw new Error('fixture invalid')
    const note = auditNote(v.value, mapScenarioToFault('memory_leak', 'orders-api'))
    expect(note.length).toBeLessThanOrEqual(200)
    expect(note).toContain('AI-authored')
    expect(note).toContain('memory_hog')
    expect(auditNote(v.value, mapScenarioToFault('memory_leak'), true)).toContain('basic matching')
  })
})

describe('matchDescription (offline fallback)', () => {
  it.each([
    ['The CPU is at 100% and a runaway job is spinning', 'cpu_hog'],
    ['My checkout service leaks memory and runs out of memory', 'memory_leak'],
    ['Every page is very slow, high latency', 'latency'],
    ['The orders service crashed and is not running', 'crash'],
    ['The database is down, connection refused', 'dependency_down'],
    ['Errors started right after the new release was deployed', 'bad_deploy'],
  ])('maps "%s" onto %s', (text, fault) => {
    const m = matchDescription(text)
    expect(m.guessed).toBe(false)
    expect(m.scenario.fault_type).toBe(fault)
    expect(validateAuthored(m.scenario).ok).toBe(true)
  })

  it('maps the Lab-style novel problems onto an honest closest fault', () => {
    const disk = matchDescription('the database disk is full, no space left')
    expect(disk.scenario.fault_type).toBe('disk_full')
    expect(mapScenarioToFault(disk.scenario.fault_type, disk.scenario.service).fault).toBe('database_failure')
  })

  it('guesses a generic slowdown when nothing matches, and says so', () => {
    const m = matchDescription('banana purple elephant')
    expect(m.guessed).toBe(true)
    expect(m.scenario.fault_type).toBe('latency')
    expect(m.scenario.name).toBe('Unclassified slowdown')
  })

  it('reads severity words and never throws on odd input', () => {
    expect(matchDescription('critical outage, the cpu is spinning').scenario.severity).toBe(5)
    expect(matchDescription('a minor slow page').scenario.severity).toBe(2)
    expect(() => matchDescription('')).not.toThrow()
    expect(() => matchDescription('<script>alert(1)</script>'.repeat(50))).not.toThrow()
  })

  it('handles each sample sentence', () => {
    for (const s of SAMPLE_PROBLEMS) {
      const m = matchDescription(s)
      expect(m.guessed).toBe(false)
      expect((REAL_FAULTS as readonly string[]).includes(mapScenarioToFault(m.scenario.fault_type, m.scenario.service).fault)).toBe(true)
    }
  })
})
