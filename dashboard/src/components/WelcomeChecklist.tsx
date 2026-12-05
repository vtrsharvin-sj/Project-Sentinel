import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { CHECKLIST, useOnboarding } from '../onboarding'
import type { ChecklistId } from '../onboarding'
import { Button, Card, Icons } from './ui'

/** First-run checklist. Items complete automatically when the app can tell, or when the user opens them. */
export default function WelcomeChecklist({ auto }: { auto: Partial<Record<ChecklistId, boolean>> }) {
  const done = useOnboarding((s) => s.done)
  const dismissed = useOnboarding((s) => s.dismissed)
  const markDone = useOnboarding((s) => s.markDone)
  const dismiss = useOnboarding((s) => s.dismiss)

  // Signing in is implied: you cannot see this page otherwise.
  useEffect(() => {
    markDone('signin')
  }, [markDone])
  const autoKey = CHECKLIST.filter((c) => auto[c.id]).map((c) => c.id).join(',')
  useEffect(() => {
    for (const id of autoKey ? (autoKey.split(',') as ChecklistId[]) : []) markDone(id)
  }, [autoKey, markDone])

  const count = CHECKLIST.filter((c) => done[c.id]).length
  if (dismissed) return null
  const complete = count === CHECKLIST.length
  return (
    <Card
      title={complete ? 'You are all set' : 'Getting started'}
      data-testid="welcome-checklist"
      actions={
        <Button variant="ghost" size="sm" onClick={dismiss} aria-label="Dismiss getting started checklist">
          {complete ? 'Done' : 'Dismiss'}
        </Button>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        {count} of {CHECKLIST.length} done. {complete ? 'Nice work.' : 'A few quick steps to get to know Sentinel.'}
      </p>
      <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={CHECKLIST.length} aria-valuenow={count} aria-label="Getting started progress">
        <span style={{ width: `${(count / CHECKLIST.length) * 100}%` }} />
      </div>
      <ul className="checklist">
        {CHECKLIST.map((c) => {
          const isDone = !!done[c.id]
          return (
            <li key={c.id} className={isDone ? 'done' : ''}>
              {isDone ? <Icons.CheckCircle2 size={18} aria-hidden /> : <span className="check-empty" aria-hidden="true" />}
              <Link to={c.to} onClick={() => markDone(c.id)}>
                {c.label}
              </Link>
              <span className="sr-only">{isDone ? ' (done)' : ' (to do)'}</span>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}
