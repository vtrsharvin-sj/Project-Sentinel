import { useState } from 'react'
import { METRIC_DEFS, WINDOWS, type WindowId } from '../dashboardData'
import { useStore } from '../store'
import MetricChart, { type ChartMarker } from './MetricChart'

interface Props {
  service: string
  onClose: () => void
}

/** Incident creation times affecting a service, drawn as markers on its charts. */
export function incidentMarkers(
  incidents: { id: string | number; created_ts?: unknown; services?: unknown }[],
  service: string,
): ChartMarker[] {
  return incidents
    .filter((i) => Array.isArray(i.services) && i.services.includes(service) && typeof i.created_ts === 'number')
    .map((i) => ({ ts: i.created_ts as number, label: `#${i.id}` }))
}

export default function ServiceDrawer({ service, onClose }: Props) {
  const [win, setWin] = useState<WindowId>('15m')
  const incidents = useStore((s) => s.incidents)
  const markers = incidentMarkers(incidents, service)
  return (
    <aside className="drawer" role="dialog" aria-label={`${service} details`} data-testid="service-drawer">
      <div className="drawer-head">
        <h2>{service}</h2>
        <div className="segmented" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              className={w.id === win ? 'active' : ''}
              aria-pressed={w.id === win}
              onClick={() => setWin(w.id)}
            >
              {w.label}
            </button>
          ))}
        </div>
        <button type="button" className="btn ghost" onClick={onClose} aria-label="Close details">
          ✕
        </button>
      </div>
      <div className="drawer-body">
        {METRIC_DEFS.map((m) => (
          <MetricChart key={m.key} service={service} metric={m} window={win} markers={markers} />
        ))}
      </div>
    </aside>
  )
}
