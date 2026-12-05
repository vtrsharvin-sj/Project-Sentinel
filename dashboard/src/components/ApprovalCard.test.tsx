import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import type { ApprovalItem } from '../incidentApi'
import ApprovalCard from './ApprovalCard'

const approval: ApprovalItem = {
  id: 7,
  incident_id: 3,
  status: 'pending',
  impact_preview: {
    dependents: ['gateway'],
    disruption: { kind: 'interruption', description: 'Restart interrupts orders-api for 5-15 s.' },
    blast_radius: 42,
    text: 'restart orders-api',
  },
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ApprovalCard (13.5)', () => {
  it('shows dependents, expected disruption and blast radius', () => {
    render(<ApprovalCard approval={approval} />)
    expect(screen.getByText('gateway')).toBeInTheDocument()
    expect(screen.getByText(/interrupts orders-api/)).toBeInTheDocument()
    expect(screen.getByText('42/100')).toBeInTheDocument()
  })

  it('approve asks for confirmation and then calls the API', async () => {
    const spy = vi.spyOn(api, 'approve').mockResolvedValue({})
    const done = vi.fn()
    render(<ApprovalCard approval={approval} onDecided={done} />)
    fireEvent.click(screen.getByText('Approve'))
    expect(spy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Confirm approve'))
    await waitFor(() => expect(spy).toHaveBeenCalledWith(7))
    await waitFor(() => expect(done).toHaveBeenCalled())
  })

  it('reject sends the entered reason after confirmation', async () => {
    const spy = vi.spyOn(api, 'reject').mockResolvedValue({})
    render(<ApprovalCard approval={approval} />)
    fireEvent.click(screen.getByText('Reject'))
    fireEvent.change(screen.getByLabelText('Rejection reason'), { target: { value: 'too risky' } })
    fireEvent.click(screen.getByText('Confirm reject'))
    await waitFor(() => expect(spy).toHaveBeenCalledWith(7, 'too risky'))
  })

  it('shows the error and keeps the card when the API fails', async () => {
    vi.spyOn(api, 'approve').mockRejectedValue(new Error('Approval already decided'))
    render(<ApprovalCard approval={approval} />)
    fireEvent.click(screen.getByText('Approve'))
    fireEvent.click(screen.getByText('Confirm approve'))
    expect(await screen.findByText('Approval already decided')).toBeInTheDocument()
  })
})
