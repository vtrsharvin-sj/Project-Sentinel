import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { plainImpact } from '../components/ApprovalCard'
import { useStore } from '../store'
import Incidents from './Incidents'

afterEach(cleanup)

const renderList = () =>
  render(
    <MemoryRouter>
      <Incidents />
    </MemoryRouter>,
  )

describe('Incidents list (18.3)', () => {
  it('shows a friendly empty state when there are no incidents', () => {
    useStore.setState({ incidents: [], acknowledged: {} })
    renderList()
    expect(screen.getByText('No problems right now - Sentinel is watching')).toBeInTheDocument()
  })

  it('shows plain titles, words for severity and state, and filters by tab', () => {
    useStore.setState({
      acknowledged: {},
      incidents: [
        { id: 1, state: 'awaiting_approval', severity: 80, services: ['orders-api'], root_candidate: 'orders-api', created_ts: 1 },
        { id: 2, state: 'resolved', severity: 10, services: ['gateway'], root_candidate: 'gateway', created_ts: 2 },
      ],
    })
    renderList()
    // Starts on "Needs me" because one incident waits for approval.
    expect(screen.getByText('orders-api is having a problem')).toBeInTheDocument()
    expect(screen.getByText('Needs your approval')).toBeInTheDocument()
    expect(screen.getByText('Critical')).toBeInTheDocument()
    expect(screen.queryByText('gateway had a problem that is now fixed')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /Resolved/ }))
    expect(screen.getByText('Fixed automatically')).toBeInTheDocument()
    expect(screen.getByText('gateway had a problem that is now fixed')).toBeInTheDocument()
  })
})

describe('plainImpact', () => {
  it('describes the interruption in plain words', () => {
    expect(
      plainImpact({ action_type: 'restart', target: 'gateway', disruption: { max_seconds: 10 } }),
    ).toBe('Restarting will interrupt gateway for about 10 s.')
  })
})
