import { WARMUP_SECONDS, type MetricName, type ServiceName } from './types'

/** Plain-English names, units and explanations for every metric the Lab shows. */
export interface MetricInfo {
  label: string
  unit: string
  /** Shown as a tooltip: no jargon. */
  help: string
  /** Format a raw value for display. */
  fmt: (v: number) => string
}

export const METRIC_INFO: Record<MetricName, MetricInfo> = {
  cpu_percent: { label: 'CPU', unit: '%', help: 'How busy the processor is. Near 100% means the service cannot keep up.', fmt: (v) => `${v.toFixed(0)}%` },
  memory_percent: { label: 'Memory', unit: '%', help: 'How much of its memory limit the service uses. Near 100% it gets killed or crawls.', fmt: (v) => `${v.toFixed(0)}%` },
  p95_latency_ms: { label: 'Latency (p95)', unit: 'ms', help: 'How long the slowest 5% of requests take. It shows what your unluckiest users feel.', fmt: (v) => `${v.toFixed(0)} ms` },
  error_rate: { label: 'Errors', unit: '%', help: 'Share of requests that fail.', fmt: (v) => `${(v * 100).toFixed(1)}%` },
  request_rate: { label: 'Requests', unit: '/s', help: 'How many requests per second the service handles. A collapse means users cannot get in.', fmt: (v) => `${v.toFixed(0)}/s` },
  container_up: { label: 'Running', unit: '', help: '1 when the service process is running, 0 when it is not.', fmt: (v) => (v >= 1 ? 'up' : 'down') },
  disk_percent: { label: 'Disk', unit: '%', help: 'How full the storage volume is. At 100% nothing can be written.', fmt: (v) => `${v.toFixed(0)}%` },
  pool_used_percent: { label: 'Connection pool', unit: '%', help: 'Share of database connections in use. When all are used, new requests wait in line.', fmt: (v) => `${v.toFixed(0)}%` },
  cache_hit_ratio: { label: 'Cache hits', unit: '%', help: 'Share of lookups answered by the cache. When it drops, the database does more work.', fmt: (v) => `${(v * 100).toFixed(0)}%` },
  health_ok: { label: 'Health check', unit: '', help: '1 when the service answers its health check, 0 when it does not.', fmt: (v) => (v >= 1 ? 'passing' : 'failing') },
}

/** Metrics offered in the chart picker (health_ok is shown through service cards instead). */
export const CHART_METRICS: MetricName[] = [
  'cpu_percent',
  'memory_percent',
  'p95_latency_ms',
  'error_rate',
  'request_rate',
  'disk_percent',
  'pool_used_percent',
  'cache_hit_ratio',
  'container_up',
]

export const SERVICE_COLORS: Record<ServiceName, string> = {
  gateway: '#2459e6',
  'orders-api': '#d9480f',
  postgres: '#15803d',
  redis: '#7c3aed',
}

/** Anomaly score: distance from the healthy baseline in standard deviations (floored). */
export function anomalyScore(series: number[], index: number, baselineLength = WARMUP_SECONDS): number {
  const n = Math.min(baselineLength, series.length)
  if (n < 5 || index < 0 || index >= series.length) return 0
  let mean = 0
  for (let i = 0; i < n; i++) mean += series[i]
  mean /= n
  let variance = 0
  for (let i = 0; i < n; i++) variance += (series[i] - mean) ** 2
  const std = Math.max(Math.sqrt(variance / n), 0.05 * Math.abs(mean), 1e-3)
  return Math.min(12, Math.abs(series[index] - mean) / std)
}

/** Peak anomaly score after the baseline window. */
export function peakAnomaly(series: number[], upTo = series.length - 1): number {
  let peak = 0
  for (let i = WARMUP_SECONDS; i <= Math.min(upTo, series.length - 1); i++) peak = Math.max(peak, anomalyScore(series, i))
  return peak
}
