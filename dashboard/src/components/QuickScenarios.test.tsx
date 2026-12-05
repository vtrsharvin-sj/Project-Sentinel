import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QuickScenarioRow } from './QuickScenarios'
import { QUICK_SCENARIOS, disabledReason, openIncidents } from '../quickScenarios'

afterEach(cleanup)

const base = { signedIn: true, demoRunning: false, openCount: 0 }

function setup(over: Partial<Parameters<typeof QuickScenarioRow>[0]> = {}) {
  const onRun = vi.fn()
  render(<QuickScenarioRow {...base} onRun={onRun} {...over} />)
  return onRun
}

describe('quick scenario definitions', () => {
  it('has the six real scenarios with a plain label, tooltip and time estimate', () => {
    expect(QUICK_SCENARIOS.map((s) => s.id)).toEqual(['cpu_hog', 'memory_hog', 'latency', 'crash', 'database_failure', 'bad_deployment'])
    for (const s of QUICK_SCENARIOS) {
      expect(s.label).not.toMatch(/_/)
      expect(s.tooltip.length).toBeGreaterThan(20)
      expect(s.estimate).toMatch(/min/)
    }
    expect(QUICK_SCENARIOS.filter((s) => s.needsApproval).map((s) => s.id)).toEqual(['bad_deployment'])
  })
})

describe('disabledReason', () => {
  it('is null when everything is fine', () => {
    expect(disabledReason(base)).toBeNull()
  })
  it('explains each blocker in plain language, signing in first', () => {
    expect(disabledReason({ ...base, signedIn: false, demoRunning: true, openCount: 3 })).toMatch(/Sign in/)
    expect(disabledReason({ ...base, demoRunning: true, openCount: 3 })).toMatch(/already running/)
    expect(disabledReason({ ...base, openCount: 1 })).toMatch(/One problem is still open/)
    expect(disabledReason({ ...base, openCount: 4 })).toMatch(/4 problems are still open/)
    expect(disabledReason({ ...base, demoAvailable: false })).toMatch(/not available/)
  })
  it('counts only active incidents that are not early-warning predictions', () => {
    const list = [
      { id: 1, state: 'resolved' },
      { id: 2, state: 'escalated' },
      { id: 3, state: 'investigating' },
      { id: 4, state: 'open', type: 'predicted' },
      { id: 5, state: 'awaiting_approval' },
    ]
    expect(openIncidents(list as never).map((i) => i.id)).toEqual([3, 5])
  })
})

describe('QuickScenarioRow', () => {
  it('shows six enabled buttons with icons, labels and estimates', () => {
    setup()
    for (const s of QUICK_SCENARIOS) {
      const b = screen.getByTestId(`quick-${s.id}`)
      expect(b).toBeEnabled()
      expect(b).toHaveTextContent(s.label)
      expect(b).toHaveTextContent(s.estimate)
      expect(b.querySelector('svg')).not.toBeNull()
    }
    expect(screen.queryByTestId('quick-scenarios-why')).toBeNull()
    expect(screen.getAllByRole('tooltip')).toHaveLength(6)
  })

  it('asks for confirmation and runs only after the operator agrees', () => {
    const onRun = setup()
    fireEvent.click(screen.getByTestId('quick-crash'))
    expect(onRun).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Crash a service?')
    expect(screen.getByRole('alertdialog')).toHaveTextContent('live demo application')
    fireEvent.click(screen.getByText('Yes, run it'))
    expect(onRun).toHaveBeenCalledExactlyOnceWith('crash')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('does nothing when the operator cancels', () => {
    const onRun = setup()
    fireEvent.click(screen.getByTestId('quick-cpu_hog'))
    fireEvent.click(screen.getByText('Not now'))
    expect(onRun).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('warns in the dialog that a bad update needs approval', () => {
    setup()
    fireEvent.click(screen.getByTestId('quick-bad_deployment'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('asks for your OK')
  })

  it.each([
    ['not signed in', { signedIn: false }, /Sign in/],
    ['a demo is running', { demoRunning: true }, /already running/],
    ['incidents are open', { openCount: 2 }, /2 problems are still open/],
  ])('disables every button with a visible reason when %s', (_n, over, text) => {
    const onRun = setup(over)
    for (const s of QUICK_SCENARIOS) expect(screen.getByTestId(`quick-${s.id}`)).toBeDisabled()
    expect(screen.getByTestId('quick-scenarios-why')).toHaveTextContent(text)
    fireEvent.click(screen.getByTestId('quick-cpu_hog'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(onRun).not.toHaveBeenCalled()
    expect(screen.getByRole('group', { name: 'Quick scenarios' }).getAttribute('aria-describedby')).toBe('quick-scenarios-why')
  })

  it('marks the running scenario', () => {
    setup({ demoRunning: true, activeId: 'latency' })
    expect(screen.getByTestId('quick-latency').className).toContain('active')
  })
})
