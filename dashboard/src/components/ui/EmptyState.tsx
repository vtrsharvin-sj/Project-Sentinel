import type { ComponentType, ReactNode } from 'react'
import { Link } from 'react-router-dom'
import Button, { buttonClass } from './Button'
import { Inbox } from './icons'

export interface EmptyStateProps {
  icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
  title: string
  /** Plain-language explanation of what this means and what to do. */
  description?: ReactNode
  /** Primary action: either a click handler or a route. */
  actionLabel?: string
  onAction?: () => void
  actionTo?: string
  compact?: boolean
}

export default function EmptyState({ icon: Icon = Inbox, title, description, actionLabel, onAction, actionTo, compact }: EmptyStateProps) {
  return (
    <div className={`empty-state${compact ? ' compact' : ''}`}>
      <span className="empty-state-icon">
        <Icon size={24} aria-hidden />
      </span>
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {actionLabel && actionTo && (
        <Link to={actionTo} className={buttonClass('primary')}>
          {actionLabel}
        </Link>
      )}
      {actionLabel && !actionTo && onAction && <Button onClick={onAction}>{actionLabel}</Button>}
    </div>
  )
}
