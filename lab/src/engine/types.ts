/** Shared vocabulary of the Lab engine. Pure types and constants: no I/O, no DOM. */

export const SERVICES = ['gateway', 'orders-api', 'postgres', 'redis'] as const
export type ServiceName = (typeof SERVICES)[number]

/** Metrics the simulator emits once per simulated second per service. */
export const METRICS = [
  'cpu_percent',
  'memory_percent',
  'p95_latency_ms',
  'error_rate',
  'request_rate',
  'container_up',
  'disk_percent',
  'pool_used_percent',
  'cache_hit_ratio',
  'health_ok',
] as const
export type MetricName = (typeof METRICS)[number]

/** Metric names the public sandbox API accepts (see backend/sentinel/sandbox.py METRICS). */
export const API_METRICS = [
  'cpu_percent',
  'memory_percent',
  'p95_latency_ms',
  'error_rate',
  'request_rate',
  'container_up',
  'restart_count',
  'disk_percent',
  'pool_used_percent',
  'cache_hit_ratio',
] as const

export const FAULT_TYPES = [
  'cpu_hog',
  'memory_leak',
  'latency',
  'crash',
  'dependency_down',
  'bad_deploy',
  'disk_full',
  'pool_exhaustion',
  'dns_timeout',
  'cache_eviction',
] as const
export type FaultType = (typeof FAULT_TYPES)[number]

export const ACTIONS = ['restart', 'scale', 'rollback', 'isolate'] as const
export type ActionType = (typeof ACTIONS)[number]

export const RAMPS = ['sudden', 'gradual'] as const
export type Ramp = (typeof RAMPS)[number]

/** Categories the analyzers can report: the ten fault types plus "unknown". */
export const CATEGORIES = [...FAULT_TYPES, 'unknown'] as const
export type Category = (typeof CATEGORIES)[number]

export type Metrics = Record<MetricName, number>
export type ServiceMetrics = Record<ServiceName, Metrics>

/** One simulated second of metrics for all services. */
export interface Tick {
  t: number
  services: ServiceMetrics
}

export type LogLevel = 'info' | 'warn' | 'error'
export interface LogLine {
  t: number
  service: ServiceName | 'sentinel'
  level: LogLevel
  line: string
}

export interface SimEvent {
  t: number
  type: 'deployment'
  service: ServiceName
  detail: { kind: 'deploy' | 'rollback'; image_tag: string; previous_tag: string }
}

export type LoadPattern = 'steady' | 'wave' | 'spiky'
export type Health = 'healthy' | 'degraded' | 'down' | 'isolated'

/** A fault to inject. `multipliers` are optional extra symptoms (used by AI-authored scenarios). */
export interface FaultSpec {
  type: FaultType
  service: ServiceName
  /** 1 (mild) to 5 (severe). */
  severity: number
  ramp: Ramp
  /** Seconds after the end of the warm-up when the fault starts. */
  onsetSeconds: number
  logLines?: string[]
  multipliers?: Partial<Record<MetricName, number>>
  /** Library-only: no allowlisted action fixes this fault, so Sentinel must escalate. */
  unfixable?: boolean
}

export interface Scenario {
  id: string
  name: string
  narrative: string
  source: 'library' | 'custom-ai' | 'custom-offline'
  fault: FaultSpec
  load: LoadPattern
  expectedRootCause: string
  plausibleFixes: ActionType[]
  /** Short plain-English description of what the engine is expected to do. */
  expectation: 'recovers' | 'escalates'
}

/** Seconds of healthy history generated before every run so the detector has a baseline. */
export const WARMUP_SECONDS = 45
