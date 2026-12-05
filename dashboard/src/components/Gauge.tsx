export type GaugeTone = 'ok' | 'warn' | 'danger'

/** Tone for a "higher is better" percentage (e.g. error budget remaining). */
export function budgetTone(pct: number): GaugeTone {
  if (pct <= 10) return 'danger'
  if (pct <= 40) return 'warn'
  return 'ok'
}

const TONE_COLOR: Record<GaugeTone, string> = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
}

interface GaugeProps {
  /** Value in percent, clamped to 0..100. */
  value: number
  label: string
  tone?: GaugeTone
  size?: number
}

/** Semicircle gauge with the value in the middle. */
export default function Gauge({ value, label, tone, size = 120 }: GaugeProps) {
  const v = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
  const t = tone ?? budgetTone(v)
  const r = 44
  const arc = Math.PI * r
  const h = size * 0.62
  return (
    <figure className="gauge" data-tone={t} aria-label={`${label}: ${v.toFixed(1)}%`}>
      <svg width={size} height={h} viewBox="0 0 100 62" role="img">
        <path d="M 6 54 A 44 44 0 0 1 94 54" className="gauge-track" fill="none" strokeWidth="9" strokeLinecap="round" />
        <path
          d="M 6 54 A 44 44 0 0 1 94 54"
          className="gauge-fill"
          data-testid="gauge-fill"
          fill="none"
          stroke={TONE_COLOR[t]}
          strokeWidth="9"
          strokeLinecap="round"
          strokeDasharray={`${(v / 100) * arc} ${arc}`}
        />
        <text x="50" y="50" textAnchor="middle" className="gauge-value">
          {v.toFixed(1)}%
        </text>
      </svg>
      <figcaption className="muted gauge-label">{label}</figcaption>
    </figure>
  )
}
