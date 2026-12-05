import type { ButtonHTMLAttributes, ReactNode } from 'react'

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'sm' | 'md' | 'lg'
  /** Shows a spinner, sets aria-busy and blocks clicks. */
  loading?: boolean
  icon?: ReactNode
}

export function buttonClass(variant: ButtonVariant = 'primary', size: ButtonProps['size'] = 'md', extra?: string): string {
  return ['btn', variant === 'primary' ? '' : variant, size === 'md' ? '' : size, extra ?? ''].filter(Boolean).join(' ')
}

export default function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  icon,
  disabled,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClass(variant, size, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="spinner" aria-hidden="true" /> : icon}
      {children}
    </button>
  )
}
