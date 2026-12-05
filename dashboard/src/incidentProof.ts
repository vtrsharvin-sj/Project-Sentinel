import { API_BASE, ApiError, getAuthToken, request } from './api'
import { METRIC_DEFS } from './dashboardData'

/** Shape of GET /api/incidents/{id}/proof (backend/sentinel/proof.py). Pure helpers, no React. */

export interface ProofAlert {
  service: string
  metric: string
  observed?: number | null
  baseline?: number | null
  method?: string | null
  state?: string
  first_ts: number
}
export interface ProofEvidence {
  id: string
  kind: 'metric' | 'log' | 'event' | 'unknown'
  found: boolean
  ts: number | null
  service: string | null
  text: string
  highlight: string | null
}
export interface ProofSafeguard {
  id: string
  label: string
  status: 'pass' | 'fail' | 'pending' | 'info'
  detail: string
}
export interface ProofAction {
  type: string
  target: string
  reason?: string
  status: string
  applied: boolean
  ts: number | null
  attempt?: number
  attempts?: number
  by: string
  approval: { status: string; operator?: string | null; decided_ts?: number | null } | null
  detail?: string | null
}
export interface ProofSeries {
  metric: string
  samples: { ts: number; value: number }[]
}
export interface ProofChart {
  service: string | null
  start: number
  end: number
  series: ProofSeries[]
  markers: { detected: number | null; action_applied: number | null; recovered: number | null }
  downtime: { start: number; end: number } | null
}
export interface ProofTimings {
  detect_s: number | null
  diagnose_s: number | null
  act_s: number | null
  recover_s: number | null
  total_s: number | null
  manual_baseline_s: number
  saved_s: number | null
}
export interface ProofDoc {
  incident_id: number
  state: string
  status: 'resolved' | 'escalated' | 'in_progress'
  complete: boolean
  headline: string
  service: string | null
  trigger: {
    kind: 'anomaly' | 'fault' | 'predicted'
    text: string
    fault: { scenario?: string; target?: string; ts: number } | null
    alerts: ProofAlert[]
    onset_ts: number | null
    detected_ts: number
  }
  evidence: ProofEvidence[]
  decision: {
    root_cause: string | null
    category: string | null
    affected_service: string | null
    confidence: number | null
    source: 'llm' | 'rule_based' | null
    model?: string | null
    recommended_action_type: string | null
    report_ts: number | null
    planner: { ts: number; source?: string; action_type?: string; target?: string; reason?: string; outcome?: string; notes: string[] } | null
    why_this_action: string | null
    rejected_alternatives: { text: string; why: string }[]
  }
  safeguards: ProofSafeguard[]
  action: ProofAction | null
  chart: ProofChart
  verification: {
    ts: number
    passed: boolean | null
    detail: string
    observed: Record<string, number>
    health_ok?: boolean | null
    remaining_alerts?: number | null
  } | null
  timings: ProofTimings
  learned: {
    text: string
    knowledge: { service?: string; category?: string; root_cause?: string; action?: string; outcome?: string; ttr_seconds?: number | null } | null
    runbook: { title: string; category: string; steps: Record<string, unknown>[]; times_used: number; average_ttr_seconds?: number | null } | null
  }
  generated_ts: number
}

export const proofApi = {
  get: (id: string | number) => request<ProofDoc>(`/incidents/${id}/proof`),
}

/** Download the proof as Markdown (with the auth header) and save it as a file. */
export async function downloadProof(id: string | number): Promise<void> {
  const token = await getAuthToken()
  const res = await fetch(`${API_BASE}/incidents/${id}/proof?format=md`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  if (!res.ok) throw new ApiError(res.status, `Proof download failed (${res.status})`)
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = `incident-${id}-proof.md`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

// ---- formatting ----

/** "38 s", "2.5 min". */
export function fmtSeconds(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return 'n/a'
  if (v < 120) return `${Math.round(v)} s`
  if (v < 7200) return `${Number((v / 60).toFixed(1))} min`
  return `${Number((v / 3600).toFixed(1))} h`
}

/** Split `text` around the first occurrence of `highlight` so the key value can be emphasised. */
export function highlightParts(text: string, highlight: string | null | undefined): { text: string; hit: boolean }[] {
  if (!highlight) return [{ text, hit: false }]
  const i = text.indexOf(highlight)
  if (i < 0) return [{ text, hit: false }]
  return [
    { text: text.slice(0, i), hit: false },
    { text: highlight, hit: true },
    { text: text.slice(i + highlight.length), hit: false },
  ].filter((p) => p.text !== '')
}

export interface PhaseCell {
  key: string
  label: string
  seconds: number | null
}

/** The four phases shown against the manual baseline. */
export function phaseCells(t: ProofTimings): PhaseCell[] {
  return [
    { key: 'detect', label: 'Detect', seconds: t.detect_s },
    { key: 'diagnose', label: 'Diagnose', seconds: t.diagnose_s },
    { key: 'act', label: 'Act', seconds: t.act_s },
    { key: 'recover', label: 'Recover', seconds: t.recover_s },
  ]
}

/** Share of the manual baseline Sentinel used, 0..100, or null when not recovered. */
export function baselineShare(t: ProofTimings): number | null {
  if (t.total_s == null || !t.manual_baseline_s) return null
  return Math.min(100, Math.max(0, (t.total_s / t.manual_baseline_s) * 100))
}

export interface ChartMetricView {
  metric: string
  label: string
  unit: string
  color: string
  rows: { ts: number; value: number }[]
}

/** Series prepared for display: friendly label, unit and colour, error_rate scaled to percent. */
export function chartViews(chart: ProofChart): ChartMetricView[] {
  return chart.series.map((s) => {
    const def = METRIC_DEFS.find((d) => d.key === s.metric)
    const scale = def?.scale ?? 1
    return {
      metric: s.metric,
      label: def?.label ?? s.metric.replace(/_/g, ' '),
      unit: def?.unit ?? '',
      color: def?.color ?? '#4f8cff',
      rows: s.samples.filter((p) => Number.isFinite(p.ts) && Number.isFinite(p.value)).map((p) => ({ ts: p.ts, value: p.value * scale })),
    }
  })
}

export interface ChartMarker {
  key: 'detected' | 'action_applied' | 'recovered'
  label: string
  ts: number
  color: string
}

const MARKER_STYLE: Record<ChartMarker['key'], { label: string; color: string }> = {
  detected: { label: 'Detected', color: '#f5b942' },
  action_applied: { label: 'Fix applied', color: '#4f8cff' },
  recovered: { label: 'Recovered', color: '#2ecc8f' },
}

/** Vertical markers that exist for this incident, in time order. */
export function chartMarkers(chart: ProofChart): ChartMarker[] {
  return (Object.keys(MARKER_STYLE) as ChartMarker['key'][])
    .map((key) => ({ key, ts: chart.markers[key], ...MARKER_STYLE[key] }))
    .filter((m): m is ChartMarker => typeof m.ts === 'number')
    .sort((a, b) => a.ts - b.ts)
}

/** Latest resolved incident from the incident list (most recently resolved, then highest id). */
export function latestResolved<T extends { id: number | string; state: string; resolved_ts?: unknown; created_ts?: unknown }>(
  incidents: T[],
): T | null {
  const done = incidents.filter((i) => i.state === 'resolved')
  if (done.length === 0) return null
  const at = (i: T) => {
    const v = typeof i.resolved_ts === 'number' ? i.resolved_ts : typeof i.created_ts === 'number' ? i.created_ts : 0
    return v
  }
  return [...done].sort((a, b) => at(b) - at(a) || Number(b.id) - Number(a.id))[0]
}
