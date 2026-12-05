import { Download, FileCode2, GitCompare, History as HistoryIcon, Play, Trash2, Upload } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { OverlayChart, RecoveryChart } from '../components/CompareCharts'
import { Heatmap } from '../components/Heatmap'
import { ChartLegend, MetricChart } from '../components/MetricChart'
import { OutcomeBadge, RunStats, exportJson, exportPy } from '../components/RunSummary'
import { Term } from '../components/Term'
import { clearRuns, deleteRun, exportRuns, importRuns, loadRuns, parseImport, summarize } from '../engine/history'
import { CHART_METRICS, METRIC_INFO } from '../engine/metricInfo'
import type { RunRecord } from '../engine/record'
import { SERVICES, type MetricName, type ServiceName } from '../engine/types'
import { downloadText, fmtSeconds } from '../lib/download'
import { servicesFor } from '../lib/series'

const when = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function HistoryPage() {
  const [runs, setRuns] = useState<RunRecord[]>(() => loadRuns())
  const [openId, setOpenId] = useState<string | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [metric, setMetric] = useState<MetricName>('error_rate')
  const [service, setService] = useState<ServiceName>('gateway')
  const [confirmClear, setConfirmClear] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    document.title = 'History · Sentinel Lab'
  }, [])

  const reload = () => setRuns(loadRuns())
  const open = runs.find((r) => r.id === openId) ?? null
  const stats = useMemo(() => summarize(runs), [runs])
  const [a, b] = picked.map((id) => runs.find((r) => r.id === id)).filter((r): r is RunRecord => !!r)

  const togglePick = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p.slice(-1), id]))

  const onImport = async (file: File | undefined) => {
    if (!file) return
    const text = await file.text()
    const parsed = parseImport(text)
    if (!parsed.ok) {
      setNote(parsed.error)
      return
    }
    const r = importRuns(parsed.runs)
    reload()
    setNote(`Imported ${r.added} run${r.added === 1 ? '' : 's'}${r.duplicates ? `, ${r.duplicates} already there` : ''}${parsed.skipped ? `, ${parsed.skipped} skipped because they were not valid` : ''}.`)
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>History</h1>
          <p>Every run is saved in this browser: scenario, timeline, metrics, decisions, times and outcome. Compare runs, delete them, or move them with JSON export and import.</p>
        </div>
        <div className="row">
          <button type="button" className="btn" onClick={() => downloadText('sentinel-lab-history.json', exportRuns(runs), 'application/json')} disabled={runs.length === 0}>
            <Download size={16} aria-hidden /> Export JSON
          </button>
          <button type="button" className="btn" onClick={() => fileRef.current?.click()}>
            <Upload size={16} aria-hidden /> Import JSON
          </button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => (onImport(e.target.files?.[0]), (e.target.value = ''))} aria-label="Import history JSON file" />
        </div>
      </div>

      {note && (
        <div className="callout" role="status" style={{ marginBottom: 'var(--space-4)' }}>
          {note}
        </div>
      )}

      {runs.length === 0 ? (
        <div className="card empty">
          <HistoryIcon size={36} aria-hidden />
          <h3>No runs yet</h3>
          <p>Run a scenario in the Playground and it appears here automatically. You can also import a history file exported earlier.</p>
          <Link to="/playground" className="btn primary">
            <Play size={16} aria-hidden /> Open the Playground
          </Link>
        </div>
      ) : (
        <div className="stack">
          <section className="card" aria-labelledby="tbl-h">
            <div className="card-head">
              <h2 id="tbl-h">Your runs ({runs.length})</h2>
              <div className="row">
                <span className="small muted">Tick two runs to compare them.</span>
                {confirmClear ? (
                  <>
                    <button type="button" className="btn sm danger" onClick={() => (clearRuns(), reload(), setConfirmClear(false), setOpenId(null), setPicked([]))}>
                      Yes, delete all {runs.length}
                    </button>
                    <button type="button" className="btn sm" onClick={() => setConfirmClear(false)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn sm" onClick={() => setConfirmClear(true)}>
                    <Trash2 size={14} aria-hidden /> Clear all
                  </button>
                )}
              </div>
            </div>
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>
                      <span className="sr-only">Compare</span>
                    </th>
                    <th>Scenario</th>
                    <th>Outcome</th>
                    <th>
                      <Term id="mttd">Detect</Term>
                    </th>
                    <th>
                      <Term id="ttr">Recover</Term>
                    </th>
                    <th>
                      <Term id="downtime">Downtime</Term>
                    </th>
                    <th>Seed</th>
                    <th>When</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((r) => (
                    <tr key={r.id} className={r.id === openId ? 'sel' : ''}>
                      <td>
                        <input type="checkbox" checked={picked.includes(r.id)} onChange={() => togglePick(r.id)} aria-label={`Compare ${r.scenario.name}, seed ${r.seed}`} />
                      </td>
                      <td>
                        <strong>{r.scenario.name}</strong> {r.scenario.source !== 'library' && <span className={`badge ${r.scenario.source === 'custom-ai' ? 'ai' : 'info'}`}>{r.scenario.source === 'custom-ai' ? 'AI' : 'yours'}</span>}
                      </td>
                      <td>
                        <OutcomeBadge outcome={r.outcome} />
                      </td>
                      <td>{fmtSeconds(r.mttd)}</td>
                      <td>{fmtSeconds(r.ttr)}</td>
                      <td>{fmtSeconds(r.downtimeSeconds)}</td>
                      <td className="mono">{r.seed}</td>
                      <td className="small muted">{when(r.createdAt)}</td>
                      <td>
                        <div className="row" style={{ flexWrap: 'nowrap' }}>
                          <button type="button" className="btn sm" onClick={() => setOpenId(r.id === openId ? null : r.id)} aria-expanded={r.id === openId}>
                            {r.id === openId ? 'Close' : 'Open'}
                          </button>
                          <button type="button" className="btn sm" onClick={() => (deleteRun(r.id), setPicked((p) => p.filter((x) => x !== r.id)), r.id === openId && setOpenId(null), reload())} aria-label={`Delete ${r.scenario.name}, seed ${r.seed}`}>
                            <Trash2 size={14} aria-hidden />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="card" aria-labelledby="cmp-h">
            <div className="card-head">
              <h2 id="cmp-h">
                <GitCompare size={18} aria-hidden /> Time to recover and success rate by scenario
              </h2>
            </div>
            <RecoveryChart stats={stats} />
            <p className="small muted">Bars show the mean <Term id="ttr">time to recover</Term> of the runs that recovered. The line is the share of runs that recovered. Few runs means a rough picture.</p>
          </section>

          {a && b && (
            <section className="card" aria-labelledby="two-h">
              <div className="card-head">
                <h2 id="two-h">Compare two runs</h2>
                <div className="row">
                  <select className="input" style={{ width: 'auto' }} aria-label="Metric" value={metric} onChange={(e) => setMetric(e.target.value as MetricName)}>
                    {CHART_METRICS.map((m) => (
                      <option key={m} value={m}>
                        {METRIC_INFO[m].label}
                      </option>
                    ))}
                  </select>
                  <select className="input" style={{ width: 'auto' }} aria-label="Service" value={servicesFor(metric).includes(service) ? service : servicesFor(metric)[0]} onChange={(e) => setService(e.target.value as ServiceName)}>
                    {servicesFor(metric).map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="table-wrap" style={{ marginBottom: 12 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th />
                      <th>A</th>
                      <th>B</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(
                      [
                        ['Scenario', (r: RunRecord) => r.scenario.name],
                        ['Outcome', (r: RunRecord) => r.outcome],
                        ['Time to detect', (r: RunRecord) => fmtSeconds(r.mttd)],
                        ['Time to recover', (r: RunRecord) => fmtSeconds(r.ttr)],
                        ['Downtime', (r: RunRecord) => fmtSeconds(r.downtimeSeconds)],
                        ['Attempts', (r: RunRecord) => String(r.attempts)],
                        ['Actions', (r: RunRecord) => r.actions.map((x) => `${x.action} ${x.target}`).join(', ') || '-'],
                        ['Approvals', (r: RunRecord) => r.approvals.map((x) => `${x.action}: ${x.status}`).join(', ') || '-'],
                      ] as [string, (r: RunRecord) => string][]
                    ).map(([label, f]) => (
                      <tr key={label}>
                        <th scope="row">{label}</th>
                        <td>{f(a)}</td>
                        <td>{f(b)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <OverlayChart a={a} b={b} metric={metric} service={servicesFor(metric).includes(service) ? service : servicesFor(metric)[0]} />
            </section>
          )}

          {open && <RunDetail run={open} />}
        </div>
      )}
      {runs.length > 0 && picked.length === 1 && <p className="small muted">Tick one more run to compare.</p>}
    </div>
  )
}

function RunDetail({ run }: { run: RunRecord }) {
  const [metric, setMetric] = useState<MetricName>('error_rate')
  return (
    <section className="card" aria-labelledby="det-h">
      <div className="card-head">
        <h2 id="det-h">
          {run.scenario.name} <span className="muted small">seed {run.seed}</span>
        </h2>
        <div className="row">
          <OutcomeBadge outcome={run.outcome} />
          <button type="button" className="btn sm" onClick={() => exportPy(run)}>
            <FileCode2 size={14} aria-hidden /> Matplotlib script
          </button>
          <button type="button" className="btn sm" onClick={() => exportJson(run)}>
            <Download size={14} aria-hidden /> JSON
          </button>
        </div>
      </div>
      <p className="muted">{run.scenario.narrative}</p>
      <RunStats run={run} />
      <div className="chart-tabs" role="group" aria-label="Metric" style={{ marginTop: 'var(--space-4)' }}>
        {CHART_METRICS.map((m) => (
          <button key={m} type="button" className="chip" aria-pressed={metric === m} onClick={() => setMetric(m)} title={METRIC_INFO[m].help}>
            {METRIC_INFO[m].label}
          </button>
        ))}
      </div>
      <MetricChart series={run.series} metric={metric} markers={{ ...run.times }} downtime={run.downtime} />
      <ChartLegend metric={metric} />
      <div className="grid-2" style={{ marginTop: 'var(--space-4)' }}>
        <div>
          <h3>Timeline</h3>
          <ol className="small" style={{ paddingLeft: 18 }}>
            {run.timeline.map((e, i) => (
              <li key={i}>
                <span className="mono">{e.t}s</span> {e.text}
              </li>
            ))}
          </ol>
        </div>
        <div>
          <h3>
            <Term id="heatmap">Anomaly heat map</Term> (peak)
          </h3>
          <Heatmap series={run.series} mode="peak" />
        </div>
      </div>
      <h3 style={{ marginTop: 'var(--space-4)' }}>Decisions</h3>
      <ul className="small" style={{ paddingLeft: 18 }}>
        {run.decisions.map((d, i) => (
          <li key={i}>
            <span className="mono">{d.t}s</span> <strong>{d.title}</strong> {d.detail && <span className="muted">{d.detail}</span>}
          </li>
        ))}
      </ul>
      {run.ai && (
        <div className="callout" style={{ marginTop: 'var(--space-3)' }}>
          <div className="small">
            <strong>{run.ai.source === 'ai' ? 'AI analysis' : 'Offline explainer'}:</strong> {run.ai.analysis.root_cause} Suggested {run.ai.analysis.recommended_action} on {run.ai.analysis.service} ({Math.round(run.ai.analysis.confidence * 100)}% sure){run.ai.executed ? '; it was executed' : ''}.
          </div>
        </div>
      )}
      <p className="small muted">
        Services in this run: {SERVICES.join(', ')}. The run {run.faultStillPresent ? 'ended with the injected fault still present' : 'ended with the injected fault gone'}.
      </p>
    </section>
  )
}
