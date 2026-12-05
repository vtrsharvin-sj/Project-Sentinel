import { describe, expect, it } from 'vitest'
import { DEFAULT_GUARD_CONFIG, MANAGED_LABEL, Safeguards, decide } from './safeguards'

const managed = { [MANAGED_LABEL]: 'true' }
const cfg = DEFAULT_GUARD_CONFIG

describe('safeguards decision order (port of safeguards.py)', () => {
  it('refuses a target that is not labelled managed (checked first)', () => {
    expect(decide('restart', 'x', null, [], false, 0, cfg).kind).toBe('refuse')
    expect(decide('restart', 'x', { [MANAGED_LABEL]: 'false' }, [], false, 0, cfg).kind).toBe('refuse')
    expect(decide('format_disk', 'x', null, [], false, 0, cfg).reason).toContain('sentinel.managed')
  })

  it('refuses an action outside the allowlist', () => {
    const d = decide('format_disk', 'gateway', managed, [], true, 0, cfg)
    expect(d).toMatchObject({ kind: 'refuse' })
    expect(d.reason).toContain('allowlist')
  })

  it('needs approval for rollback and isolate only', () => {
    expect(decide('rollback', 'orders-api', managed, [], false, 0, cfg).kind).toBe('needs_approval')
    expect(decide('isolate', 'redis', managed, [], false, 0, cfg).kind).toBe('needs_approval')
    expect(decide('restart', 'redis', managed, [], false, 0, cfg).kind).toBe('allow')
    expect(decide('scale', 'orders-api', managed, [], false, 0, cfg).kind).toBe('allow')
    expect(decide('rollback', 'orders-api', managed, [], true, 0, cfg).kind).toBe('allow')
  })

  it('rate limits: 5 actions per 300 s window, with the time until a slot frees', () => {
    const hist = [10, 20, 30, 40, 50].map((t, i) => ({ t, target: `svc${i}` }))
    const d = decide('restart', 'new', managed, hist, false, 100, cfg)
    expect(d.kind).toBe('defer')
    expect(d.reason).toContain('rate limit')
    expect(d.retryAfter).toBe(10 + 300 - 100)
    expect(decide('restart', 'new', managed, hist, false, 400, cfg).kind).toBe('allow')
  })

  it('cool-down: the same target must wait 60 s, other targets need not', () => {
    const hist = [{ t: 100, target: 'orders-api' }]
    const d = decide('restart', 'orders-api', managed, hist, false, 130, cfg)
    expect(d).toMatchObject({ kind: 'defer', retryAfter: 30 })
    expect(decide('restart', 'redis', managed, hist, false, 130, cfg).kind).toBe('allow')
    expect(decide('restart', 'orders-api', managed, hist, false, 161, cfg).kind).toBe('allow')
  })

  it('dry-run records instead of applying, but only after every other check passed', () => {
    const dry = { ...cfg, dryRun: true }
    expect(decide('restart', 'redis', managed, [], false, 0, dry).kind).toBe('dry_run')
    expect(decide('rollback', 'redis', managed, [], false, 0, dry).kind).toBe('needs_approval')
    expect(decide('format_disk', 'redis', managed, [], false, 0, dry).kind).toBe('refuse')
  })

  it('Safeguards class: labels only for the four managed services, dry-run toggle, history', () => {
    const g = new Safeguards()
    expect(g.check('restart', 'orders-api', false, 0).kind).toBe('allow')
    expect(g.check('restart', 'billing', false, 0).kind).toBe('refuse')
    g.recordApplied('restart', 'orders-api', 10)
    expect(g.check('restart', 'orders-api', false, 20).kind).toBe('defer')
    g.setDryRun(true)
    expect(g.dryRun).toBe(true)
    expect(g.check('restart', 'redis', false, 20).kind).toBe('dry_run')
  })
})
