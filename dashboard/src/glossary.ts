/** Single source of truth for jargon definitions shown by <Term id="..."> tooltips. */
export interface GlossaryEntry {
  /** Display name, e.g. "Root cause". */
  term: string
  /** One plain-English sentence, shown in the tooltip. */
  definition: string
}

export const GLOSSARY = {
  'root-cause': {
    term: 'Root cause',
    definition: 'The thing that actually started the problem. Other services may look broken only because they depend on it.',
  },
  slo: {
    term: 'SLO',
    definition: 'Service level objective: a reliability target, such as "99.9% of requests succeed".',
  },
  'error-budget': {
    term: 'Error budget',
    definition: 'How much failure your reliability target still allows. When it runs out, you are breaking your promise.',
  },
  mttr: {
    term: 'MTTR',
    definition: 'Mean time to recover: the average time from a problem starting until it is fixed.',
  },
  'blast-radius': {
    term: 'Blast radius',
    definition: 'How many other services or users a change or failure could affect.',
  },
  'dry-run': {
    term: 'Dry-run',
    definition: 'Practice mode. Sentinel records what it would do but changes nothing.',
  },
  rollback: {
    term: 'Rollback',
    definition: 'Return a service to its previous working version after a bad release.',
  },
  isolate: {
    term: 'Isolate',
    definition: 'Cut a misbehaving service off from the others so the problem cannot spread.',
  },
  'z-score': {
    term: 'Z-score',
    definition: 'How unusual a reading is compared with normal. A score above about 3 means "very unusual".',
  },
} as const satisfies Record<string, GlossaryEntry>

export type GlossaryId = keyof typeof GLOSSARY

export function isGlossaryId(id: string): id is GlossaryId {
  return Object.prototype.hasOwnProperty.call(GLOSSARY, id)
}
