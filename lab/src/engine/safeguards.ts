import { ACTIONS, type ActionType } from './types'

/**
 * Port of backend/sentinel/safeguards.py. Decision order is the original one:
 * managed check, allowlist, approval for sensitive actions, rate limit, cool-down, dry-run.
 */
export const MANAGED_LABEL = 'sentinel.managed'
export const ALLOWLIST: ReadonlySet<string> = new Set<string>(ACTIONS)
export const SENSITIVE_ACTIONS: ReadonlySet<string> = new Set<string>(['rollback', 'isolate'])

export type GuardKind = 'allow' | 'defer' | 'refuse' | 'needs_approval' | 'dry_run'

export interface GuardDecision {
  kind: GuardKind
  reason: string
  /** Seconds to wait; only for `defer`. */
  retryAfter?: number
}

export interface GuardConfig {
  rateLimitActions: number
  rateLimitWindow: number
  coolDownSeconds: number
  dryRun: boolean
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
  rateLimitActions: 5,
  rateLimitWindow: 300,
  coolDownSeconds: 60,
  dryRun: false,
}

export interface AppliedAction {
  t: number
  target: string
}

/** Pure decision over (action, labels, history, approved, now, config). */
export function decide(
  actionType: string,
  target: string,
  labels: Record<string, string> | null,
  history: AppliedAction[],
  approved: boolean,
  now: number,
  config: GuardConfig,
): GuardDecision {
  if (!labels || String(labels[MANAGED_LABEL] ?? '').toLowerCase() !== 'true') {
    return { kind: 'refuse', reason: `target '${target}' is not labelled ${MANAGED_LABEL}=true` }
  }
  if (!ALLOWLIST.has(actionType)) {
    return { kind: 'refuse', reason: `action type '${actionType}' is not in the allowlist` }
  }
  if (SENSITIVE_ACTIONS.has(actionType) && !approved) {
    return { kind: 'needs_approval', reason: `'${actionType}' is a sensitive action and needs approval` }
  }
  const windowStart = now - config.rateLimitWindow
  const inWindow = history.filter((h) => h.t > windowStart && h.t <= now).map((h) => h.t).sort((a, b) => a - b)
  if (inWindow.length >= config.rateLimitActions) {
    const freeAt = inWindow[inWindow.length - config.rateLimitActions] + config.rateLimitWindow
    return { kind: 'defer', reason: 'rate limit reached', retryAfter: Math.max(0, freeAt - now) }
  }
  const last = history.filter((h) => h.target === target && h.t <= now).reduce<number | null>((m, h) => (m === null || h.t > m ? h.t : m), null)
  if (last !== null && now - last < config.coolDownSeconds) {
    return { kind: 'defer', reason: `cool-down active for '${target}'`, retryAfter: last + config.coolDownSeconds - now }
  }
  if (config.dryRun) return { kind: 'dry_run', reason: 'dry-run mode: action recorded but not applied' }
  return { kind: 'allow', reason: '' }
}

export class Safeguards {
  readonly history: AppliedAction[] = []
  config: GuardConfig

  constructor(config: Partial<GuardConfig> = {}) {
    this.config = { ...DEFAULT_GUARD_CONFIG, ...config }
  }

  get dryRun(): boolean {
    return this.config.dryRun
  }

  setDryRun(v: boolean): void {
    this.config = { ...this.config, dryRun: v }
  }

  /** In the Lab every simulated service carries the managed label. Unknown names carry none. */
  labelsOf(target: string): Record<string, string> | null {
    return ['gateway', 'orders-api', 'postgres', 'redis'].includes(target) ? { [MANAGED_LABEL]: 'true' } : null
  }

  check(action: ActionType | string, target: string, approved: boolean, now: number): GuardDecision {
    return decide(action, target, this.labelsOf(target), this.history, approved, now, this.config)
  }

  recordApplied(action: ActionType, target: string, now: number): void {
    void action
    this.history.push({ t: now, target })
  }
}
