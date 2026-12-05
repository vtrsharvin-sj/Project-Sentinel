import { cloneElement, isValidElement, useId, useState } from 'react'
import type { KeyboardEvent, ReactElement, ReactNode } from 'react'

/**
 * Hover and keyboard-focus tooltip. The wrapped child gets aria-describedby, and Escape dismisses it.
 * Use `term` for dotted-underline jargon words: <Tooltip text="..." term>MTTR</Tooltip>.
 */
export default function Tooltip({
  text,
  children,
  term,
  below,
}: {
  text: ReactNode
  children: ReactNode
  term?: boolean
  below?: boolean
}) {
  const id = useId()
  const [dismissed, setDismissed] = useState(false)
  const child = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, { 'aria-describedby': id })
    : term
      ? <span className="help-term" tabIndex={0} aria-describedby={id}>{children}</span>
      : children
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') setDismissed(true)
  }
  return (
    <span
      className={`ui-tooltip-wrap${dismissed ? ' hidden' : ''}`}
      onKeyDown={onKeyDown}
      onMouseEnter={() => setDismissed(false)}
      onFocus={() => setDismissed(false)}
    >
      {child}
      <span role="tooltip" id={id} className={`ui-tooltip${below ? ' below' : ''}`}>
        {text}
      </span>
    </span>
  )
}
