import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import Gauge from './components/Gauge'
import ScoreDial from './components/ScoreDial'
import ChatMessage, { citationLink } from './components/ChatMessage'
import Copilot from './pages/Copilot'
import { api } from './api'

describe('Gauge', () => {
  it('renders the value and clamps out-of-range input', () => {
    render(<Gauge value={140} label="Error budget left" />)
    expect(screen.getByText('100.0%')).toBeInTheDocument()
  })
  it('uses the danger tone for a nearly spent budget', () => {
    const { container } = render(<Gauge value={5} label="b" />)
    expect(container.querySelector('[data-tone="danger"]')).not.toBeNull()
  })
})

describe('ScoreDial', () => {
  it('shows the score and sparkline when a trend exists', () => {
    render(
      <ScoreDial
        score={87}
        trend={[
          { score: 70 },
          { score: 87 },
        ]}
      />,
    )
    expect(screen.getByText('87')).toBeInTheDocument()
    expect(screen.getByLabelText('Resilience trend')).toBeInTheDocument()
  })
  it('handles an empty trend', () => {
    render(<ScoreDial score={40} />)
    expect(screen.getByText(/Trend builds/)).toBeInTheDocument()
  })
})

describe('ChatMessage', () => {
  it('links incident and audit citations and shows the source chip', () => {
    render(
      <MemoryRouter>
        <ChatMessage
          entry={{
            id: 1,
            role: 'assistant',
            text: 'Because of [incident:12]',
            answer: { answer: 'x', citations: ['incident:12', 'audit:44'], source: 'llm' },
          }}
        />
      </MemoryRouter>,
    )
    expect(screen.getByText('incident:12').closest('a')).toHaveAttribute('href', '/incidents?id=12')
    expect(screen.getByText('audit:44').closest('a')).toHaveAttribute('href', '/audit?id=44')
    expect(screen.getByTestId('source-chip')).toHaveTextContent('AI answer')
    expect(citationLink('knowledge:3')).toBeNull()
  })
  it('renders a declined answer with an approvals pointer', () => {
    render(
      <MemoryRouter>
        <ChatMessage
          entry={{ id: 2, role: 'assistant', text: 'use approvals', answer: { answer: 'x', declined: true, source: 'fallback' } }}
        />
      </MemoryRouter>,
    )
    expect(screen.getByText(/Request declined/)).toBeInTheDocument()
    expect(screen.getByTestId('source-chip')).toHaveTextContent('Fallback summary')
  })
})

describe('Copilot page', () => {
  it('shows the read-only notice and renders a declined response', async () => {
    vi.spyOn(api, 'copilotAsk').mockResolvedValue({
      answer: 'The Copilot is read-only',
      citations: [],
      source: 'fallback',
      declined: true,
    })
    render(
      <MemoryRouter>
        <Copilot />
      </MemoryRouter>,
    )
    expect(screen.getByRole('note')).toHaveTextContent(/Read-only assistant/)
    expect(screen.queryByText('Why is orders-api slow?')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Question'), { target: { value: 'Why is orders-api slow?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(screen.getByText(/Request declined/)).toBeInTheDocument())
  })
  it('shows an error bubble when the request fails', async () => {
    vi.spyOn(api, 'copilotAsk').mockRejectedValue(new Error('boom'))
    render(
      <MemoryRouter>
        <Copilot />
      </MemoryRouter>,
    )
    fireEvent.change(screen.getByLabelText('Question'), { target: { value: 'What changed in the last hour?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('boom'))
  })
})
