import type { ComponentType, ReactNode } from 'react'

export default function PageHeader({
  title,
  description,
  actions,
  icon: Icon,
}: {
  title: ReactNode
  /** One sentence in plain language: what is this page for? */
  description?: ReactNode
  actions?: ReactNode
  icon?: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
}) {
  return (
    <header className="page-header">
      <div className="page-header-text">
        <h1 className="page-title">
          {Icon && <Icon size={22} aria-hidden />}
          {title}
        </h1>
        {description && <p className="page-subtitle">{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  )
}
