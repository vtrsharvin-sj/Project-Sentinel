import { useMemo } from 'react'
import { METRIC_INFO, anomalyScore, peakAnomaly } from '../engine/metricInfo'
import type { RunSeries } from '../engine/record'
import { APPLICABLE } from '../engine/simulator'
import { SERVICES, type MetricName } from '../engine/types'
import { Term } from './Term'

const COLS: MetricName[] = ['cpu_percent', 'memory_percent', 'p95_latency_ms', 'error_rate', 'request_rate', 'disk_percent', 'pool_used_percent', 'cache_hit_ratio']
const SHORT: Record<string, string> = { cpu_percent: 'CPU', memory_percent: 'Mem', p95_latency_ms: 'p95', error_rate: 'Err', request_rate: 'Req', disk_percent: 'Disk', pool_used_percent: 'Pool', cache_hit_ratio: 'Cache' }

interface Props {
  series: RunSeries
  mode: 'now' | 'peak'
  /** Second to show in "now" mode and the last second included in "peak" mode. */
  at?: number
}

/** Service x metric grid; darker means further from the healthy baseline (see the anomaly score tooltip). */
export function Heatmap({ series, mode, at }: Props) {
  const idx = Math.min(at ?? series.length - 1, series.length - 1)
  const cells = useMemo(
    () =>
      SERVICES.map((s) =>
        COLS.map((m) => {
          if (!APPLICABLE[s].includes(m)) return null
          const arr = series.data[s][m]
          return { score: mode === 'now' ? anomalyScore(arr, idx) : peakAnomaly(arr, idx), value: arr[idx] }
        }),
      ),
    [series, mode, idx],
  )
  return (
    <div>
      <div className="heatmap" role="table" aria-label="Anomaly heat map: services by metric" style={{ gridTemplateColumns: `82px repeat(${COLS.length}, minmax(34px, 1fr))` }}>
        <div role="row" style={{ display: 'contents' }}>
          <div />
          {COLS.map((m) => (
            <div key={m} className="heat-head" role="columnheader" title={METRIC_INFO[m].help}>
              {SHORT[m]}
            </div>
          ))}
        </div>
        {SERVICES.map((s, r) => (
          <div key={s} role="row" style={{ display: 'contents' }}>
            <div className="heat-row" role="rowheader">
              {s}
            </div>
            {cells[r].map((c, i) => {
              const m = COLS[i]
              if (!c) {
                return (
                  <div key={m} className="heat-cell muted" role="cell" aria-label={`${s} ${METRIC_INFO[m].label}: not measured`}>
                    -
                  </div>
                )
              }
              const pct = Math.min(100, (c.score / 6) * 100)
              return (
                <div
                  key={m}
                  className="heat-cell"
                  role="cell"
                  tabIndex={0}
                  title={`${s} · ${METRIC_INFO[m].label}: ${METRIC_INFO[m].fmt(c.value)} (${mode === 'peak' ? 'peak ' : ''}anomaly score ${c.score.toFixed(1)})`}
                  aria-label={`${s} ${METRIC_INFO[m].label}: anomaly score ${c.score.toFixed(1)}, value ${METRIC_INFO[m].fmt(c.value)}`}
                  style={{ background: `color-mix(in srgb, var(--color-critical) ${pct}%, var(--color-surface-2))`, color: pct > 55 ? '#fff' : 'var(--color-text)' }}
                >
                  {c.score >= 0.5 ? c.score.toFixed(1) : ''}
                </div>
              )
            })}
          </div>
        ))}
      </div>
      <p className="small muted" style={{ marginTop: 8 }}>
        Score = distance from the healthy baseline in standard deviations. Below 3 is normal noise, above 6 is clearly broken. See <Term id="heatmap">how to read it</Term>.
      </p>
    </div>
  )
}
