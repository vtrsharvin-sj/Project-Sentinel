import { memo, useMemo } from 'react'
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { METRIC_INFO, SERVICE_COLORS } from '../engine/metricInfo'
import type { RunSeries } from '../engine/record'
import type { MetricName, ServiceName } from '../engine/types'
import { rowsForMetric, servicesFor } from '../lib/series'

export interface ChartMarkers {
  onsetT: number | null
  detectedT: number | null
  actedT: number | null
  recoveredT: number | null
  escalatedT?: number | null
}

export interface Highlight {
  t: number
  service?: ServiceName
  label: string
}

const MARKER_STYLE = [
  { key: 'onsetT', label: 'fault starts', color: '#dc2626' },
  { key: 'detectedT', label: 'detected', color: '#d97706' },
  { key: 'actedT', label: 'action', color: '#2563eb' },
  { key: 'recoveredT', label: 'recovered', color: '#16a34a' },
  { key: 'escalatedT', label: 'escalated', color: '#9333ea' },
] as const

function domainFor(metric: MetricName): [number | string, number | string] {
  switch (metric) {
    case 'cpu_percent':
    case 'memory_percent':
    case 'disk_percent':
    case 'pool_used_percent':
      return [0, 100]
    case 'cache_hit_ratio':
      return [0, 1]
    case 'container_up':
      return [0, 1.2]
    default:
      return [0, 'auto']
  }
}

interface Props {
  series: RunSeries
  metric: MetricName
  markers: ChartMarkers
  downtime: [number, number][]
  highlight?: Highlight | null
  compact?: boolean
  /** Show only up to this second (default: everything). */
  upTo?: number
}

/** Per-service line chart of one metric, with event markers and shaded user-facing downtime. */
function MetricChartBase({ series, metric, markers, downtime, highlight, compact, upTo }: Props) {
  const rows = useMemo(() => rowsForMetric(series, metric, upTo), [series, metric, upTo])
  const services = servicesFor(metric)
  const info = METRIC_INFO[metric]
  const last = rows[rows.length - 1]
  const hl = highlight && highlight.t <= (last?.t ?? 0) ? highlight : null
  const hlValue = hl?.service && rows[hl.t] ? (rows[hl.t][hl.service] as number | undefined) : undefined
  const maxT = last?.t ?? 0
  return (
    <div className={`chart-box${compact ? ' compact' : ''}`} role="img" aria-label={`${info.label} per service over time. ${info.help}`}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <LineChart data={rows} margin={{ top: 14, right: 12, bottom: 0, left: compact ? -14 : -6 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
          <XAxis dataKey="t" type="number" domain={[0, Math.max(maxT, 60)]} tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} tickFormatter={(v: number) => `${v}s`} allowDecimals={false} />
          <YAxis domain={domainFor(metric)} tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} width={compact ? 44 : 52} tickFormatter={(v: number) => (metric === 'error_rate' || metric === 'cache_hit_ratio' ? `${+(v * 100).toFixed(1)}%` : String(Math.round(v)))} />
          <Tooltip
            contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 8, fontSize: 12 }}
            labelFormatter={(v) => `second ${v}`}
            formatter={(v, name) => [info.fmt(Number(v)), String(name)]}
          />
          {downtime.map(([a, b], i) => (
            <ReferenceArea key={`d${i}`} x1={a} x2={b + 1} fill="var(--color-critical)" fillOpacity={0.14} strokeOpacity={0} ifOverflow="hidden" />
          ))}
          {MARKER_STYLE.map(({ key, label, color }, idx) => {
            const x = markers[key as keyof ChartMarkers]
            if (x === null || x === undefined || x > maxT) return null
            // Each marker label sits one row lower than the previous one, so close-by markers never overprint.
            return (
              <ReferenceLine key={key} x={x} stroke={color} strokeDasharray="4 3" strokeWidth={1.5} label={compact ? undefined : { value: label, position: key === 'onsetT' ? 'insideTopLeft' : 'insideTopRight', fill: color, fontSize: 10, dy: idx * 12 }} />
            )
          })}
          {services.map((s) => (
            <Line key={s} type="monotone" dataKey={s} stroke={SERVICE_COLORS[s]} strokeWidth={s === 'gateway' ? 2 : 1.6} dot={false} isAnimationActive={false} connectNulls />
          ))}
          {hl && <ReferenceLine x={hl.t} stroke="var(--color-ai)" strokeWidth={2} label={{ value: hl.label, position: 'insideTopLeft', fill: 'var(--color-ai)', fontSize: 11, fontWeight: 700 }} />}
          {hl && hl.service && hlValue !== undefined && <ReferenceDot x={hl.t} y={hlValue} r={6} fill="var(--color-ai)" stroke="#fff" strokeWidth={2} />}
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}

export const MetricChart = memo(MetricChartBase)

export function ChartLegend({ metric }: { metric: MetricName }) {
  return (
    <div className="legend" aria-hidden>
      {servicesFor(metric).map((s) => (
        <span key={s}>
          <i style={{ background: SERVICE_COLORS[s] }} />
          {s}
        </span>
      ))}
      <span>
        <i className="shade" /> users saw failures
      </span>
    </div>
  )
}
