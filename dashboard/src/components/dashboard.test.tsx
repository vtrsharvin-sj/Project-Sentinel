import { render, screen, cleanup, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ServiceCard from './ServiceCard'
import MetricChart, { toChartData } from './MetricChart'
import { incidentMarkers } from './ServiceDrawer'
import { layoutGraph } from '../pages/DependencyMap'
import { METRIC_DEFS } from '../dashboardData'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ServiceCard', () => {
  it('shows status and key metrics', () => {
    render(
      <ServiceCard
        service={{
          name: 'orders-api',
          status: 'degraded',
          open_incidents: 2,
          metrics: { cpu_percent: 81.234, memory_percent: 40, request_rate: 12.5, p95_latency_ms: 230, error_rate: 0.05, restart_count: 3 },
        }}
      />,
    )
    expect(screen.getByText('orders-api')).toBeInTheDocument()
    expect(screen.getByText('degraded')).toBeInTheDocument()
    expect(screen.getByText('81.2%')).toBeInTheDocument()
    expect(screen.getByText('5.0%')).toBeInTheDocument()
    expect(screen.getByText('2 open incidents')).toBeInTheDocument()
  })

  it('shows a healthy service with a low error budget as healthy plus a separate note', () => {
    render(
      <ServiceCard
        service={{
          name: 'gateway',
          status: 'healthy',
          error_budget: { error_budget_remaining_pct: 0, error_budget_status: 'exhausted' },
        }}
      />,
    )
    expect(screen.getByText('healthy')).toBeInTheDocument()
    expect(screen.queryByText('degraded')).toBeNull()
    expect(screen.getByTestId('budget-gateway')).toHaveTextContent('Error budget used up')
  })
  it('falls back to dashes and unknown status', () => {
    render(<ServiceCard service={{ name: 'redis', status: 'weird' }} />)
    expect(screen.getByText('unknown')).toBeInTheDocument()
    expect(screen.getAllByText('—').length).toBe(6)
  })
})

describe('MetricChart', () => {
  it('toChartData sorts, scales and drops invalid samples', () => {
    const out = toChartData(
      [
        { ts: 3, value: 0.3 },
        { ts: 1, value: 0.1 },
        { ts: 2, value: NaN },
      ],
      100,
    )
    expect(out.map((p) => p.ts)).toEqual([1, 3])
    expect(out[1].value).toBeCloseTo(30)
  })

  it('shows an empty state when no samples are returned', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ samples: [] }), { status: 200 })))
    render(<MetricChart service="redis" metric={METRIC_DEFS[0]} window="5m" />)
    await waitFor(() => expect(screen.getByText('No samples in this window')).toBeInTheDocument())
    expect(screen.getByText('CPU')).toBeInTheDocument()
  })
})

describe('helpers', () => {
  it('incidentMarkers keeps incidents affecting the service', () => {
    const m = incidentMarkers(
      [
        { id: 1, created_ts: 100, services: ['redis'] },
        { id: 2, created_ts: 200, services: ['gateway'] },
      ],
      'redis',
    )
    expect(m).toEqual([{ ts: 100, label: '#1' }])
  })

  it('layoutGraph places rows by depth and animates edges to failing dependencies', () => {
    const { nodes, edges } = layoutGraph(
      {
        nodes: [
          { id: 'gateway', health: 'healthy', depth: 0 },
          { id: 'orders-api', health: 'degraded', depth: 1 },
          { id: 'postgres', health: 'down', depth: 2 },
          { id: 'redis', health: 'healthy', depth: 2 },
        ],
        edges: [
          { source: 'gateway', target: 'orders-api' },
          { source: 'orders-api', target: 'postgres' },
          { source: 'orders-api', target: 'redis' },
        ],
      },
      {},
    )
    const y = (id: string) => nodes.find((n) => n.id === id)!.position.y
    expect(y('gateway')).toBeLessThan(y('orders-api'))
    expect(y('orders-api')).toBeLessThan(y('postgres'))
    expect(y('postgres')).toBe(y('redis'))
    expect(edges.find((e) => e.target === 'postgres')!.animated).toBe(true)
    expect(edges.find((e) => e.target === 'redis')!.animated).toBe(false)
  })
})
