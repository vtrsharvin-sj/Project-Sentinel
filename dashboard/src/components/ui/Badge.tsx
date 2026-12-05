import type { ReactNode } from 'react'

export type Tone = 'neutral' | 'healthy' | 'warning' | 'critical' | 'info'

export function Badge({
  tone = 'neutral',
  dot,
  size,
  children,
  title,
}: {
  tone?: Tone
  dot?: boolean
  size?: 'md' | 'lg'
  children: ReactNode
  title?: string
}) {
  return (
    <span className={`ui-badge tone-${tone}${size === 'lg' ? ' lg' : ''}`} title={title}>
      {dot && <span className="dot" aria-hidden="true" />}
      {children}
    </span>
  )
}

/** Map any backend status word to a semantic tone and a plain-language label. */
export function statusTone(status: string | undefined | null): Tone {
  switch ((status ?? '').toLowerCase()) {
    case 'healthy':
    case 'ok':
    case 'resolved':
    case 'succeeded':
    case 'approved':
      return 'healthy'
    case 'degraded':
    case 'warning':
    case 'pending':
    case 'awaiting_approval':
    case 'investigating':
      return 'warning'
    case 'down':
    case 'critical':
    case 'failed':
    case 'escalated':
    case 'rejected':
      return 'critical'
    case 'open':
    case 'remediating':
    case 'verifying':
    case 'info':
      return 'info'
    default:
      return 'neutral'
  }
}

/** Status pill with a coloured dot. The dot plus the text keeps it readable without colour alone. */
export function StatusPill({
  status,
  label,
  tone,
  title,
  size,
}: {
  status?: string | null
  label?: string
  tone?: Tone
  title?: string
  size?: 'md' | 'lg'
}) {
  return (
    <Badge tone={tone ?? statusTone(status)} dot title={title} size={size}>
      {label ?? (status ?? 'unknown').replace(/_/g, ' ')}
    </Badge>
  )
}

export default Badge
