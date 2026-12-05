import { APPLICABLE } from '../engine/simulator'
import type { RunSeries } from '../engine/record'
import { METRICS, SERVICES, type MetricName, type ServiceName, type Tick } from '../engine/types'

/** Convert the simulator's per-second ticks into column arrays (the shape stored in run records). */
export function ticksToSeries(ticks: Tick[]): RunSeries {
  const data = {} as RunSeries['data']
  for (const s of SERVICES) {
    data[s] = {} as Record<MetricName, number[]>
    for (const m of METRICS) data[s][m] = ticks.map((t) => t.services[s][m])
  }
  return { length: ticks.length, data }
}

export type ChartRow = { t: number } & Partial<Record<ServiceName, number>>

export const servicesFor = (metric: MetricName): ServiceName[] => SERVICES.filter((s) => APPLICABLE[s].includes(metric))

export function rowsForMetric(series: RunSeries, metric: MetricName, upTo = series.length - 1): ChartRow[] {
  const services = servicesFor(metric)
  const rows: ChartRow[] = []
  for (let i = 0; i <= Math.min(upTo, series.length - 1); i++) {
    const row: ChartRow = { t: i }
    for (const s of services) row[s] = series.data[s][metric][i]
    rows.push(row)
  }
  return rows
}
