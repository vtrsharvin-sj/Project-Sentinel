import type { Service } from '../types'
import { fmtError, fmtNum, normalizeHealth } from '../dashboardData'
import { budgetNote } from '../homeModel'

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
  const budget = budgetNote(service)
  const stats: [string, string, string][] = [
    ['CPU', fmtNum(m.cpu_percent, 1, '%'), 'How busy the processor is'],
    ['Memory', fmtNum(m.memory_percent, 1, '%'), 'How much memory is in use'],
    ['Requests', fmtNum(m.request_rate, 1, '/s'), 'Requests handled per second'],
    ['Slowness', fmtNum(m.p95_latency_ms, 0, ' ms'), 'p95 latency: 95 out of 100 requests are faster than this'],
    ['Errors', fmtError(m.error_rate), 'Share of requests that failed'],
    ['Restarts', fmtNum(m.restart_count, 0), 'How many times the service has restarted'],
  ]
  return (
    <button
      type="button"
      className={`service-card status-${status}${selected ? ' selected' : ''}`}
      onClick={() => onSelect?.(service.name)}
      data-testid={`service-card-${service.name}`}
    >
      <div className="service-card-head">
        <span className={`status-dot status-${status}`} aria-hidden="true" />
        <span className="service-name">{service.name}</span>
        <span className={`chip status-chip status-${status}`}>{status}</span>
      </div>
      <dl className="service-stats">
        {stats.map(([k, v, hint]) => (
          <div key={k}>
            <dt title={hint}>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {budget && (
        <div className="muted" data-testid={`budget-${service.name}`} title="Reliability over the last hour. It does not change the status above.">
          {budget}
        </div>
      )}
      {open > 0 && <div className="service-open error-text">{open} open incident{open > 1 ? 's' : ''}</div>}
    </button>
  )
}
