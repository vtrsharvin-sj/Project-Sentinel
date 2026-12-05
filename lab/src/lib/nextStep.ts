import type { UiPhase } from '../engine/agent'
import type { Approval, Outcome } from '../engine/record'

/**
 * The "What to do next" hint: always names the next click. Pure function so it is easy to test.
 */
export interface NextStepInput {
  started: boolean
  running: boolean
  finished: boolean
  phase: UiPhase
  /** Seconds until the fault is injected (<= 0 once it started). */
  secondsToOnset: number
  outcome: Outcome
  pendingApproval: Approval | null
  dryRun: boolean
  aiAsked: boolean
  /** Simulated seconds left before an escalated or finished run closes by itself. */
  hasAiAnswer: boolean
  speed: number
}

export type NextAction = 'start' | 'resume' | 'approve' | 'ask-ai' | 'run-ai' | 'history' | 'reset' | 'faster'

export interface NextStep {
  title: string
  body: string
  action?: { id: NextAction; label: string }
}

export function nextStep(s: NextStepInput): NextStep {
  if (s.finished) {
    switch (s.outcome) {
      case 'recovered':
        return { title: 'Run finished: recovered', body: 'Sentinel fixed it and the run is saved. Next: open the run in History to compare it with others, or pick another scenario and press Reset.', action: { id: 'history', label: 'Open History' } }
      case 'escalated':
        return { title: 'Run finished: handed to a person', body: s.hasAiAnswer ? 'Nothing fixed this run. Press Reset to try again, perhaps approving the actions this time.' : 'Sentinel could not fix this one. Next: press Reset and run it again, or open History to see why.', action: { id: 'reset', label: 'Reset and try again' } }
      case 'dry_run':
        return { title: 'Run finished: practice mode', body: 'Dry-run was on, so Sentinel only wrote down its plan. Turn Dry-run off and press Reset to let it act.', action: { id: 'reset', label: 'Reset' } }
      case 'undetected':
        return { title: 'Run finished: nothing noticed', body: 'This problem was too mild for the detector to raise an alert. Press Reset and try a stronger scenario.', action: { id: 'reset', label: 'Reset' } }
      default:
        return { title: 'Run stopped', body: 'You ended the run. It is saved in History. Press Reset to start a new one.', action: { id: 'reset', label: 'Reset' } }
    }
  }
  if (!s.started) {
    return { title: 'Press Start', body: 'The healthy system is already on screen. Press Start to inject the problem and watch Sentinel react. Or press Step to move one second at a time.', action: { id: 'start', label: 'Start the run' } }
  }
  if (!s.running) {
    return { title: 'Paused', body: 'Press Resume to continue, or Step to advance one second at a time.', action: { id: 'resume', label: 'Resume' } }
  }
  switch (s.phase) {
    case 'awaiting_approval':
      return {
        title: 'Your decision is needed',
        body: s.pendingApproval ? `Sentinel wants to ${s.pendingApproval.action} ${s.pendingApproval.target}. Check the blast radius in the approval card, then click Approve or Reject. The clock keeps running.` : 'Click Approve or Reject on the approval card.',
        action: { id: 'approve', label: 'Go to the approval card' },
      }
    case 'escalated':
      return s.hasAiAnswer
        ? { title: 'Sentinel gave up. Try the AI idea', body: "The AI has an opinion. If you agree, click \"Execute AI's suggested action\". It still has to pass the safeguards.", action: { id: 'run-ai', label: "Execute AI's suggested action" } }
        : { title: 'Sentinel handed this to you', body: 'Its allowed actions did not fix it. Next: click "Ask AI to diagnose" for a second opinion.', action: { id: 'ask-ai', label: 'Ask AI to diagnose' } }
    case 'dry_run':
      return { title: 'Practice mode', body: 'Sentinel recorded what it would do. Read the plan in the Decisions panel, then turn off Dry-run and press Reset.', action: { id: 'reset', label: 'Reset' } }
    case 'recovered':
      return { title: 'Recovered', body: 'Sentinel checked and the service is healthy. The run closes in a few seconds and is saved to History. Meanwhile, hover over the charts to see the recovery.', action: { id: 'history', label: 'Open History' } }
    case 'acting':
    case 'verifying':
      return { title: 'Sentinel is checking its work', body: 'It waits for the numbers to settle before it declares success. Nothing to click. Speed up with 16x to skip the wait.', action: s.speed < 16 ? { id: 'faster', label: 'Go 16x' } : undefined }
    case 'diagnosing':
    case 'deciding':
    case 'deferred':
      return { title: 'Sentinel is working it out', body: 'Next: read the Decisions panel. Or click "Ask AI to diagnose" for a second opinion to compare with the rules.', action: { id: 'ask-ai', label: 'Ask AI to diagnose' } }
    default:
      break
  }
  if (s.secondsToOnset > 0) {
    return { title: 'Healthy baseline', body: `All four services are healthy. The problem is injected in about ${Math.ceil(s.secondsToOnset)} simulated seconds. Watch the charts or go faster.`, action: s.speed < 16 ? { id: 'faster', label: 'Go 16x' } : undefined }
  }
  return { title: 'Problem injected: watching', body: 'Sentinel needs a few readings before it is sure something is wrong, so there is nothing to click yet. Look at the charts: the numbers just moved.', action: s.speed < 16 ? { id: 'faster', label: 'Go 16x' } : undefined }
}
