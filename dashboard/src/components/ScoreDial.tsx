export interface TrendPoint {
  ts?: number
  score: number
}

export function scoreTone(score: number): 'ok' | 'warn' | 'danger' {
  if (score >= 80) return 'ok'
  if (score >= 50) return 'warn'
  return 'danger'
}

function Sparkline({ points }: { points: TrendPoint[] }) {
  if (points.length < 2) return <div className="muted sparkline-empty">Trend builds as scores are recorded</div>
  const w = 200
  const h = 40
  const xs = (i: number) => (i / (points.length - 1)) * w
  const ys = (s: number) => h - (Math.min(100, Math.max(0, s)) / 100) * h
  const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xs(i).toFixed(1)} ${ys(p.score).toFixed(1)}`).join(' ')
  return (
    <svg className="sparkline" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Resilience trend">
      <path d={d} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" />
    </svg>
  )
}

/** Large 0..100 dial with trend sparkline. */
export default function ScoreDial({ score, trend = [] }: { score: number; trend?: TrendPoint[] }) {
  const s = Number.isFinite(score) ? Math.min(100, Math.max(0, Math.round(score))) : 0
  const tone = scoreTone(s)
  const r = 70
  const circ = 2 * Math.PI * r
  const delta = trend.length >= 2 ? trend[trend.length - 1].score - trend[0].score : 0
  return (
    <div className="score-dial" data-tone={tone}>
      <svg width="190" height="190" viewBox="0 0 190 190" role="img" aria-label={`Resilience score ${s} of 100`}>
        <circle cx="95" cy="95" r={r} className="gauge-track" fill="none" strokeWidth="14" />
        <circle
          cx="95"
          cy="95"
          r={r}
          data-testid="dial-fill"
          fill="none"
          stroke={`var(--${tone})`}
          strokeWidth="14"
          strokeLinecap="round"
          strokeDasharray={`${(s / 100) * circ} ${circ}`}
          transform="rotate(-90 95 95)"
        />
        <text x="95" y="102" textAnchor="middle" className="dial-score">
          {s}
        </text>
        <text x="95" y="124" textAnchor="middle" className="dial-sub">
          / 100
        </text>
      </svg>
      <Sparkline points={trend} />
      {trend.length >= 2 && (
        <span className="muted">
          {delta >= 0 ? '+' : ''}
          {delta} over last {trend.length} readings
        </span>
      )}
    </div>
  )
}
