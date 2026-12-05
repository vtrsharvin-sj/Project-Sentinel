import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Skeleton } from './ui/Skeleton'
import { fetchMetrics, usePolling, type MetricDef, type MetricSampleDto, type WindowId } from '../dashboardData'

export interface ChartPoint {
  ts: number
  value: number
}
export interface ChartMarker {
  ts: number
  label: string
}

export const CHART_POLL_MS = 3000

/** Convert API samples to sorted chart points, dropping non-finite values and applying the display scale. */
export function toChartData(samples: MetricSampleDto[] | undefined, scale = 1): ChartPoint[] {
  return (samples ?? [])
    .filter((s) => Number.isFinite(s.ts) && Number.isFinite(s.value))
    .map((s) => ({ ts: s.ts, value: s.value * scale }))
    .sort((a, b) => a.ts - b.ts)
}

const fmtTime = (ts: number) =>
  new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

interface Props {
  service: string
  metric: MetricDef
  window: WindowId
  /** Anomaly / incident markers drawn as vertical lines. */
  markers?: ChartMarker[]
  height?: number
}

export default function MetricChart({ service, metric, window, markers = [], height = 160 }: Props) {
  const { data, error, loading } = usePolling(
    () => fetchMetrics(service, metric.key, window),
    CHART_POLL_MS,
    [service, metric.key, window],
  )
  const points = toChartData(data?.samples, metric.scale ?? 1)
  const last = points.length ? points[points.length - 1].value : undefined
  const min = points.length ? points[0].ts : 0
  const max = points.length ? points[points.length - 1].ts : 0
  const visibleMarkers = markers.filter((m) => m.ts >= min && m.ts <= max)

  return (
    <div className="metric-chart card" data-testid={`chart-${service}-${metric.key}`}>
      <div className="metric-chart-head">
        <span className="metric-chart-title">{metric.label}</span>
        <span className="metric-chart-value" style={{ color: metric.color }}>
          {last === undefined ? '—' : `${last.toFixed(metric.unit === '%' ? 1 : 2)}${metric.unit}`}
        </span>
      </div>
      <div className="metric-chart-body" style={{ height }}>
        {loading && !data ? (
          <div className="empty-state muted" role="status"><Skeleton height="100%" /></div>
        ) : error && !data ? (
          <div className="empty-state error-text">{error}</div>
        ) : points.length === 0 ? (
          <div className="empty-state muted">No samples in this window</div>
        ) : (
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart data={points} margin={{ top: 6, right: 8, bottom: 0, left: -18 }}>
              <CartesianGrid stroke="var(--color-border)" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="ts"
                type="number"
                scale="time"
                domain={['dataMin', 'dataMax']}
                tickFormatter={fmtTime}
                stroke="var(--color-text-muted)"
                fontSize={10}
                minTickGap={40}
              />
              <YAxis stroke="var(--color-text-muted)" fontSize={10} domain={[0, 'auto']} />
              <Tooltip
                contentStyle={{ background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', borderRadius: 8 }}
                labelFormatter={(v) => fmtTime(Number(v))}
                formatter={(v) => [`${Number(v).toFixed(2)}${metric.unit}`, metric.label]}
              />
              {visibleMarkers.map((m, i) => (
                <ReferenceLine
                  key={`${m.ts}-${i}`}
                  x={m.ts}
                  stroke="#ff5c6c"
                  strokeDasharray="4 3"
                  label={{ value: m.label, fill: '#ff5c6c', fontSize: 10, position: 'insideTopRight' }}
                />
              ))}
              <Line
                type="monotone"
                dataKey="value"
                stroke={metric.color}
                strokeWidth={2}
                dot={false}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  )
}

