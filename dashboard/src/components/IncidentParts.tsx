import { useEffect, useState } from 'react'

export const STATE_LABEL: Record<string, string> = {
  open: 'Open',
  investigating: 'Investigating',
  awaiting_approval: 'Awaiting approval',
  remediating: 'Remediating',
  verifying: 'Verifying',
  resolved: 'Resolved',
  escalated: 'Escalated',
}

export function StateChip({ state }: { state: string }) {
  return (
    <span className={`chip state-${state}`} data-testid="state-chip">
      <span className="dot" />
      {STATE_LABEL[state] ?? state}
    </span>
  )
}

export function TypeBadge({ type }: { type?: string }) {
  const predicted = type === 'predicted'
  return <span className={`chip type-${predicted ? 'predicted' : 'active'}`}>{predicted ? 'Predicted' : 'Active'}</span>
}

export function SeverityBar({ severity }: { severity?: number }) {
  const v = Math.max(0, Math.min(100, Number(severity ?? 0)))
  const tone = v >= 70 ? 'danger' : v >= 40 ? 'warn' : 'ok'
  return (
    <span className="sev">
      <span className="meter" role="meter" aria-label="Severity" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v}>
        <span className={`meter-fill tone-${tone}`} style={{ width: `${v}%` }} />
      </span>
      <span className="sev-num">{v}</span>
    </span>
  )
}

export function ConfidenceMeter({ value }: { value: number }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100)
  const tone = pct >= 75 ? 'ok' : pct >= 40 ? 'warn' : 'danger'
  return (
    <span className="meter-wrap">
      <span className="meter" role="meter" aria-label="Confidence" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span className={`meter-fill tone-${tone}`} style={{ width: `${pct}%` }} />
      </span>
      <strong>{pct}%</strong>
    </span>
  )
}

/** 'AI (model)' when the root cause came from the LLM, otherwise 'Rule-based'. */
export function SourceChip({ source, model }: { source?: string | null; model?: string | null }) {
  const ai = source === 'llm'
  return (
    <span className={`chip ${ai ? 'src-ai' : 'src-rules'}`}>{ai ? `AI (${model || 'model'})` : 'Rule-based'}</span>
  )
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export function timeSince(ts: number | undefined | null, nowMs = Date.now()): string {
  if (ts === undefined || ts === null) return '-'
  return `${formatDuration(nowMs / 1000 - ts)} ago`
}

export function formatTime(ts: number | undefined | null): string {
  if (ts === undefined || ts === null) return '-'
  return new Date(ts * 1000).toLocaleTimeString()
}

/** Re-render every `ms` so relative times stay fresh. */
export function useNow(ms = 5000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}
