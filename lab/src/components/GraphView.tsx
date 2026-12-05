import { EDGES } from '../engine/graph'
import type { Health, ServiceName } from '../engine/types'

const POS: Record<ServiceName, { x: number; y: number }> = {
  gateway: { x: 260, y: 36 },
  'orders-api': { x: 260, y: 128 },
  postgres: { x: 130, y: 226 },
  redis: { x: 390, y: 226 },
}
const W = 150
const H = 52

const LABEL: Record<Health, string> = { healthy: 'healthy', degraded: 'degraded', down: 'down', isolated: 'isolated (cut off)' }

interface Props {
  health: Record<ServiceName, Health>
  /** Service where the fault was injected (shown once it has started). */
  faultService: ServiceName | null
  alertCounts: Record<ServiceName, number>
}

/** Dependency graph with health colours. An arrow A -> B means "A needs B". */
export function GraphView({ health, faultService, alertCounts }: Props) {
  return (
    <figure style={{ margin: 0 }}>
      <svg className="graph-svg" viewBox="0 0 520 282" role="img" aria-label="Dependency graph: gateway needs orders-api, which needs postgres and redis.">
        <defs>
          <marker id="g-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="var(--color-text-muted)" />
          </marker>
        </defs>
        {EDGES.map(([a, b]) => {
          const from = POS[a]
          const to = POS[b]
          const bad = health[b] !== 'healthy' && health[a] !== 'healthy'
          return <path key={`${a}-${b}`} className={`graph-edge${bad ? ' bad' : ''}`} d={`M${from.x} ${from.y + H / 2} C ${from.x} ${from.y + H / 2 + 30}, ${to.x} ${to.y - 34}, ${to.x} ${to.y - H / 2 - 2}`} markerEnd="url(#g-arrow)" />
        })}
        {(Object.keys(POS) as ServiceName[]).map((s) => {
          const p = POS[s]
          const h = health[s]
          return (
            <g key={s} className={`graph-node ${h}${h === 'down' || h === 'degraded' ? ' pulse' : ''}`} transform={`translate(${p.x - W / 2} ${p.y - H / 2})`}>
              <rect width={W} height={H} rx={12} />
              <text x={W / 2} y={22} textAnchor="middle">
                {s}
              </text>
              <text className="sub" x={W / 2} y={39} textAnchor="middle">
                {LABEL[h]}
                {alertCounts[s] ? ` · ${alertCounts[s]} alert${alertCounts[s] > 1 ? 's' : ''}` : ''}
              </text>
              {faultService === s && (
                <g transform={`translate(${W - 8} -6)`}>
                  <circle r={11} fill="var(--color-critical)" />
                  <text x={0} y={4} textAnchor="middle" style={{ fill: '#fff', fontSize: 13 }}>
                    !
                  </text>
                </g>
              )}
            </g>
          )
        })}
      </svg>
      <figcaption className="legend">
        <span>
          <i style={{ background: 'var(--color-healthy)' }} />
          healthy
        </span>
        <span>
          <i style={{ background: 'var(--color-warning)' }} />
          degraded
        </span>
        <span>
          <i style={{ background: 'var(--color-critical)' }} />
          down
        </span>
        <span>! = where the fault was injected</span>
      </figcaption>
      <ul className="sr-only">
        {(Object.keys(POS) as ServiceName[]).map((s) => (
          <li key={s}>
            {s}: {LABEL[health[s]]}
          </li>
        ))}
      </ul>
    </figure>
  )
}
