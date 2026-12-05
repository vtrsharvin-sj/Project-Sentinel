import { Bot, Loader2, Sparkles, Wand2 } from 'lucide-react'
import { useId, useState } from 'react'
import { createScenario, DESCRIPTION_MAX, DESCRIPTION_MIN, type AuthorOutcome } from '../ai/client'
import { FAULT_LIBRARY } from '../engine/faults'
import { SCENARIOS } from '../engine/scenarios'
import type { Scenario } from '../engine/types'
import { useAiStatus } from '../state/aiStatus'
import { Term } from './Term'

const EXAMPLES = [
  'My checkout service leaks memory after the 3 pm deploy',
  'The database disk is full and orders cannot be saved',
  'Redis cache keeps evicting keys and the site feels slow',
  'DNS lookups time out when the API calls other services',
]

interface Props {
  scenario: Scenario
  custom: Scenario | null
  onSelect: (s: Scenario) => void
  onCustom: (s: Scenario) => void
}

export function ScenarioPanel({ scenario, custom, onSelect, onCustom }: Props) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<AuthorOutcome | null>(null)
  const { mode, markOffline, markOnline } = useAiStatus()
  const textId = useId()
  const hintId = useId()
  const tooShort = text.trim().length < DESCRIPTION_MIN

  const create = async () => {
    if (tooShort || busy) return
    setBusy(true)
    try {
      const o = await createScenario(text)
      setOutcome(o)
      if (o.source === 'ai') markOnline()
      else if (!o.rateLimited) markOffline(o.notice ?? 'The AI service is not reachable.')
      onCustom(o.scenario)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="card" aria-labelledby="sc-h">
      <div className="card-head">
        <h2 id="sc-h">1. Pick a problem to break things with</h2>
        <span className="badge info">{SCENARIOS.length} ready-made scenarios</span>
      </div>
      <div className="scenario-grid" role="radiogroup" aria-label="Scenario">
        {SCENARIOS.map((s) => {
          const def = FAULT_LIBRARY[s.fault.type]
          return (
            <button key={s.id} type="button" role="radio" aria-checked={scenario.id === s.id} className="scenario-card" onClick={() => onSelect(s)}>
              <span className="sc-name">
                {s.name}
                {s.expectation === 'escalates' ? <span className="badge warn">needs a human</span> : def.mirrorsReal ? <span className="badge ok">real</span> : <span className="badge">novel</span>}
              </span>
              <span className="sc-sum">{def.summary}</span>
            </button>
          )
        })}
        {custom && (
          <button type="button" role="radio" aria-checked={scenario.id === custom.id} className="scenario-card" onClick={() => onSelect(custom)}>
            <span className="sc-name">
              {custom.name}
              <span className={`badge ${custom.source === 'custom-ai' ? 'ai' : 'info'}`}>{custom.source === 'custom-ai' ? 'AI' : 'yours'}</span>
            </span>
            <span className="sc-sum">Created from your description.</span>
          </button>
        )}
      </div>
      <p className="small muted" style={{ marginTop: 8 }}>
        <span className="badge ok">real</span> mirrors a fault of the real Sentinel demo. <span className="badge">novel</span> is an extra the Lab adds. All data here is <Term id="simulated">Lab data (generated in your browser)</Term>.
      </p>

      <div className="stack" style={{ marginTop: 'var(--space-4)', borderTop: '1px solid var(--color-border)', paddingTop: 'var(--space-4)' }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <Wand2 size={16} aria-hidden /> Or describe your own problem
          </h3>
          {mode === 'offline' ? (
            <span className="badge warn">
              <Bot size={12} aria-hidden /> <Term id="ai-offline">Offline mode</Term>: built-in author
            </span>
          ) : (
            <span className="badge ai">
              <Sparkles size={12} aria-hidden /> AI author
            </span>
          )}
        </div>
        <div className="field">
          <label htmlFor={textId}>What goes wrong? (one or two sentences)</label>
          <textarea
            id={textId}
            className="input"
            value={text}
            maxLength={DESCRIPTION_MAX}
            onChange={(e) => setText(e.target.value)}
            placeholder="For example: my checkout service leaks memory after the 3 pm deploy"
            aria-describedby={hintId}
          />
          <div id={hintId} className="small muted">
            {text.length}/{DESCRIPTION_MAX}. Do not paste secrets: text is sent to the AI service to write the scenario. Only the problem description leaves your browser.
          </div>
        </div>
        <div className="row" aria-label="Examples">
          {EXAMPLES.map((ex) => (
            <button key={ex} type="button" className="chip" onClick={() => setText(ex)}>
              {ex.length > 38 ? `${ex.slice(0, 36)}…` : ex}
            </button>
          ))}
        </div>
        <div className="row">
          <button type="button" className="btn primary" onClick={create} disabled={tooShort || busy}>
            {busy ? <Loader2 size={16} className="pulse" aria-hidden /> : <Sparkles size={16} aria-hidden />} {busy ? 'Creating…' : mode === 'offline' ? 'Create with built-in author' : 'Create with AI'}
          </button>
          {tooShort && <span className="small muted">Type at least a few words first.</span>}
        </div>
        {outcome && (
          <div className={`callout ${outcome.rateLimited || outcome.source === 'offline' ? 'warn' : 'ok'}`} role="status">
            <Bot size={18} aria-hidden />
            <div>
              <strong>{outcome.scenario.name}</strong>
              <div className="small">
                {outcome.source === 'ai' ? 'Written by the AI and checked by the Lab.' : 'Written by the built-in keyword author.'} Fault: <code>{outcome.spec.fault_type}</code> on <code>{outcome.spec.service}</code>, severity {outcome.spec.severity}/5, {outcome.spec.ramp} onset. Expected fixes: {outcome.spec.plausible_fixes.join(', ')}.
              </div>
              {outcome.guessed && <div className="small">No keyword matched, so a generic slowdown was used. Mention the service and what breaks for a better match.</div>}
              {outcome.notice && <div className="small">{outcome.notice}</div>}
              <div className="small">It is selected above. Press Start below to run it.</div>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
