import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as proofModule from '../incidentProof'
import { escalatedProof, inProgressProof, resolvedProof } from '../proofFixture'
import IncidentProof from '../pages/IncidentProof'
import IncidentProofView from './IncidentProof'
import LatestRecoveryCard from './LatestRecoveryCard'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('IncidentProofView', () => {
  it('shows evidence, decision, safeguards, action, verification and timing for a resolved incident', () => {
    render(<IncidentProofView proof={resolvedProof()} />)
    expect(screen.getByTestId('proof-headline')).toHaveTextContent('orders-api recovered in 38 s - fixed automatically')
    const evidence = screen.getByTestId('proof-evidence')
    expect(within(evidence).getByText('0.79').tagName).toBe('MARK') // key value highlighted
    expect(within(evidence).getByText('3000ms').tagName).toBe('MARK')
    expect(within(evidence).getByText('no longer stored')).toBeInTheDocument()
    const decision = screen.getByTestId('proof-decision')
    expect(decision).toHaveTextContent('90% confident')
    expect(decision).toHaveTextContent('AI-analysed')
    expect(decision).toHaveTextContent('Rolling back removes the faulty image tag.')
    expect(decision).toHaveTextContent('proposal rejected: scale not allowed')
    for (const id of ['label', 'allowlist', 'approval', 'rate_limit', 'cool_down']) {
      expect(within(screen.getByTestId(`check-${id}`)).getByRole('img', { name: 'Passed' })).toBeInTheDocument()
    }
    expect(screen.getByTestId('proof-action')).toHaveTextContent('rollback orders-api')
    expect(screen.getByTestId('proof-action')).toHaveTextContent('by alice')
    expect(screen.getByTestId('proof-verification')).toHaveTextContent('Recovery verified')
    expect(screen.getByTestId('phase-detect')).toHaveTextContent('15 s')
    expect(screen.getByTestId('proof-compare')).toHaveTextContent('15 min')
    expect(screen.getByTestId('proof-learned')).toHaveTextContent('Runbook: bad deployment')
    expect(screen.queryByTestId('proof-in-progress')).toBeNull()
  })

  it('renders an in-progress incident without errors and says so', () => {
    render(<IncidentProofView proof={inProgressProof()} />)
    expect(screen.getByTestId('proof-in-progress')).toBeInTheDocument()
    expect(screen.getByTestId('proof-evidence')).toHaveTextContent('No evidence has been cited yet.')
    expect(screen.getByTestId('proof-action')).toHaveTextContent('No action has been taken.')
    expect(screen.getByTestId('proof-verification')).toHaveTextContent('Not verified yet.')
    expect(screen.getByTestId('proof-chart-empty')).toBeInTheDocument()
    expect(within(screen.getByTestId('check-label')).getByRole('img', { name: 'Not reached' })).toBeInTheDocument()
    expect(screen.getByTestId('proof-timings')).toHaveTextContent('appears once the incident is resolved')
  })

  it('explains an escalated incident', () => {
    render(<IncidentProofView proof={escalatedProof()} />)
    expect(screen.getByTestId('proof-escalated')).toHaveTextContent('handed it to a human')
    expect(screen.getByTestId('proof-verification')).toHaveTextContent('Not verified yet.')
  })
})

function renderPage(id = '39') {
  return render(
    <MemoryRouter initialEntries={[`/incidents/${id}/proof`]}>
      <Routes>
        <Route path="incidents/:id/proof" element={<IncidentProof />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('IncidentProof page', () => {
  it('shows a loading state, then the proof, and offers the export buttons', async () => {
    vi.spyOn(proofModule.proofApi, 'get').mockResolvedValue(resolvedProof())
    renderPage()
    expect(screen.getByText('Loading incident proof…')).toBeInTheDocument()
    expect(await screen.findByTestId('incident-proof')).toBeInTheDocument()
    expect(screen.getByTestId('proof-download')).toHaveTextContent('Download incident proof')
    expect(screen.getByTestId('proof-print')).toBeInTheDocument()
  })

  it('shows a clear error when the proof cannot be loaded', async () => {
    vi.spyOn(proofModule.proofApi, 'get').mockRejectedValue(new Error('incident 5 not found'))
    renderPage('5')
    expect(await screen.findByText('Could not load the incident proof')).toBeInTheDocument()
    expect(screen.getByText('incident 5 not found')).toBeInTheDocument()
  })
})

describe('LatestRecoveryCard', () => {
  const wrap = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>)

  it('links the latest resolved incident to its proof with the headline', async () => {
    const get = vi.spyOn(proofModule.proofApi, 'get').mockResolvedValue(resolvedProof())
    wrap(
      <LatestRecoveryCard
        loaded
        incidents={[
          { id: 7, state: 'resolved', resolved_ts: 10 },
          { id: 39, state: 'resolved', resolved_ts: 50 },
          { id: 40, state: 'investigating', created_ts: 99 },
        ]}
      />,
    )
    await waitFor(() => expect(get).toHaveBeenCalledWith('39'))
    expect(await screen.findByTestId('latest-headline')).toHaveTextContent('orders-api recovered in 38 s - fixed automatically')
    expect(screen.getByTestId('latest-proof-link')).toHaveAttribute('href', '/incidents/39/proof')
  })

  it('shows an empty state when nothing was resolved and a skeleton while loading', () => {
    const get = vi.spyOn(proofModule.proofApi, 'get')
    wrap(<LatestRecoveryCard loaded incidents={[{ id: 1, state: 'investigating' }]} />)
    expect(screen.getByTestId('latest-recovery-empty')).toBeInTheDocument()
    cleanup()
    wrap(<LatestRecoveryCard loaded={false} incidents={[]} />)
    expect(screen.getByTestId('latest-recovery-loading')).toBeInTheDocument()
    expect(get).not.toHaveBeenCalled()
  })

  it('still links to the proof when the proof request fails', async () => {
    vi.spyOn(proofModule.proofApi, 'get').mockRejectedValue(new Error('down'))
    wrap(<LatestRecoveryCard loaded incidents={[{ id: 3, state: 'resolved', resolved_ts: 5 }]} />)
    expect(await screen.findByText('Incident #3 was resolved')).toBeInTheDocument()
    expect(screen.getByTestId('latest-proof-link')).toHaveAttribute('href', '/incidents/3/proof')
  })
})
