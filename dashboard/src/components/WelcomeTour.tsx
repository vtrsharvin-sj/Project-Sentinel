import { useEffect, useState } from 'react'
import { Button, Icons } from './ui'
import { useOnboarding } from '../onboarding'

export interface TourStep {
  /** Matches an element with data-tour="<target>" on the page. */
  target: string
  title: string
  body: string
}

export const TOUR_STEPS: TourStep[] = [
  { target: 'status', title: 'The big picture', body: 'This banner tells you in one sentence whether everything is fine. Green is good, amber means Sentinel is on it, red means it needs you.' },
  { target: 'next', title: 'What to do next', body: 'The most useful things to do right now, in order. Click a card to go straight there.' },
  { target: 'how', title: 'How Sentinel works', body: 'It watches your services, works out what is wrong, acts safely, checks that the fix worked, and remembers for next time.' },
  { target: 'services', title: 'Your services', body: 'Each tile is one service with its status in plain words. Click one for details.' },
  { target: 'help', title: 'Need this again?', body: 'The Help button restarts this tour any time. The Guide page also explains the words you may see.' },
]

/** Skippable guided tour. Highlights the target and shows a card pinned to the bottom of the screen (works on mobile). */
export default function WelcomeTour() {
  const open = useOnboarding((s) => s.tourOpen)
  const end = useOnboarding((s) => s.endTour)
  const [i, setI] = useState(0)

  useEffect(() => {
    if (open) setI(0)
  }, [open])

  const step = TOUR_STEPS[i]
  useEffect(() => {
    if (!open || !step) return
    const el = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`)
    el?.classList.add('tour-highlight')
    el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    return () => el?.classList.remove('tour-highlight')
  }, [open, step])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && end()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, end])

  if (!open || !step) return null
  const last = i === TOUR_STEPS.length - 1
  return (
    <div className="tour-card" role="dialog" aria-label="Guided tour" data-testid="tour">
      <div className="tour-head">
        <span className="muted tour-count">Step {i + 1} of {TOUR_STEPS.length}</span>
        <button type="button" className="icon-btn" aria-label="Close tour" onClick={end}>
          <Icons.X size={16} aria-hidden />
        </button>
      </div>
      <h3>{step.title}</h3>
      <p className="muted">{step.body}</p>
      <div className="tour-actions">
        <Button variant="ghost" size="sm" onClick={end}>Skip tour</Button>
        <span className="spacer" />
        {i > 0 && <Button variant="secondary" size="sm" onClick={() => setI(i - 1)}>Back</Button>}
        <Button size="sm" onClick={() => (last ? end() : setI(i + 1))}>{last ? 'Done' : 'Next'}</Button>
      </div>
    </div>
  )
}
