import { fmtSeconds } from '../demo'

export interface ComparisonBarsProps {
  ttr?: number | null
  baseline?: number | null
  savedSeconds?: number | null
  percentFaster?: number | null
}

/** Sentinel time to recovery versus the manual-response baseline. */
export default function ComparisonBars({ ttr, baseline, savedSeconds, percentFaster }: ComparisonBarsProps) {
  const hasTtr = ttr !== null && ttr !== undefined
  const hasBase = baseline !== null && baseline !== undefined && baseline > 0
  const max = Math.max(hasTtr ? ttr! : 0, hasBase ? baseline! : 0, 0.001)
  const pct = (v: number | null | undefined) => (v === null || v === undefined ? 0 : Math.max(2, (v / max) * 100))
  const saved = savedSeconds ?? (hasTtr && hasBase ? baseline! - ttr! : null)
  const percent = percentFaster ?? (hasTtr && hasBase ? Math.round((1000 * (baseline! - ttr!)) / baseline!) / 10 : null)

  return (
    <div className="cmp">
      <div className="cmp-row">
        <span className="cmp-name">Sentinel</span>
        <div className="cmp-track">
          <div className="cmp-bar cmp-sentinel" style={{ width: `${pct(ttr)}%` }} data-testid="bar-sentinel" />
        </div>
        <span className="cmp-val">{fmtSeconds(ttr)}</span>
      </div>
      <div className="cmp-row">
        <span className="cmp-name">Manual</span>
        <div className="cmp-track">
          <div className="cmp-bar cmp-manual" style={{ width: `${pct(baseline)}%` }} data-testid="bar-manual" />
        </div>
        <span className="cmp-val">{fmtSeconds(baseline, 0)}</span>
      </div>
      <div className="cmp-verdict" data-testid="verdict">
        {saved !== null && percent !== null && saved > 0
          ? `${saved.toFixed(1)} seconds / ${percent.toFixed(1)}% faster`
          : hasTtr
            ? 'No improvement over the manual baseline'
            : 'No recovery to compare'}
      </div>
    </div>
  )
}
