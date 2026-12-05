import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it } from 'vitest'
import TryItButton from './TryIt'
import { humanDuration, plainResult, flowStep, RECOMMENDED_SCENARIO } from '../demo'

afterEach(cleanup)

function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname}|{(l.state as { autostart?: string } | null)?.autostart ?? ''}</div>
}

function setup() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <TryItButton variant="primary" testId="t">Try it now</TryItButton>
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Try it confirmation flow', () => {
  it('explains what will happen and does not navigate until confirmed', () => {
    setup()
    fireEvent.click(screen.getByTestId('t'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('never your real systems')
    expect(screen.getByRole('alertdialog')).toHaveTextContent('about 1 minute')
    expect(screen.getByTestId('where')).toHaveTextContent('/|')
  })

  it('cancel closes the dialog and stays put', () => {
    setup()
    fireEvent.click(screen.getByTestId('t'))
    fireEvent.click(screen.getByText('Not now'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByTestId('where').textContent).toBe('/|')
  })

  it('confirming opens the demo page with the recommended scenario', () => {
    setup()
    fireEvent.click(screen.getByTestId('t'))
    fireEvent.click(screen.getByText('Yes, start the demo'))
    expect(screen.getByTestId('where').textContent).toBe(`/demo|${RECOMMENDED_SCENARIO}`)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

describe('plainResult', () => {
  it('builds the plain-language sentence for a resolved run', () => {
    expect(
      plainResult({ scenario: 'cpu_hog', outcome: 'resolved', ttr: 44.2, comparison: { baseline_seconds: 900 } }),
    ).toBe('Sentinel fixed it in 44 s - a person would need about 15 min')
  })
  it('omits the comparison when there is no baseline', () => {
    expect(plainResult({ scenario: 'x', outcome: 'resolved', ttr: 12 })).toBe('Sentinel fixed it in 12 s')
  })
  it('explains non-resolved outcomes', () => {
    expect(plainResult({ scenario: 'x', outcome: 'escalated' })).toMatch(/handed it to a person/)
    expect(plainResult({ scenario: 'x', outcome: 'awaiting_approval' })).toMatch(/waiting for your OK/)
    expect(plainResult(undefined)).toBe('')
  })
  it('formats durations', () => {
    expect(humanDuration(125)).toBe('2 min 5 s')
    expect(humanDuration(null)).toBe('unknown time')
  })
  it('tracks the 3-step flow', () => {
    expect(flowStep(false, false)).toBe(1)
    expect(flowStep(true, false)).toBe(2)
    expect(flowStep(false, true)).toBe(3)
  })
})
