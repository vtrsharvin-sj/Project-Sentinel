import type { ActionType, FaultSpec, FaultType, Ramp, ServiceName } from './types'
import { clamp } from './rng'

/**
 * Fault library. The first six mirror the real project's fault scenarios
 * (backend/sentinel/faults.py); the last four are the "novel" ones from the evaluation.
 */
export type Remedy = 'clears' | 'mitigates'

export interface FaultDef {
  type: FaultType
  label: string
  /** Plain-English description, no jargon. */
  summary: string
  /** True when the real project injects the same fault. */
  mirrorsReal: boolean
  defaultService: ServiceName
  defaultSeverity: number
  defaultRamp: Ramp
  defaultOnset: number
  /** Which allowlisted actions fix (clear) or soften (mitigate) the fault. */
  remedies: Partial<Record<ActionType, Remedy>>
  /** Log lines; {svc} is the service name, {port} its port. */
  logs: string[]
}

export const FAULT_LIBRARY: Record<FaultType, FaultDef> = {
  cpu_hog: {
    type: 'cpu_hog',
    label: 'CPU hog',
    summary: 'A runaway process eats the processor, so everything on the service slows down.',
    mirrorsReal: true,
    defaultService: 'orders-api',
    defaultSeverity: 3,
    defaultRamp: 'sudden',
    defaultOnset: 8,
    remedies: { restart: 'clears', scale: 'mitigates' },
    logs: [
      'worker pool saturated: 64/64 busy',
      'request queue depth 412, shedding load',
      'cpu throttling detected on {svc}',
      'slow handler: /orders took 1840ms (cpu bound)',
    ],
  },
  memory_leak: {
    type: 'memory_leak',
    label: 'Memory leak',
    summary: 'Memory use climbs steadily because the service never frees what it allocates.',
    mirrorsReal: true,
    defaultService: 'orders-api',
    defaultSeverity: 3,
    defaultRamp: 'gradual',
    defaultOnset: 8,
    remedies: { restart: 'clears', rollback: 'clears', scale: 'mitigates' },
    logs: [
      'heap usage 71% and rising, last GC reclaimed 2%',
      'gc pause 380ms (full collection)',
      'allocation rate exceeds reclaim rate',
      'order cache entries are never evicted',
    ],
  },
  latency: {
    type: 'latency',
    label: 'Latency spike',
    summary: 'Requests take much longer than normal while CPU and memory look fine.',
    mirrorsReal: true,
    defaultService: 'orders-api',
    defaultSeverity: 3,
    defaultRamp: 'sudden',
    defaultOnset: 8,
    remedies: { restart: 'clears', scale: 'mitigates' },
    logs: [
      'request exceeded 500ms budget on {svc}',
      'retrying upstream call (attempt 2/3)',
      'slow response: p95 612ms',
      'timeout waiting for downstream reply',
    ],
  },
  crash: {
    type: 'crash',
    label: 'Crash',
    summary: 'The service process dies and stops answering requests.',
    mirrorsReal: true,
    defaultService: 'orders-api',
    defaultSeverity: 4,
    defaultRamp: 'sudden',
    defaultOnset: 8,
    remedies: { restart: 'clears' },
    logs: [
      'panic: runtime error: invalid memory address',
      '{svc} exited with code 139',
      'health check failed: connection refused on port {port}',
      'container {svc} is not running',
    ],
  },
  dependency_down: {
    type: 'dependency_down',
    label: 'Database down',
    summary: 'A service that others depend on stops, and the services that call it start failing.',
    mirrorsReal: true,
    defaultService: 'postgres',
    defaultSeverity: 4,
    defaultRamp: 'sudden',
    defaultOnset: 8,
    remedies: { restart: 'clears' },
    logs: [
      'could not connect to server: connection refused (port {port})',
      'FATAL: the {svc} system is shutting down',
      '{svc} accept loop stopped',
      'health probe failed: {svc} unreachable',
    ],
  },
  bad_deploy: {
    type: 'bad_deploy',
    label: 'Bad deployment',
    summary: 'A new release goes live with a bug, and errors start right after the release.',
    mirrorsReal: true,
    defaultService: 'orders-api',
    defaultSeverity: 3,
    defaultRamp: 'sudden',
    defaultOnset: 8,
    remedies: { rollback: 'clears' },
    logs: [
      'deploy v2.4.1 rolled out to {svc}',
      'HTTP 500: NullPointerException in OrderMapper.map()',
      'unhandled exception in /orders handler (new build)',
      'error rate on {svc} jumped after the release',
    ],
  },
  disk_full: {
    type: 'disk_full',
    label: 'Disk full',
    summary: 'Storage fills up, so the service can no longer write and starts failing.',
    mirrorsReal: false,
    defaultService: 'postgres',
    defaultSeverity: 3,
    defaultRamp: 'gradual',
    defaultOnset: 8,
    remedies: { restart: 'clears' },
    logs: [
      'PANIC: could not write to file pg_wal: No space left on device',
      'disk usage 99% on the data volume of {svc}',
      'checkpoint failed: no space left on device',
      'ERROR: could not extend relation: disk full',
    ],
  },
  pool_exhaustion: {
    type: 'pool_exhaustion',
    label: 'Connection pool exhausted',
    summary: 'Every database connection is in use, so new requests wait in line and time out.',
    mirrorsReal: false,
    defaultService: 'orders-api',
    defaultSeverity: 3,
    defaultRamp: 'gradual',
    defaultOnset: 8,
    remedies: { restart: 'clears', scale: 'mitigates' },
    logs: [
      'connection pool exhausted: 50/50 in use, 37 waiting',
      'timeout waiting for a free connection (30000ms)',
      'connections not returned by /orders/export',
      'pool wait time p95 4.2s on {svc}',
    ],
  },
  dns_timeout: {
    type: 'dns_timeout',
    label: 'DNS timeouts',
    summary: 'The service cannot look up other services by name, so calls hang and fail.',
    mirrorsReal: false,
    defaultService: 'orders-api',
    defaultSeverity: 3,
    defaultRamp: 'sudden',
    defaultOnset: 8,
    remedies: { restart: 'clears' },
    logs: [
      'dial tcp: lookup postgres on 127.0.0.11:53: i/o timeout',
      'temporary failure in name resolution',
      'resolver timeout after 5s, retrying',
      'upstream host could not be resolved from {svc}',
    ],
  },
  cache_eviction: {
    type: 'cache_eviction',
    label: 'Cache eviction storm',
    summary: 'The cache runs out of room and throws entries away, so the database takes the load.',
    mirrorsReal: false,
    defaultService: 'redis',
    defaultSeverity: 3,
    defaultRamp: 'gradual',
    defaultOnset: 8,
    remedies: { restart: 'clears' },
    logs: [
      'maxmemory reached, evicting keys (allkeys-lru)',
      'cache hit ratio fell to 31%',
      'evicted_keys rate 4210/s on {svc}',
      'orders-api falling back to the database on cache miss',
    ],
  },
}

export const SERVICE_PORT: Record<ServiceName, number> = {
  gateway: 8080,
  'orders-api': 8000,
  postgres: 5432,
  redis: 6379,
}

/** Seconds a gradual fault takes to reach full strength. */
export const GRADUAL_SECONDS = 40
/** Seconds a "sudden" fault takes to reach full strength (a short ramp looks more natural). */
export const SUDDEN_SECONDS = 6
/** Metric effect left after a mitigating action (for example scale-out). */
export const MITIGATED_FACTOR = 0.12

export interface Effect {
  cpuAdd: number
  memAdd: number
  latAdd: number
  errAdd: number
  diskAdd: number
  poolAdd: number
  /** Fraction of the normal cache hit ratio that remains (1 = unaffected). */
  cacheMul: number
  down: boolean
}

export const NO_EFFECT: Effect = {
  cpuAdd: 0,
  memAdd: 0,
  latAdd: 0,
  errAdd: 0,
  diskAdd: 0,
  poolAdd: 0,
  cacheMul: 1,
  down: false,
}

/** Strength of a fault `elapsed` seconds after onset, in [0, 1]. */
export function rampFactor(ramp: Ramp, elapsed: number): number {
  if (elapsed <= 0) return 0
  return clamp(elapsed / (ramp === 'gradual' ? GRADUAL_SECONDS : SUDDEN_SECONDS), 0, 1)
}

/** Effect of one fault on its own service. `mitigation` scales the effect (1 = none). */
export function faultEffect(spec: FaultSpec, elapsed: number, mitigation: number): Effect {
  const k = clamp(spec.severity, 1, 5) / 3
  const r = rampFactor(spec.ramp, elapsed)
  const m = mitigation
  const e: Effect = { ...NO_EFFECT }
  if (r <= 0) return e
  switch (spec.type) {
    case 'cpu_hog':
      e.cpuAdd = 70 * k * r * m
      e.latAdd = 160 * k * r * m
      e.errAdd = 0.004 * k * r * m
      break
    case 'memory_leak': {
      const rate = 0.9 * k * (spec.ramp === 'sudden' ? 2 : 1)
      e.memAdd = Math.min(55, rate * elapsed) * m
      e.latAdd = Math.max(0, e.memAdd - 20) * 4
      e.errAdd = e.memAdd > 42 ? 0.03 * k : 0
      break
    }
    case 'latency':
      e.latAdd = 480 * k * r * m
      e.errAdd = 0.012 * k * r * m
      e.cpuAdd = 3 * k * r * m
      break
    case 'crash':
    case 'dependency_down': {
      const hard = spec.ramp === 'sudden' || elapsed >= GRADUAL_SECONDS * 0.5
      e.down = hard
      if (!hard) {
        e.errAdd = 0.3 * r
        e.cpuAdd = 12 * r
      }
      break
    }
    case 'bad_deploy':
      e.errAdd = clamp(0.32 * k * r, 0, 0.9) * m
      e.latAdd = 70 * k * r * m
      e.cpuAdd = 10 * k * r * m
      break
    case 'disk_full':
      e.diskAdd = 56 * r * m
      e.errAdd = 0.38 * k * clamp((r - 0.9) / 0.1, 0, 1) * m
      e.latAdd = 90 * k * r * m
      break
    case 'pool_exhaustion':
      e.poolAdd = 72 * r * m
      e.errAdd = 0.22 * k * clamp((r - 0.9) / 0.1, 0, 1) * m
      e.latAdd = 650 * k * clamp((r - 0.8) / 0.2, 0, 1) * m
      break
    case 'dns_timeout':
      e.latAdd = 950 * k * r * m
      e.errAdd = 0.09 * k * r * m
      break
    case 'cache_eviction':
      e.cacheMul = 1 - clamp(0.78 * k * r, 0, 0.95) * m
      e.memAdd = 55 * r * m
      e.cpuAdd = 15 * r * m
      break
  }
  return e
}

export function sanitizeFaultSpec(spec: FaultSpec): FaultSpec {
  return {
    ...spec,
    severity: Math.round(clamp(spec.severity, 1, 5)),
    onsetSeconds: Math.round(clamp(spec.onsetSeconds, 0, 300)),
  }
}

export function defaultFault(type: FaultType): FaultSpec {
  const d = FAULT_LIBRARY[type]
  return {
    type,
    service: d.defaultService,
    severity: d.defaultSeverity,
    ramp: d.defaultRamp,
    onsetSeconds: d.defaultOnset,
  }
}
