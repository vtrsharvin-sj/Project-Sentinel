import { SentinelAgent, type AgentConfig } from './agent'
import type { RunRecord } from './record'
import type { Scenario } from './types'

export interface RunOptions {
  seed: number
  config?: Partial<AgentConfig>
  /** Safety stop in simulated seconds (default 1500). */
  maxSeconds?: number
}

/**
 * Run one scenario to its end without a UI. Approvals are answered automatically
 * (auto-approve unless the config says otherwise), which makes the run fully deterministic.
 */
export function runScenario(scenario: Scenario, opts: RunOptions): { agent: SentinelAgent; record: RunRecord } {
  const agent = new SentinelAgent(scenario, { seed: opts.seed, config: { approval: 'auto-approve', ...opts.config } })
  const limit = opts.maxSeconds ?? 1500
  let n = 0
  while (!agent.finished && n < limit) {
    agent.tick()
    n++
  }
  if (!agent.finished) agent.stop()
  const record = agent.toRecord(`run-${scenario.id}-${opts.seed}`, '2026-01-01T00:00:00.000Z')
  return { agent, record }
}

/** Run a healthy system for `seconds` and return the agent (used to check there are no false alarms). */
export function runHealthy(scenario: Scenario, seed: number, seconds: number): SentinelAgent {
  const healthy: Scenario = { ...scenario, fault: { ...scenario.fault, onsetSeconds: seconds + 100 } }
  const agent = new SentinelAgent(healthy, { seed, config: { undetectedAfterSeconds: 10_000, maxSecondsAfterOnset: 100_000 } })
  for (let i = 0; i < seconds; i++) agent.tick()
  return agent
}
