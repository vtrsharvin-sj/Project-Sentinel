import { useId, type ReactNode } from 'react'
import { GLOSSARY, type GlossaryId } from '../lib/glossary'

/** Jargon with a plain-English tooltip. Works on hover and keyboard focus, and is read by screen readers. */
export function Term({ id, children }: { id: GlossaryId; children?: ReactNode }) {
  const e = GLOSSARY[id]
  const descId = useId()
  return (
    <span className="term" tabIndex={0} data-tip={e.definition} aria-describedby={descId}>
      {children ?? e.term}
      <span id={descId} className="sr-only">
        : {e.definition}
      </span>
    </span>
  )
}
