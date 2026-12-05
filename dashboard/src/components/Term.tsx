import type { ReactNode } from 'react'
import { GLOSSARY, isGlossaryId } from '../glossary'
import type { GlossaryId } from '../glossary'
import { Tooltip } from './ui'

/** Jargon word with a hover/focus definition from src/glossary.ts. Usage: <Term id="root-cause" />. */
export default function Term({ id, children }: { id: GlossaryId; children?: ReactNode }) {
  if (!isGlossaryId(id)) return <>{children}</>
  const entry = GLOSSARY[id]
  return (
    <Tooltip term text={entry.definition}>
      {children ?? entry.term}
    </Tooltip>
  )
}
