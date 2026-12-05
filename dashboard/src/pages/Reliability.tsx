import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import Gauge, { GaugeTone } from '../components/Gauge'
import ScoreDial from '../components/ScoreDial'
import { Button, Card, EmptyState, Icons, PageHeader, SkeletonGrid } from '../components/ui'
import { useStore } from '../store'

export interface SloRow {
  service: string
  slo: 'availability' | 'latency' | string
  objective: number
  target_p95_ms?: number | null
  samples: number
  compliance: number
  error_budget_remaining_pct: number
  burn_rate: number
  alerting: boolean
}

interface ValueSummary {
  autonomous_resolution_rate?: number | null
  mttd_seconds?: number | null
  mttr_seconds?: number | null
  total_downtime_avoided_seconds?: number
  total_cost_incurred?: number
  manual_baseline_seconds?: number
  cost_per_minute?: number
}

export function burnTone(burn: number, threshold: number): GaugeTone {
  if (burn > threshold) return 'danger'
  if (burn > threshold / 2) return 'warn'
  return 'ok'
}

export function fmtDuration(s?: number | null): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return 'n/a'
  if (s < 60) return `${Math.round(s)}s`
  if (s < 3600) return `${(s / 60).toFixed(1)}m`
  return `${(s / 3600).toFixed(1)}h`
}

function fmtMoney(n?: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a'
  return `$${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`
}

function SloCard({ svc, rows, threshold }: { svc: string; rows: SloRow[]; threshold: number }) {
  return (
    <div className="card slo-card">
      <h3>{svc}</h3>
      {rows.map((r) => {
        const tone = burnTone(r.burn_rate, threshold)
        return (
          <div className="slo-row" key={r.slo}>
            <div className="slo-info">
              <div className="slo-kind">
                {r.slo === 'latency' ? `Latency p95 ≤ ${r.target_p95_ms ?? '?'} ms` : 'Availability'}
                {r.alerting && <span className="chip conn-disconnected">burning</span>}
              </div>
              <div className="muted">
                Compliance {(r.compliance * 100).toFixed(2)}% (objective {r.objective}%) · {r.samples} samples
              </div>
              <div className={`burn burn-${tone}`} data-testid="burn-rate">
                Burn rate {r.burn_rate.toFixed(2)}× <span className="muted">(alert &gt; {threshold}×)</span>
              </div>
            </div>
            <Gauge value={r.error_budget_remaining_pct} label="Error budget left" size={110} />
          </div>
        )
      })}
    </div>
  )
}

function Bar({ label, seconds, max, tone }: { label: string; seconds: number; max: number; tone: string }) {
  const pct = max > 0 ? Math.min(100, (seconds / max) * 100) : 0
  return (
    <div className="cmp-row">
      <span className="cmp-label">{label}</span>
      <div className="cmp-track">
        <div className={`cmp-bar cmp-${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="cmp-val">{fmtDuration(seconds)}</span>
    </div>
  )
}

function ValuePanel({ v }: { v: ValueSummary }) {
  const rate = v.autonomous_resolution_rate
  const manual = v.manual_baseline_seconds ?? 0
  const mttr = v.mttr_seconds
  const max = Math.max(manual, mttr ?? 0)
  return (
    <div className="card value-panel">
      <h3>Business value</h3>
      <div className="stat-grid">
        <Stat label="Autonomous resolution" value={rate == null ? 'n/a' : `${(rate * 100).toFixed(0)}%`} />
        <Stat label="MTTD" value={fmtDuration(v.mttd_seconds)} />
        <Stat label="MTTR" value={fmtDuration(mttr)} />
        <Stat label="Downtime avoided" value={fmtDuration(v.total_downtime_avoided_seconds ?? 0)} />
        <Stat label="Downtime cost" value={fmtMoney(v.total_cost_incurred)} />
      </div>
      <h3 className="cmp-title">Sentinel vs manual response</h3>
      {mttr == null ? (
        <div className="muted">No resolved incidents yet to compare.</div>
      ) : (
        <>
          <Bar label="Sentinel MTTR" seconds={mttr} max={max} tone="sentinel" />
          <Bar label="Manual baseline" seconds={manual} max={max} tone="manual" />
        </>
      )}
      <div className="muted value-foot">
        Estimated at {fmtMoney(v.cost_per_minute)}/min of downtime. Avoided time is the manual baseline minus the actual
        time to recover.
      </div>
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="muted">{label}</div>
    </div>
  )
}

export default function Reliability() {
  const config = useStore((s) => s.config)
  const threshold = Number(config.burn_rate_alert) > 0 ? Number(config.burn_rate_alert) : 2
  const [slos, setSlos] = useState<SloRow[] | null>(null)
  const [score, setScore] = useState<{ score: number; trend: { ts?: number; score: number }[] } | null>(null)
  const [value, setValue] = useState<ValueSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [s, r, v] = await Promise.all([api.slo(), api.resilience(), api.value()])
      setSlos(s?.slos ?? [])
      setScore({ score: r?.score ?? 0, trend: r?.trend ?? s?.trend ?? [] })
      setValue(v ?? {})
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load reliability data')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 30000)
    return () => clearInterval(t)
  }, [load])

  const byService = new Map<string, SloRow[]>()
  for (const r of slos ?? []) byService.set(r.service, [...(byService.get(r.service) ?? []), r])

  return (
    <div className="reliability-page">
      <PageHeader
        icon={Icons.Gauge}
        title="Reliability"
        description="How dependable your services are, measured against the goals (SLOs) you set, and how much time Sentinel saves."
        actions={
          <Button variant="secondary" onClick={() => void load()} loading={loading}>
            Refresh
          </Button>
        }
      />
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {loading && !slos && !error && <SkeletonGrid count={2} label="Loading reliability data…" />}
      {score && (
        <div className="reliability-top">
          <div className="card dial-card">
            <h3>Resilience score</h3>
            <ScoreDial score={score.score} trend={score.trend} />
          </div>
          {value && <ValuePanel v={value} />}
        </div>
      )}
      {slos && slos.length === 0 && (
        <Card>
          <EmptyState
            icon={Icons.Gauge}
            title="No reliability data yet"
            description="Scores appear once your services have reported their health and speed for a little while."
            actionLabel="Check Services"
            actionTo="/overview"
          />
        </Card>
      )}
      <div className="slo-grid">
        {[...byService.entries()].map(([svc, rows]) => (
          <SloCard key={svc} svc={svc} rows={rows} threshold={threshold} />
        ))}
      </div>
    </div>
  )
}
