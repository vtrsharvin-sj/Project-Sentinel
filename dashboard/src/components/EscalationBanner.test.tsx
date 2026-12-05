import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import { incidentApi } from '../incidentApi'
import { useStore } from '../store'
import EscalationBanner from './EscalationBanner'

function renderBanner() {
  return render(
    <MemoryRouter>
      <EscalationBanner />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  useStore.setState({
    incidents: [{ id: 5, state: 'escalated', summary: 'db down' }],
    acknowledged: {},
  })
  vi.spyOn(incidentApi, 'detail').mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('EscalationBanner (13.5)', () => {
  it('persists until acknowledged and then calls the ack API', async () => {
    const ack = vi.spyOn(api, 'ackIncident').mockResolvedValue({})
    renderBanner()
    expect(screen.getByRole('alert')).toHaveTextContent('Incident #5')
    // stays visible on re-render, nothing dismisses it
    expect(screen.getByRole('alert')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Acknowledge'))
    await waitFor(() => expect(ack).toHaveBeenCalledWith(5))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('stays visible when the acknowledgement fails', async () => {
    vi.spyOn(api, 'ackIncident').mockRejectedValue(new Error('boom'))
    renderBanner()
    fireEvent.click(screen.getByText('Acknowledge'))
    expect(await screen.findByText('boom')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Incident #5')
  })

  it('stays hidden for incidents the server reports as acknowledged', async () => {
    vi.spyOn(incidentApi, 'detail').mockResolvedValue({ acknowledged: { operator: 'a' } } as never)
    renderBanner()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})
