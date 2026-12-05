import { cleanText } from './schema'
import { APPLICABLE } from './simulator'
import type {
  ActionRecord,
  AlertRecord,
  Approval,
  Decision,
  Outcome,
  RunRecord,
  RunSeries,
  TimelineEvent,
} from './record'
import { blastRadius } from './impact'
import { ACTIONS, FAULT_TYPES, METRICS, RAMPS, SERVICES, type ActionType, type FaultType, type LoadPattern, type LogLine, type MetricName, type ServiceName } from './types'

/**
 * Run history in localStorage, plus JSON export and a strict import. Imported files are untrusted:
 * every field is checked against allowlists, sizes are capped and text is cleaned.
 */
export const STORAGE_KEY = 'sentinel-lab.history.v1'
export const MAX_RUNS = 25
export const MAX_IMPORT_BYTES = 12_000_000
export const EXPORT_FORMAT = 'sentinel-lab-history'
const MAX_SERIES = 3000
const MAX_ITEMS = 500

export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function defaultStore(): KeyValueStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ compact storage form
interface StoredRun extends Omit<RunRecord, 'series'> {
  series: { length: number; data: Record<string, Record<string, number[]>> }
}

function compact(run: RunRecord): StoredRun {
  const data: Record<string, Record<string, number[]>> = {}
  for (const s of SERVICES) {
    data[s] = {}
    for (const m of APPLICABLE[s]) data[s][m] = run.series.data[s][m]
  }
  return { ...run, series: { length: run.series.length, data } }
}

function expand(series: { length: number; data: Record<string, Record<string, number[]>> }): RunSeries {
  const data = {} as RunSeries['data']
  for (const s of SERVICES) {
    data[s] = {} as Record<MetricName, number[]>
    for (const m of METRICS) data[s][m] = series.data[s]?.[m] ?? new Array<number>(series.length).fill(0)
  }
  return { length: series.length, data }
}

// ------------------------------------------------------------------ validation
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | null => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : null)
const txt = (v: unknown, max: number): string => cleanText(v, max) ?? ''
const numOr = (v: unknown, d: number, lo: number, hi: number): number => {
  const n = finite(v)
  return n === null ? d : Math.min(hi, Math.max(lo, n))
}
const nullableT = (v: unknown): number | null => {
  const n = finite(v)
  return n === null ? null : Math.min(100_000, Math.max(0, n))
}

const OUTCOMES: readonly Outcome[] = ['recovered', 'escalated', 'dry_run', 'undetected', 'stopped', 'running']
const SOURCES = ['library', 'custom-ai', 'custom-offline'] as const
const LOADS: readonly LoadPattern[] = ['steady', 'wave', 'spiky']
const KINDS = ['onset', 'alert', 'detected', 'diagnosed', 'planned', 'approval', 'acted', 'verified', 'recovered', 'escalated', 'note'] as const
const STAGES = ['detect', 'diagnose', 'plan', 'guard', 'approve', 'act', 'verify', 'escalate', 'ai'] as const
const DSOURCE = ['rules', 'ai', 'user', 'system'] as const
const DSTATUS = ['ok', 'warn', 'fail', 'info'] as const
const ORIGINS = ['rules', 'ai', 'user'] as const
const RESULTS = ['applied', 'dry_run', 'refused', 'rejected', 'failed'] as const
const APPROVAL_STATUS = ['pending', 'approved', 'rejected', 'expired'] as const

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v.slice(0, MAX_ITEMS) : []
}

export function validateRunRecord(raw: unknown): RunRecord | null {
  if (!isObj(raw) || raw.version !== 1) return null
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(raw.id) ? raw.id : null
  if (!id) return null
  const sc = raw.scenario
  if (!isObj(sc) || !isObj(sc.fault)) return null
  const ftype = oneOf<FaultType>(sc.fault.type, FAULT_TYPES)
  const fservice = oneOf<ServiceName>(sc.fault.service, SERVICES)
  const ramp = oneOf(sc.fault.ramp, RAMPS)
  const source = oneOf(sc.source, SOURCES)
  if (!ftype || !fservice || !ramp || !source) return null
  const outcome = oneOf<Outcome>(raw.outcome, OUTCOMES)
  if (!outcome) return null

  // series: every known array must have the declared length and finite numbers
  const s = raw.series
  if (!isObj(s) || !isObj(s.data)) return null
  const length = finite(s.length)
  if (length === null || length < 1 || length > MAX_SERIES || !Number.isInteger(length)) return null
  const sdata: Record<string, Record<string, number[]>> = {}
  for (const svc of SERVICES) {
    const row = (s.data as Record<string, unknown>)[svc]
    sdata[svc] = {}
    if (!isObj(row)) continue
    for (const m of METRICS) {
      const arr = row[m]
      if (arr === undefined) continue
      if (!Array.isArray(arr) || arr.length !== length) return null
      const out = new Array<number>(length)
      for (let i = 0; i < length; i++) {
        const n = finite(arr[i])
        if (n === null) return null
        out[i] = n
      }
      sdata[svc][m] = out
    }
  }

  const t = isObj(raw.times) ? raw.times : {}
  const config = isObj(raw.config) ? raw.config : {}
  const timeline: TimelineEvent[] = []
  for (const e of list(raw.timeline)) {
    if (!isObj(e)) continue
    const kind = oneOf(e.kind, KINDS)
    const tt = finite(e.t)
    if (!kind || tt === null) continue
    const svc = oneOf<ServiceName>(e.service, SERVICES)
    timeline.push({ t: tt, kind, text: txt(e.text, 300), ...(svc ? { service: svc } : {}) })
  }
  const decisions: Decision[] = []
  for (const d of list(raw.decisions)) {
    if (!isObj(d)) continue
    const stage = oneOf(d.stage, STAGES)
    const src = oneOf(d.source, DSOURCE)
    const status = oneOf(d.status, DSTATUS)
    const tt = finite(d.t)
    if (!stage || !src || !status || tt === null) continue
    decisions.push({ t: tt, stage, title: txt(d.title, 160), detail: txt(d.detail, 600), source: src, status })
  }
  const approvals: Approval[] = []
  for (const a of list(raw.approvals)) {
    if (!isObj(a)) continue
    const action = oneOf<ActionType>(a.action, ACTIONS)
    const target = oneOf<ServiceName>(a.target, SERVICES)
    const origin = oneOf(a.origin, ORIGINS)
    const status = oneOf(a.status, APPROVAL_STATUS)
    if (!action || !target || !origin || !status) continue
    approvals.push({
      id: numOr(a.id, 0, 0, 1e6),
      action,
      target,
      reason: txt(a.reason, 400),
      origin,
      requestedT: numOr(a.requestedT, 0, 0, 1e6),
      expiresT: numOr(a.expiresT, 0, 0, 1e6),
      decidedT: nullableT(a.decidedT),
      status,
      blast: blastRadius(action, target),
    })
  }
  const actions: ActionRecord[] = []
  for (const a of list(raw.actions)) {
    if (!isObj(a)) continue
    const action = oneOf<ActionType>(a.action, ACTIONS)
    const target = oneOf<ServiceName>(a.target, SERVICES)
    const origin = oneOf(a.origin, ORIGINS)
    const result = oneOf(a.result, RESULTS)
    if (!action || !target || !origin || !result) continue
    actions.push({ t: numOr(a.t, 0, 0, 1e6), action, target, origin, result, note: txt(a.note, 200) })
  }
  const alerts: AlertRecord[] = []
  for (const a of list(raw.alerts)) {
    if (!isObj(a)) continue
    const service = oneOf<ServiceName>(a.service, SERVICES)
    const metric = oneOf<MetricName>(a.metric, METRICS)
    const method = oneOf(a.method, ['rule', 'zscore', 'ewma'] as const)
    if (!service || !metric || !method) continue
    alerts.push({
      id: numOr(a.id, 0, 0, 1e6),
      service,
      metric,
      observed: numOr(a.observed, 0, -1e9, 1e9),
      baseline: finite(a.baseline),
      method,
      firstT: numOr(a.firstT, 0, 0, 1e6),
      lastT: numOr(a.lastT, 0, 0, 1e6),
      cleared: a.cleared === true,
    })
  }
  const logs: LogLine[] = []
  for (const l of list(raw.logs)) {
    if (!isObj(l)) continue
    const svc = l.service === 'sentinel' ? 'sentinel' : oneOf<ServiceName>(l.service, SERVICES)
    const level = oneOf(l.level, ['info', 'warn', 'error'] as const)
    if (!svc || !level) continue
    logs.push({ t: numOr(l.t, 0, 0, 1e6), service: svc, level, line: txt(l.line, 300) })
  }
  const downtime: [number, number][] = []
  for (const d of list(raw.downtime)) {
    if (Array.isArray(d) && d.length === 2 && finite(d[0]) !== null && finite(d[1]) !== null) downtime.push([d[0] as number, d[1] as number])
  }

  const multRaw = isObj(sc.fault.multipliers) ? sc.fault.multipliers : {}
  const multipliers: Partial<Record<MetricName, number>> = {}
  for (const m of METRICS) {
    const n = finite(multRaw[m])
    if (n !== null) multipliers[m] = Math.min(20, Math.max(0, n))
  }
  const fixes = list(sc.plausibleFixes).map((x) => oneOf<ActionType>(x, ACTIONS)).filter((x): x is ActionType => x !== null)
  const times = {
    onsetT: numOr(t.onsetT, 0, 0, 1e6),
    detectedT: nullableT(t.detectedT),
    diagnosedT: nullableT(t.diagnosedT),
    actedT: nullableT(t.actedT),
    recoveredT: nullableT(t.recoveredT),
    escalatedT: nullableT(t.escalatedT),
    endedT: nullableT(t.endedT),
  }

  const record: RunRecord = {
    version: 1,
    id,
    createdAt: typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt)) ? new Date(raw.createdAt).toISOString() : new Date(0).toISOString(),
    scenario: {
      id: txt(sc.id, 60) || 'imported',
      name: txt(sc.name, 80) || 'Imported run',
      narrative: txt(sc.narrative, 600),
      source,
      expectedRootCause: txt(sc.expectedRootCause, 240),
      plausibleFixes: fixes,
      fault: {
        type: ftype,
        service: fservice,
        severity: numOr(sc.fault.severity, 3, 1, 5),
        ramp,
        onsetSeconds: numOr(sc.fault.onsetSeconds, 8, 0, 300),
        logLines: list(sc.fault.logLines).map((x) => txt(x, 160)).filter(Boolean).slice(0, 6),
        multipliers,
        unfixable: sc.fault.unfixable === true ? true : undefined,
      },
      load: oneOf(sc.load, LOADS) ?? 'wave',
    },
    seed: Math.trunc(numOr(raw.seed, 1, 0, 4_294_967_295)),
    config: {
      dryRun: config.dryRun === true,
      approval: oneOf(config.approval, ['manual', 'auto-approve', 'auto-reject'] as const) ?? 'manual',
      stabilizationSeconds: numOr(config.stabilizationSeconds, 30, 0, 600),
      retryLimit: numOr(config.retryLimit, 3, 0, 10),
    },
    outcome,
    times,
    mttd: nullableT(raw.mttd),
    ttr: nullableT(raw.ttr),
    downtimeSeconds: numOr(raw.downtimeSeconds, 0, 0, 1e6),
    attempts: numOr(raw.attempts, 0, 0, 100),
    faultStillPresent: raw.faultStillPresent === true,
    timeline,
    decisions,
    approvals,
    actions,
    alerts,
    logs,
    series: expand({ length, data: sdata }),
    downtime,
  }
  return record
}

// ------------------------------------------------------------------ store
export function loadRuns(store: KeyValueStore | null = defaultStore()): RunRecord[] {
  if (!store) return []
  try {
    const raw = store.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map(validateRunRecord).filter((r): r is RunRecord => r !== null)
  } catch {
    return []
  }
}

function write(store: KeyValueStore, runs: RunRecord[]): boolean {
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(runs.map(compact)))
    return true
  } catch {
    return false
  }
}

export interface SaveResult {
  ok: boolean
  /** Number of older runs removed to make room. */
  dropped: number
}

/** Save a run (newest first). Old runs are dropped when the cap or the browser quota is hit. */
export function saveRun(run: RunRecord, store: KeyValueStore | null = defaultStore()): SaveResult {
  if (!store) return { ok: false, dropped: 0 }
  const existing = loadRuns(store).filter((r) => r.id !== run.id)
  let runs = [run, ...existing]
  let dropped = 0
  if (runs.length > MAX_RUNS) {
    dropped += runs.length - MAX_RUNS
    runs = runs.slice(0, MAX_RUNS)
  }
  while (!write(store, runs)) {
    if (runs.length <= 1) return { ok: false, dropped }
    runs = runs.slice(0, -1)
    dropped += 1
  }
  return { ok: true, dropped }
}

export function deleteRun(id: string, store: KeyValueStore | null = defaultStore()): void {
  if (!store) return
  write(store, loadRuns(store).filter((r) => r.id !== id))
}

export function clearRuns(store: KeyValueStore | null = defaultStore()): void {
  store?.removeItem(STORAGE_KEY)
}

// ------------------------------------------------------------------ export and import
export function exportRuns(runs: RunRecord[]): string {
  return JSON.stringify({ format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), runs: runs.map(compact) }, null, 1)
}

export type ImportResult = { ok: true; runs: RunRecord[]; skipped: number } | { ok: false; error: string }

export function parseImport(text: string): ImportResult {
  if (text.length > MAX_IMPORT_BYTES) return { ok: false, error: 'That file is too large to import (limit 12 MB).' }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' }
  }
  if (!isObj(data) || data.format !== EXPORT_FORMAT || !Array.isArray(data.runs)) {
    return { ok: false, error: 'That file is not a Sentinel Lab history export.' }
  }
  const raw = data.runs.slice(0, 50)
  const runs = raw.map(validateRunRecord).filter((r): r is RunRecord => r !== null)
  return { ok: true, runs, skipped: data.runs.length - runs.length }
}

/** Merge imported runs into the store; runs whose id already exists are skipped. */
export function importRuns(runs: RunRecord[], store: KeyValueStore | null = defaultStore()): { added: number; duplicates: number } {
  const have = new Set(loadRuns(store).map((r) => r.id))
  let added = 0
  let duplicates = 0
  for (const r of [...runs].reverse()) {
    if (have.has(r.id)) {
      duplicates++
      continue
    }
    saveRun(r, store)
    have.add(r.id)
    added++
  }
  return { added, duplicates }
}

// ------------------------------------------------------------------ summaries
export interface ScenarioStats {
  scenarioId: string
  name: string
  runs: number
  recovered: number
  successRate: number
  /** Mean time to recover over the recovered runs, seconds. */
  meanTtr: number | null
}

export function summarize(runs: RunRecord[]): ScenarioStats[] {
  const by = new Map<string, RunRecord[]>()
  for (const r of runs) by.set(r.scenario.id, [...(by.get(r.scenario.id) ?? []), r])
  return [...by.entries()].map(([scenarioId, rs]) => {
    const ok = rs.filter((r) => r.outcome === 'recovered' && r.ttr !== null)
    return {
      scenarioId,
      name: rs[0].scenario.name,
      runs: rs.length,
      recovered: rs.filter((r) => r.outcome === 'recovered').length,
      successRate: rs.filter((r) => r.outcome === 'recovered').length / rs.length,
      meanTtr: ok.length ? ok.reduce((a, r) => a + (r.ttr as number), 0) / ok.length : null,
    }
  })
}
