import { APPLICABLE } from './simulator'
import { API_METRICS, SERVICES, type LogLine, type MetricName, type ServiceName, type Tick } from './types'
import { cleanText } from './schema'

/**
 * Builds the body of POST /api/sandbox/analyze: {scenario, snapshots, logs}. Limits follow
 * backend/sentinel/sandbox.py (<= 24 snapshots, <= 30 log lines, name <= 80, summary <= 500,
 * line <= 240 characters, body <= 24 KB). The index lets the UI map evidence ids back to the
 * chart: `s<i>` is snapshot i, `l<i>` is log line i.
 */
export const MAX_SNAPSHOTS = 24
export const MAX_LOGS = 30
export const MAX_BODY_BYTES = 22_000

export interface PayloadSource {
  name: string
  summary: string
  ticks: Tick[]
  logs: LogLine[]
  onsetT: number
  detectedT: number | null
  nowT: number
}

export interface AnalyzePayload {
  scenario: { name: string; summary: string; services: ServiceName[] }
  snapshots: { t: number; service: ServiceName; metrics: Record<string, number> }[]
  logs: { t: number; service: ServiceName; line: string }[]
}

export interface PayloadIndex {
  snapshots: { t: number; service: ServiceName }[]
  /** Service of each log line, in order (l<i>). */
  logService: ServiceName[]
  logTimes: number[]
}

const API_SET = new Set<string>(API_METRICS)

export function buildAnalyzePayload(src: PayloadSource): { payload: AnalyzePayload; index: PayloadIndex } {
  const anchor = src.detectedT ?? src.nowT
  const wanted = [Math.max(0, src.onsetT - 10), anchor, anchor + 4, anchor + 8, anchor + 14, src.nowT]
  const times = [...new Set(wanted.map((t) => Math.min(Math.max(0, Math.round(t)), src.nowT)))].sort((a, b) => a - b)

  const snapshots: AnalyzePayload['snapshots'] = []
  for (const t of times) {
    const tick = src.ticks[t]
    if (!tick) continue
    for (const s of SERVICES) {
      const metrics: Record<string, number> = {}
      for (const m of APPLICABLE[s] as MetricName[]) {
        if (!API_SET.has(m)) continue
        metrics[m] = Math.round(tick.services[s][m] * 1000) / 1000
      }
      snapshots.push({ t, service: s, metrics })
    }
  }
  const trimmedSnaps = snapshots.slice(0, MAX_SNAPSHOTS)

  // logs from the fault's neighbourhood, errors first, never Sentinel's own decisions
  const from = src.onsetT - 5
  const pool = src.logs.filter((l) => l.service !== 'sentinel' && l.t >= from && l.t <= src.nowT)
  const weight = (l: LogLine) => (l.level === 'error' ? 0 : l.level === 'warn' ? 1 : 2)
  const picked = [...pool].sort((a, b) => weight(a) - weight(b) || a.t - b.t).slice(0, MAX_LOGS).sort((a, b) => a.t - b.t)
  const logs: AnalyzePayload['logs'] = []
  const logService: ServiceName[] = []
  const logTimes: number[] = []
  for (const l of picked) {
    const line = cleanText(l.line, 240)
    if (!line) continue
    logs.push({ t: l.t, service: l.service as ServiceName, line })
    logService.push(l.service as ServiceName)
    logTimes.push(l.t)
  }

  const payload: AnalyzePayload = {
    scenario: {
      name: (cleanText(src.name, 80) || 'Simulated incident').slice(0, 80),
      summary: (cleanText(src.summary, 500) || 'A simulated incident').slice(0, 500),
      services: [...SERVICES],
    },
    snapshots: trimmedSnaps,
    logs,
  }
  // stay under the proxy's body limit: drop the oldest snapshots, then log lines
  while (JSON.stringify(payload).length > MAX_BODY_BYTES && payload.logs.length > 6) {
    payload.logs.pop()
    logService.pop()
    logTimes.pop()
  }
  while (JSON.stringify(payload).length > MAX_BODY_BYTES && payload.snapshots.length > 4) payload.snapshots.shift()
  const index: PayloadIndex = {
    snapshots: payload.snapshots.map((s) => ({ t: s.t, service: s.service })),
    logService,
    logTimes,
  }
  return { payload, index }
}
