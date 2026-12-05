import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AuditTable, { filterAudit } from '../components/AuditTable'
import Control from './Control'
import { ToastViewport } from '../components/ui'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const entries = [
  { id: 1, type: 'action_executed', incident_id: 3, operator: 'alice', payload: { a: 1 } },
  { id: 2, type: 'state_change', incident_id: 4, operator: null, payload: null },
]

describe('audit', () => {
  it('filters by incident and event type', () => {
    expect(filterAudit(entries, '3', '')).toHaveLength(1)
    expect(filterAudit(entries, '', 'state_change')[0].id).toBe(2)
    expect(filterAudit(entries, '3', 'state_change')).toHaveLength(0)
    expect(filterAudit(entries, '', '')).toHaveLength(2)
  })

  it('shows the operator column and expands payloads', () => {
    render(<AuditTable entries={entries} />)
    expect(screen.getAllByTestId('audit-operator')[0]).toHaveTextContent('alice')
    fireEvent.click(screen.getByText('Show'))
    expect(screen.getByText(/"a": 1/)).toBeInTheDocument()
  })
})

describe('control fault injection', () => {
  it('requires confirmation before calling the faults API', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/faults' && init?.method === 'POST')
        return new Response(JSON.stringify({ scenario: 'crash', target: 'orders-api' }), { status: 200 })
      if (url === '/api/config') return new Response(JSON.stringify({ dry_run: false, llm: null }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<><Control /><ToastViewport /></>)

    fireEvent.click(screen.getByText('Crash a service'))
    expect(fetchMock.mock.calls.some(([u]) => u === '/api/faults')).toBe(false)
    fireEvent.click(screen.getByText('Confirm'))

    await waitFor(() => expect(screen.getByText(/Injected crash on orders-api/)).toBeInTheDocument())
    const call = fetchMock.mock.calls.find(([u]) => u === '/api/faults')!
    expect(JSON.parse((call[1] as RequestInit).body as string)).toEqual({ scenario: 'crash' })
  })
})
