import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import { incidentApi } from '../incidentApi'
import { useStore } from '../store'
import EscalationBanner, { forEachLimited, newestFirst } from './EscalationBanner'
import { useToasts } from './ui'

function renderBanner(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <EscalationBanner />
    </MemoryRouter>,
  )
}

const many = (n: number) =>
  Array.from({ length: n }, (_, k) => ({ id: k + 1, state: 'escalated' as const, created_ts: 1000 + k }))

beforeEach(() => {
  useStore.setState({
    incidents: [{ id: 5, state: 'escalated', summary: 'db down' }],
    acknowledged: {},
  })
  useToasts.getState().clear()
  vi.spyOn(incidentApi, 'detail').mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('EscalationBanner (13.5)', () => {
  it('shows one polite alert for a single incident, linking to it', async () => {
    renderBanner()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('aria-live', 'polite')
    expect(alert).toHaveTextContent('Needs a human: Sentinel could not fix this by itself. Please take a look.')
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/incidents/5')
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeInTheDocument()
  })

  it('persists until acknowledged and then calls the ack API', async () => {
    const ack = vi.spyOn(api, 'ackIncident').mockResolvedValue({})
    renderBanner()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(ack).toHaveBeenCalledWith(5))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('stays visible when the acknowledgement fails', async () => {
    vi.spyOn(api, 'ackIncident').mockRejectedValue(new Error('boom'))
    renderBanner()
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }))
    expect(await screen.findByText('boom')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Needs a human')
  })

  it('shows exactly one banner for 26 escalated incidents', () => {
    useStore.setState({ incidents: many(26), acknowledged: {} })
    renderBanner()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Needs a human: Sentinel could not fix 26 problems by itself. Please take a look.',
    )
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/incidents?tab=needs')
    expect(screen.getByRole('button', { name: 'Acknowledge all' })).toBeInTheDocument()
  })

  it('acknowledge all calls the API once per unacknowledged incident and then hides', async () => {
    useStore.setState({ incidents: many(26), acknowledged: { '3': true } })
    const ack = vi.spyOn(api, 'ackIncident').mockResolvedValue({})
    renderBanner()
    expect(screen.getByRole('alert')).toHaveTextContent('could not fix 25 problems')
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge all' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(ack).toHaveBeenCalledTimes(25)
    expect(ack).not.toHaveBeenCalledWith(3)
    const ids = ack.mock.calls.map((c) => Number(c[0])).sort((a, b) => a - b)
    expect(ids).toEqual(Array.from({ length: 26 }, (_, k) => k + 1).filter((n) => n !== 3))
    expect(useToasts.getState().toasts.map((t) => t.text)).toContain('Acknowledged 25 problems')
  })

  it('keeps only the failed incidents after a partial failure and says so', async () => {
    useStore.setState({ incidents: many(5), acknowledged: {} })
    const ack = vi.spyOn(api, 'ackIncident').mockImplementation(async (id) => {
      if (Number(id) % 2 === 0) throw new Error('nope')
      return {}
    })
    renderBanner()
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge all' }))
    expect(await screen.findByText('Acknowledged 3 of 5. 2 failed, try again.')).toBeInTheDocument()
    expect(ack).toHaveBeenCalledTimes(5)
    // the banner is still one alert, now for the 2 that failed
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveTextContent('could not fix 2 problems')
    expect(Object.keys(useStore.getState().acknowledged).sort()).toEqual(['1', '3', '5'])
    expect(useToasts.getState().toasts.some((t) => t.kind === 'warning')).toBe(true)
  })

  it('never has more than 3 acknowledgements in flight', async () => {
    useStore.setState({ incidents: many(10), acknowledged: {} })
    let running = 0
    let peak = 0
    vi.spyOn(api, 'ackIncident').mockImplementation(async () => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 5))
      running -= 1
      return {}
    })
    renderBanner()
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge all' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThan(1)
  })

  it('stays hidden for incidents the server reports as acknowledged (reload persistence)', async () => {
    vi.spyOn(incidentApi, 'detail').mockResolvedValue({ acknowledged: { operator: 'a' } } as never)
    renderBanner()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('after a reload only the incidents the server has not acknowledged remain', async () => {
    useStore.setState({ incidents: many(26), acknowledged: {} })
    const detail = vi
      .spyOn(incidentApi, 'detail')
      .mockImplementation(async (id) => ({ acknowledged: Number(id) <= 20 ? { operator: 'a' } : null }) as never)
    renderBanner()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('could not fix 6 problems'))
    expect(detail).toHaveBeenCalledTimes(26)
  })

  it('does not repeat itself on the incident own page when it is the only one', () => {
    renderBanner('/incidents/5')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('omits Review when already on the problems list', () => {
    useStore.setState({ incidents: many(3), acknowledged: {} })
    renderBanner('/incidents?tab=needs')
    expect(screen.queryByRole('link', { name: 'Review' })).toBeNull()
  })
})

describe('helpers', () => {
  it('newestFirst orders by created_ts then id', () => {
    expect(newestFirst([{ id: 1, state: 'escalated', created_ts: 5 }, { id: 2, state: 'escalated', created_ts: 9 }, { id: 3, state: 'escalated', created_ts: 9 }]).map((i) => i.id)).toEqual([3, 2, 1])
  })

  it('forEachLimited visits every item', async () => {
    const seen: number[] = []
    await forEachLimited([1, 2, 3, 4, 5], 2, async (n) => void seen.push(n))
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5])
  })
})
