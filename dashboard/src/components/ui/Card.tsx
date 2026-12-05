import type { HTMLAttributes, ReactNode } from 'react'

export interface CardProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title?: ReactNode
  /** Right-aligned header content (buttons, badges). */
  actions?: ReactNode
  as?: 'section' | 'div' | 'article'
  flush?: boolean
  inner?: boolean
}

export default function Card({ title, actions, as: Tag = 'section', flush, inner, className, children, ...rest }: CardProps) {
  const cls = ['card', flush ? 'flush' : '', inner ? 'inner' : '', className ?? ''].filter(Boolean).join(' ')
  return (
    <Tag className={cls} {...rest}>
      {(title || actions) && (
        <div className="card-head">
          {title && <h2>{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </Tag>
  )
}
