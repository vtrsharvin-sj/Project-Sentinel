import { useEffect, useState } from 'react'
import { api } from '../api'
import ServiceCard from '../components/ServiceCard'
import ServiceDrawer from '../components/ServiceDrawer'
import { Card, EmptyState, Icons, PageHeader, SkeletonGrid, StatusPill, Tooltip } from '../components/ui'
import { fmtDuration, fetchResilience, fetchSummary, usePolling } from '../dashboardData'
import { useStore } from '../store'

const POLL_MS = 3000
const CLOSED = new Set(['resolved'])

function Stat({ label, hint, value, tone }: { label: string; hint: string; value: string; tone?: string }) {
  return (
    <div className="stat card">
      <div className="stat-label muted">
        <Tooltip term text={hint}>{label}</Tooltip>
      </div>
      <div className={`stat-value ${tone ?? ''}`}>{value}</div>
    </div>
  )
}

export default function Overview() {
  const services = useStore((s) => s.services)
  const incidents = useStore((s) => s.incidents)
  const setServices = useStore((s) => s.setServices)
  const [selected, setSelected] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(services.length > 0)
  const [error, setError] = useState<string | null>(null)

  // REST polling keeps cards live even while the WebSocket is connected.
  useEffect(() => {
    let alive = true
    const tick = async () => {
      try {
        const list = await api.services()
        if (!alive) return
        setServices(list)
        setError(null)
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : 'Failed to load services')
      } finally {
        if (alive) setLoaded(true)
      }
    }
    void tick()
    const t = setInterval(tick, POLL_MS)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [setServices])

  const summary = usePolling(fetchSummary, 10000).data
  const resilience = usePolling(fetchResilience, 10000).data

  const open = incidents.filter((i) => !CLOSED.has(i.state)).length
  const recent = incidents
    .slice()
    .sort((a, b) => Number(b.created_ts ?? 0) - Number(a.created_ts ?? 0))
    .slice(0, 8)

  return (
    <div className="overview">
      <PageHeader
        icon={Icons.Server}
        title="Services"
        description="Every service Sentinel watches, and whether it is healthy, slow or down. Click a card for live charts."
      />

      <div className="summary-strip">
        <Stat
          label="Open problems"
          hint="Open incidents: problems Sentinel found that are not fixed yet."
          value={String(open)}
          tone={open > 0 ? 'error-text' : ''}
        />
        <Stat
          label="Recovery strength"
          hint="Resilience score (0 to 100): how well your services recover from failures."
          value={resilience?.score != null ? String(resilience.score) : '—'}
        />
        <Stat
          label="Average time to fix"
          hint="MTTR (mean time to recover): average time from a problem starting to it being fixed."
          value={fmtDuration(summary?.mean_time_to_recovery)}
        />
        <Stat
          label="Average time to notice"
          hint="MTTD (mean time to detect): average time Sentinel takes to spot a problem."
          value={fmtDuration(summary?.mean_time_to_detect)}
        />
      </div>

      {error && services.length === 0 && (
        <Card className="error-text" role="alert">
          Can't reach the Sentinel backend right now ({error}). We'll keep trying.
        </Card>
      )}

      <h2 className="section-title">Your services</h2>
      {!loaded ? (
        <SkeletonGrid count={3} label="Loading services…" />
      ) : services.length === 0 ? (
        <Card>
          <EmptyState
            icon={Icons.Server}
            title="No services reported yet"
            description="Sentinel hasn't heard from any service. Start the demo environment and they will appear here within a few seconds."
            actionLabel="Try the demo"
            actionTo="/demo"
          />
        </Card>
      ) : (
        <div className="service-grid">
          {services.map((s) => (
            <ServiceCard
              key={s.name}
              service={s}
              selected={selected === s.name}
              onSelect={(n) => setSelected(selected === n ? null : n)}
            />
          ))}
        </div>
      )}

      <h2 className="section-title">Recent incidents</h2>
      {recent.length === 0 ? (
        <Card>
          <EmptyState
            icon={Icons.ShieldCheck}
            title="No incidents. All quiet."
            description="When something goes wrong, Sentinel will list it here with what it did about it."
            actionLabel="Break something on purpose"
            actionTo="/demo"
            compact
          />
        </Card>
      ) : (
        <ul className="incident-list card" data-testid="recent-incidents">
          {recent.map((i) => (
            <li key={String(i.id)}>
              <span className="incident-id">#{String(i.id)}</span>
              <StatusPill status={i.state} />
              <span className="incident-services">
                {Array.isArray(i.services) ? (i.services as string[]).join(', ') : ''}
              </span>
              <span className="muted incident-time">
                {typeof i.created_ts === 'number' ? new Date(i.created_ts * 1000).toLocaleTimeString() : ''}
              </span>
            </li>
          ))}
        </ul>
      )}

      {selected && <ServiceDrawer service={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}
