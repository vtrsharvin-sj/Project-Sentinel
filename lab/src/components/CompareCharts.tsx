import { Bar, CartesianGrid, ComposedChart, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { ScenarioStats } from '../engine/history'
import { METRIC_INFO } from '../engine/metricInfo'
import type { RunRecord } from '../engine/record'
import type { MetricName, ServiceName } from '../engine/types'

/** Time to recover (bars, left axis) and success rate (line, right axis) per scenario. */
export function RecoveryChart({ stats }: { stats: ScenarioStats[] }) {
  const data = stats.map((s) => ({ name: s.name.length > 18 ? `${s.name.slice(0, 17)}…` : s.name, full: s.name, ttr: s.meanTtr === null ? 0 : Math.round(s.meanTtr), success: Math.round(s.successRate * 100), runs: s.runs }))
  return (
    <div>
      <div className="chart-box" role="img" aria-label="Mean time to recover and success rate for each scenario you ran">
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <ComposedChart data={data} margin={{ top: 10, right: 8, bottom: 6, left: -8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
            <XAxis dataKey="name" tick={{ fontSize: 10, fill: 'var(--color-text-muted)' }} interval={0} angle={-25} textAnchor="end" height={64} />
            <YAxis yAxisId="l" tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} width={44} unit=" s" />
            <YAxis yAxisId="r" orientation="right" domain={[0, 100]} tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} width={40} unit="%" />
            <Tooltip contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 8, fontSize: 12 }} />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Bar yAxisId="l" dataKey="ttr" name="Mean time to recover (s)" fill="var(--color-primary)" radius={[4, 4, 0, 0]} isAnimationActive={false} />
            <Line yAxisId="r" dataKey="success" name="Success rate (%)" stroke="var(--color-healthy)" strokeWidth={2.5} dot={{ r: 4 }} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      {/* The wrapper does the hiding: overflow and clip do not apply to a table, which would widen the page on phones. */}
      <div className="sr-only">
      <table>
        <caption>Recovery by scenario</caption>
        <thead>
          <tr>
            <th>Scenario</th>
            <th>Runs</th>
            <th>Success rate</th>
            <th>Mean time to recover</th>
          </tr>
        </thead>
        <tbody>
          {stats.map((s) => (
            <tr key={s.scenarioId}>
              <td>{s.name}</td>
              <td>{s.runs}</td>
              <td>{Math.round(s.successRate * 100)}%</td>
              <td>{s.meanTtr === null ? 'n/a' : `${Math.round(s.meanTtr)} s`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  )
}

/** Two runs of one metric on the same axis, aligned so that second 0 is the moment the fault started. */
export function OverlayChart({ a, b, metric, service }: { a: RunRecord; b: RunRecord; metric: MetricName; service: ServiceName }) {
  const info = METRIC_INFO[metric]
  const len = Math.max(a.series.length - a.times.onsetT, b.series.length - b.times.onsetT)
  const data = Array.from({ length: Math.max(0, len) }, (_, i) => ({
    t: i,
    A: a.series.data[service][metric][a.times.onsetT + i],
    B: b.series.data[service][metric][b.times.onsetT + i],
  }))
  return (
    <div className="chart-box" role="img" aria-label={`${info.label} of ${service} for the two selected runs, aligned at the moment the fault started`}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <LineChart data={data} margin={{ top: 10, right: 12, bottom: 0, left: -6 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
          <XAxis dataKey="t" tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} tickFormatter={(v: number) => `+${v}s`} />
          <YAxis tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} width={52} />
          <Tooltip contentStyle={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 8, fontSize: 12 }} labelFormatter={(v) => `${v}s after the fault started`} formatter={(v) => info.fmt(Number(v))} />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          <Line dataKey="A" name={`A: ${a.scenario.name} (seed ${a.seed})`} stroke="var(--color-primary)" strokeWidth={2} dot={false} isAnimationActive={false} />
          <Line dataKey="B" name={`B: ${b.scenario.name} (seed ${b.seed})`} stroke="var(--color-warning)" strokeWidth={2} dot={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  )
}
