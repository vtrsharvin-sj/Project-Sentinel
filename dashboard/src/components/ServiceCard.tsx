import type { Service } from '../types'
import { fmtError, fmtNum, normalizeHealth } from '../dashboardData'

function metricsOf(s: Service): Record<string, number> {
  const m = (s as { metrics?: unknown }).metrics
  return m && typeof m === 'object' ? (m as Record<string, number>) : {}
}

interface Props {
  service: Service
  selected?: boolean
  onSelect?: (name: string) => void
}

export default function ServiceCard({ service, selected, onSelect }: Props) {
  const status = normalizeHealth(service.status)
  const m = metricsOf(service)
  const open = Number((service as { open_incidents?: unknown }).open_incidents ?? 0)
  const stats: [string, string][] = [
    ['CPU', fmtNum(m.cpu_percent, 1, '%')],
    ['Memory', fmtNum(m.memory_percent, 1, '%')],
    ['Req rate', fmtNum(m.request_rate, 1, '/s')],
    ['p95', fmtNum(m.p95_latency_ms, 0, ' ms')],
    ['Errors', fmtError(m.error_rate)],
    ['Restarts', fmtNum(m.restart_count, 0)],
  ]
  return (
    <button
      type="button"
      className={`service-card status-${status}${selected ? ' selected' : ''}`}
      onClick={() => onSelect?.(service.name)}
      data-testid={`service-card-${service.name}`}
    >
      <div className="service-card-head">
        <span className={`status-dot status-${status}`} />
        <span className="service-name">{service.name}</span>
        <span className={`chip status-chip status-${status}`}>{status}</span>
      </div>
      <dl className="service-stats">
        {stats.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {open > 0 && <div className="service-open error-text">{open} open incident{open > 1 ? 's' : ''}</div>}
    </button>
  )
}
