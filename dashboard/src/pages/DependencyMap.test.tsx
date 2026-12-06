import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// Real responses captured from the live public GET /api/graph and GET /api/services (same files as e2e/fixtures;
// kept under src/ because the Docker image build runs tsc without the e2e folder).
import graphFixture from '../test-fixtures/graph.live.json'
import servicesFixture from '../test-fixtures/services.live.json'
import { useStore } from '../store'
import type { Service } from '../types'
import DependencyMap, { budgetLabel, layoutGraph } from './DependencyMap'
import type { GraphResponse } from '../dashboardData'

const graph = graphFixture as GraphResponse
const services = servicesFixture as unknown as Service[]

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function renderPage() {
  return render(
    <MemoryRouter>
      <DependencyMap />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
  useStore.setState({ services, incidents: [] })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('layoutGraph with the real /api/graph shape', () => {
  it('puts each depth on its own row with distinct positions and keeps all 3 edges', () => {
    const { nodes, edges } = layoutGraph(graph, services)
    expect(nodes.map((n) => n.id).sort()).toEqual(['gateway', 'orders-api', 'postgres', 'redis'])
    expect(edges.map((e) => e.id).sort()).toEqual(['gateway->orders-api', 'orders-api->postgres', 'orders-api->redis'])
    const pos = new Set(nodes.map((n) => `${n.position.x},${n.position.y}`))
    expect(pos.size).toBe(4)
    const y = Object.fromEntries(nodes.map((n) => [n.id, n.position.y]))
    expect(y.gateway).toBeLessThan(y['orders-api'])
    expect(y['orders-api']).toBeLessThan(y.postgres)
    expect(y.postgres).toBe(y.redis)
  })

  it('maps unknown health words to "unknown" and drops edges to missing nodes', () => {
    const odd = {
      nodes: [{ id: 'a', health: 'weird', depth: 0 }, { id: 'b', health: 'down', depth: 1 }],
      edges: [{ source: 'a', target: 'b' }, { source: 'a', target: 'ghost' }],
    } as unknown as GraphResponse
    const { nodes, edges } = layoutGraph(odd, [])
    expect(nodes.find((n) => n.id === 'a')?.data.health).toBe('unknown')
    expect(edges).toHaveLength(1)
    expect(edges[0].animated).toBe(true)
  })

  it('formats the error budget badge text', () => {
    expect(budgetLabel({ error_budget_remaining_pct: 72.03, error_budget_status: 'ok' })).toBe('Error budget 72%')
    expect(budgetLabel({ error_budget_remaining_pct: 0, error_budget_status: 'exhausted' })).toBe('Error budget used up')
    expect(budgetLabel(undefined)).toBeNull()
  })
})

describe('DependencyMap page', () => {
  it('renders 4 services with health, error budget badge and a canvas with an explicit height', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(graph)))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('node-gateway')).toBeInTheDocument())
    for (const name of ['gateway', 'orders-api', 'postgres', 'redis']) expect(screen.getByTestId(`node-${name}`)).toBeInTheDocument()
    expect(screen.getAllByText('Error budget 72%').length).toBeGreaterThan(0)
    expect(screen.getAllByText('healthy').length).toBeGreaterThanOrEqual(4)
    expect(screen.getByTestId('flow-wrap')).toBeInTheDocument()
  })

  it('opens the service drawer when a node is clicked', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).includes('/metrics') ? json({ samples: [] }) : json(graph))))
    renderPage()
    const node = await screen.findByTestId('node-orders-api')
    fireEvent.click(node)
    expect(await screen.findByTestId('service-drawer')).toBeInTheDocument()
  })

  it('shows an error state with a Retry button that loads the graph', async () => {
    let fail = true
    vi.stubGlobal('fetch', vi.fn(async () => (fail ? json({ detail: 'boom' }, 500) : json(graph))))
    renderPage()
    expect(await screen.findByText("Couldn't load the map")).toBeInTheDocument()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByTestId('node-gateway')).toBeInTheDocument())
  })

  it('shows an empty state when the graph has no services', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ nodes: [], edges: [] })))
    renderPage()
    expect(await screen.findByText('No services to draw yet')).toBeInTheDocument()
  })
})
