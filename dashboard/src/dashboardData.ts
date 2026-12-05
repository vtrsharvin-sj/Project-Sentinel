import { useEffect, useRef, useState } from 'react'
import { request } from './api'

export type HealthState = 'healthy' | 'degraded' | 'down' | 'unknown'

export const WINDOWS = [
  { id: '5m', label: '5 min' },
  { id: '15m', label: '15 min' },
  { id: '1h', label: '1 h' },
] as const
export type WindowId = (typeof WINDOWS)[number]['id']

export interface MetricDef {
  key: string
  label: string
  unit: string
  color: string
  /** Multiplier applied to raw values for display (error_rate is a 0..1 ratio). */
  scale?: number
}

export const METRIC_DEFS: MetricDef[] = [
  { key: 'cpu_percent', label: 'CPU', unit: '%', color: '#4f8cff' },
  { key: 'memory_percent', label: 'Memory', unit: '%', color: '#8a5cff' },
  { key: 'request_rate', label: 'Request rate', unit: '/s', color: '#2ecc8f' },
  { key: 'p95_latency_ms', label: 'p95 latency', unit: 'ms', color: '#f5b942' },
  { key: 'error_rate', label: 'Error rate', unit: '%', color: '#ff5c6c', scale: 100 },
]

export interface MetricSampleDto {
  ts: number
  service?: string
  metric?: string
  value: number
}
export interface MetricsResponse {
  samples: MetricSampleDto[]
}

export interface GraphNode {
  id: string
  criticality?: number
  scalable?: boolean
  health: HealthState
  depth: number
}
export interface GraphEdge {
  source: string
  target: string
  observed?: boolean
}
export interface GraphResponse {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

export interface SummaryDto {
  total?: number
  counts_by_state?: Record<string, number>
  mean_time_to_detect?: number | null
  mean_time_to_recovery?: number | null
  autonomous_resolution_rate?: number
}
export interface ResilienceDto {
  score?: number
}

export const fetchMetrics = (service: string, metric: string, window: string) =>
  request<MetricsResponse>('/metrics', { query: { service, metric, window } })
export const fetchGraph = () => request<GraphResponse>('/graph')
export const fetchSummary = () => request<SummaryDto>('/summary')
export const fetchResilience = () => request<ResilienceDto>('/resilience')

export interface PollState<T> {
  data: T | undefined
  error: string | null
  loading: boolean
}

/** Poll an async loader every `intervalMs`; keeps the last good data on failure. */
export function usePolling<T>(load: () => Promise<T>, intervalMs: number, deps: unknown[] = []): PollState<T> {
  const [state, setState] = useState<PollState<T>>({ data: undefined, error: null, loading: true })
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(() => {
    let alive = true
    setState((s) => ({ ...s, loading: true }))
    const tick = async () => {
      try {
        const data = await loadRef.current()
        if (alive) setState({ data, error: null, loading: false })
      } catch (e) {
        if (alive) setState((s) => ({ data: s.data, error: e instanceof Error ? e.message : 'Request failed', loading: false }))
      }
    }
    void tick()
    const t = setInterval(tick, intervalMs)
    return () => {
      alive = false
      clearInterval(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, ...deps])
  return state
}

export const HEALTH_COLORS: Record<HealthState, string> = {
  healthy: '#2ecc8f',
  degraded: '#f5b942',
  down: '#ff5c6c',
  unknown: '#8b97b1',
}

export function normalizeHealth(s: unknown): HealthState {
  return s === 'healthy' || s === 'degraded' || s === 'down' ? s : 'unknown'
}

export function fmtNum(v: unknown, digits = 1, unit = ''): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(digits)}${unit}` : '—'
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—'
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
  return `${(seconds / 3600).toFixed(1)}h`
}

export function fmtError(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—'
}
