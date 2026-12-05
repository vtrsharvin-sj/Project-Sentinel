import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import ComparisonBars from './ComparisonBars'
import PipelineStages from './PipelineStages'
import { stageStatuses } from '../demo'

describe('stageStatuses', () => {
  it('marks finished stages done, the first unfinished running, the rest pending', () => {
    const s = stageStatuses({ detect: 1, diagnose: 2, decide: null }, true)
    expect(s.detect).toBe('done')
    expect(s.diagnose).toBe('done')
    expect(s.decide).toBe('running')
    expect(s.act).toBe('pending')
  })
  it('has no running stage when not running', () => {
    expect(stageStatuses({}, false).detect).toBe('pending')
  })
})

describe('PipelineStages', () => {
  it('renders six stages with done time, live running timer and pending dash', () => {
    render(
      <PipelineStages
        stages={{ detect: 2.5, diagnose: null }}
        marks={{ detect: 2.5, diagnose: null }}
        running
        elapsed={6}
      />,
    )
    expect(document.querySelectorAll('[data-stage]').length).toBe(6)
    expect(screen.getByTestId('time-detect').textContent).toBe('2.5s')
    expect(document.querySelector('[data-stage="diagnose"]')?.getAttribute('data-status')).toBe('running')
    expect(screen.getByTestId('time-diagnose').textContent).toBe('3.5s')
    expect(screen.getByTestId('time-record').textContent).toBe('–')
  })
})

describe('ComparisonBars', () => {
  it('shows seconds and percent faster and scales the manual bar to 100%', () => {
    render(<ComparisonBars ttr={30} baseline={300} savedSeconds={270} percentFaster={90} />)
    expect(screen.getByTestId('verdict').textContent).toBe('270.0 seconds / 90.0% faster')
    expect((screen.getByTestId('bar-manual') as HTMLElement).style.width).toBe('100%')
    expect((screen.getByTestId('bar-sentinel') as HTMLElement).style.width).toBe('10%')
  })
  it('reports when there is no recovery', () => {
    render(<ComparisonBars ttr={null} baseline={300} />)
    expect(screen.getByTestId('verdict').textContent).toBe('No recovery to compare')
  })
})
