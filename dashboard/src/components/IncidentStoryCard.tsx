import type { ReactNode } from 'react'
import '../styles/incidents.css'
import { Badge, Card, Icons, Tooltip } from './ui'
import { formatTime } from './IncidentParts'
import type { IncidentStory, Step } from '../incidentStory'

function Block({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="story-block">
      <h3 className="story-label">{label}</h3>
      <div className="story-text">{children}</div>
    </div>
  )
}

/** Four-block plain-English summary of an incident. */
export function StoryCard({ story }: { story: IncidentStory }) {
  const { why, todo } = story
  const level = why.confidence?.level
  const conf = why.confidence
  return (
    <Card className={`story-card tone-${story.tone}`} aria-label="What is going on">
      <div className="story-grid">
        <Block label="What happened">{story.what}</Block>
        <Block label="Why">
          <span>{why.text}</span>
          <span className="story-meta">
            {conf && level && (
              <Tooltip text={`Sentinel is ${conf.percent}% sure about this cause.`}>
                <span className={`story-conf conf-${level.toLowerCase()}`} tabIndex={0}>
                  {level} confidence
                </span>
              </Tooltip>
            )}
            {why.source && (
              <Badge tone={why.source === 'ai' ? 'info' : 'neutral'}>
                {why.source === 'ai' ? 'AI-analysed' : 'Rule-based'}
              </Badge>
            )}
          </span>
        </Block>
        <Block label="What Sentinel did">{story.did}</Block>
        <Block label="What you should do">
          <strong className={`story-todo todo-${todo.kind}`}>{todo.label}</strong>
          <span className="muted">{todo.detail}</span>
        </Block>
      </div>
    </Card>
  )
}

/** Detected → Diagnosed → Decided → Fixing → Verified → Learned. */
export function Stepper({ steps }: { steps: Step[] }) {
  return (
    <ol className="stepper" aria-label="Progress">
      {steps.map((s, i) => (
        <li
          key={s.label}
          className={`step step-${s.status}`}
          aria-current={s.status === 'current' || s.status === 'failed' ? 'step' : undefined}
        >
          <span className="step-dot" aria-hidden="true">
            {s.status === 'done' ? <Icons.Check size={14} /> : s.status === 'failed' ? <Icons.X size={14} /> : i + 1}
          </span>
          <span className="step-label">{s.label}</span>
          <span className="step-time muted">{s.ts ? formatTime(s.ts) : s.status === 'current' ? 'in progress' : ''}</span>
        </li>
      ))}
    </ol>
  )
}

/** Native collapsible section, closed by default. */
export function Collapsible({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <details className="card collapsible">
      <summary>
        <Icons.ChevronDown size={16} aria-hidden className="collapsible-chevron" />
        <span>{title}</span>
        {hint && <span className="muted collapsible-hint">{hint}</span>}
      </summary>
      <div className="collapsible-body">{children}</div>
    </details>
  )
}
