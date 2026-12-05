import { useEffect, useState } from 'react'
import { api } from '../api'
import ServiceCard from '../components/ServiceCard'
import ServiceDrawer from '../components/ServiceDrawer'
import { fmtDuration, fetchResilience, fetchSummary, usePolling } from '../dashboardData'
import { useStore } from '../store'

const POLL_MS = 3000
const CLOSED = new Set(['resolved'])

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="stat card">
      <div className="stat-label muted">{label}</div>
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
      <h1 className="page-title">Overview</h1>

      <div className="summary-strip">
        <Stat label="Open incidents" value={String(open)} tone={open > 0 ? 'error-text' : ''} />
        <Stat label="Resilience score" value={resilience?.score != null ? String(resilience.score) : '—'} />
        <Stat label="MTTR" value={fmtDuration(summary?.mean_time_to_recovery)} />
        <Stat label="MTTD" value={fmtDuration(summary?.mean_time_to_detect)} />
      </div>

      {error && services.length === 0 && <div className="card error-text">Cannot reach the backend: {error}</div>}

      <h2 className="section-title">Services</h2>
      {!loaded ? (
        <div className="empty-state muted">Loading services…</div>
      ) : services.length === 0 ? (
        <div className="card empty-state muted">No managed services reported yet.</div>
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
        <div className="card empty-state muted">No incidents. All quiet.</div>
      ) : (
        <ul className="incident-list card" data-testid="recent-incidents">
          {recent.map((i) => (
            <li key={String(i.id)}>
              <span className="incident-id">#{String(i.id)}</span>
              <span className={`chip state-${i.state}`}>{i.state.replace(/_/g, ' ')}</span>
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
