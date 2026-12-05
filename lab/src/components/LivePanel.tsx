import { Activity } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { METRIC_INFO, CHART_METRICS } from '../engine/metricInfo'
import { impactIntervals } from '../engine/simulator'
import { SERVICES, type MetricName, type ServiceName } from '../engine/types'
import { servicesFor, ticksToSeries } from '../lib/series'
import type { LabSession } from '../state/useLabSession'
import { GraphView } from './GraphView'
import { Heatmap } from './Heatmap'
import { ChartLegend, MetricChart, type Highlight } from './MetricChart'
import { Term } from './Term'

type View = 'charts' | 'graph' | 'heat'

interface Props {
  s: LabSession
  highlight: Highlight | null
  /** Metric the AI evidence points at; switches the chart. */
  focusMetric: MetricName | null
}

export function LivePanel({ s, highlight, focusMetric }: Props) {
  const { agent, version } = s
  const [view, setView] = useState<View>('charts')
  const [metric, setMetric] = useState<MetricName>('error_rate')
  const [all, setAll] = useState(false)
  const [heatMode, setHeatMode] = useState<'now' | 'peak'>('now')

  useEffect(() => {
    if (focusMetric) {
      setView('charts')
      setAll(false)
      setMetric(focusMetric)
    }
  }, [focusMetric])

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const series = useMemo(() => ticksToSeries(agent.sim.ticks), [agent, version])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const downtime = useMemo(() => impactIntervals(agent.sim.impact), [agent, version])
  const markers = { onsetT: agent.t >= agent.times.onsetT ? agent.times.onsetT : null, detectedT: agent.times.detectedT, actedT: agent.times.actedT, recoveredT: agent.times.recoveredT, escalatedT: agent.times.escalatedT }
  const health = agent.sim.health()
  const last = agent.sim.lastTick
  const alertCounts = useMemo(() => {
    const c = Object.fromEntries(SERVICES.map((x) => [x, 0])) as Record<ServiceName, number>
    for (const a of agent.detector.activeAlerts()) c[a.service] += 1
    return c
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, version])
  const faultStarted = agent.t >= agent.times.onsetT

  return (
    <section className="card" aria-labelledby="live-h">
      <div className="card-head">
        <h2 id="live-h">
          <Activity size={18} aria-hidden /> 3. Watch it live
        </h2>
        <div className="seg" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'charts'} onClick={() => setView('charts')}>
            Charts
          </button>
          <button type="button" aria-pressed={view === 'graph'} onClick={() => setView('graph')}>
            Graph
          </button>
          <button type="button" aria-pressed={view === 'heat'} onClick={() => setView('heat')}>
            Heat map
          </button>
        </div>
      </div>

      <div className="svc-cards" aria-label="Service health">
        {SERVICES.map((svc) => {
          const m = last?.services[svc]
          return (
            <div key={svc} className={`svc-card ${health[svc]}`}>
              <div className="name">
                <span>{svc}</span>
                <span className="small">{health[svc]}</span>
              </div>
              <div className="svc-stats">
                <span>CPU {m ? METRIC_INFO.cpu_percent.fmt(m.cpu_percent) : '-'}</span>
                <span>Err {m ? METRIC_INFO.error_rate.fmt(m.error_rate) : '-'}</span>
                <span>p95 {m ? METRIC_INFO.p95_latency_ms.fmt(m.p95_latency_ms) : '-'}</span>
                <span>Mem {m ? METRIC_INFO.memory_percent.fmt(m.memory_percent) : '-'}</span>
              </div>
            </div>
          )
        })}
      </div>

      <div style={{ marginTop: 'var(--space-4)' }}>
        {view === 'charts' && (
          <>
            <div className="chart-tabs" role="group" aria-label="Metric">
              {CHART_METRICS.map((m) => (
                <button key={m} type="button" className="chip" aria-pressed={!all && metric === m} onClick={() => (setAll(false), setMetric(m))} title={METRIC_INFO[m].help}>
                  {METRIC_INFO[m].label}
                </button>
              ))}
              <button type="button" className="chip" aria-pressed={all} onClick={() => setAll((v) => !v)}>
                All metrics
              </button>
            </div>
            {all ? (
              <div className="mini-grid">
                {CHART_METRICS.filter((m) => servicesFor(m).length > 0).map((m) => (
                  <div key={m}>
                    <div className="small" style={{ fontWeight: 700 }}>
                      {METRIC_INFO[m].label}
                    </div>
                    <MetricChart series={series} metric={m} markers={markers} downtime={downtime} highlight={highlight} compact />
                  </div>
                ))}
              </div>
            ) : (
              <>
                <p className="small muted" style={{ margin: '0 0 4px' }}>
                  {METRIC_INFO[metric].help}
                </p>
                <MetricChart series={series} metric={metric} markers={markers} downtime={downtime} highlight={highlight} />
              </>
            )}
            <ChartLegend metric={metric} />
            <p className="small muted" style={{ marginTop: 6 }}>
              Dashed lines mark the fault start, <Term id="detector">detection</Term>, action and verified recovery. Shaded bands are <Term id="downtime">downtime</Term>.
            </p>
          </>
        )}
        {view === 'graph' && <GraphView health={health} faultService={faultStarted ? s.scenario.fault.service : null} alertCounts={alertCounts} />}
        {view === 'heat' && (
          <>
            <div className="seg" role="group" aria-label="Heat map mode" style={{ marginBottom: 8 }}>
              <button type="button" aria-pressed={heatMode === 'now'} onClick={() => setHeatMode('now')}>
                Right now
              </button>
              <button type="button" aria-pressed={heatMode === 'peak'} onClick={() => setHeatMode('peak')}>
                Peak so far
              </button>
            </div>
            <Heatmap series={series} mode={heatMode} />
          </>
        )}
      </div>
    </section>
  )
}
