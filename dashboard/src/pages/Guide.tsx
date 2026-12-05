import { Link, useNavigate } from 'react-router-dom'
import { Button, Card, PageHeader, Icons } from '../components/ui'
import Term from '../components/Term'
import { GLOSSARY } from '../glossary'
import { useOnboarding } from '../onboarding'

export const HOW_TOS: { id: string; title: string; steps: string[]; to: string; cta: string }[] = [
  {
    id: 'health',
    title: 'Check health',
    steps: ['Open Home. The big banner says in one sentence whether everything is fine.', 'Open Services to see each service with its status and a few key numbers.'],
    to: '/',
    cta: 'Go to Home',
  },
  {
    id: 'approve',
    title: 'Approve or reject an action',
    steps: [
      'Open Approvals. A number next to it in the menu shows how many are waiting.',
      'Read what Sentinel wants to do and what it could affect.',
      'Press Approve to let it go ahead, or Reject to stop it. Nothing risky happens until you decide.',
    ],
    to: '/approvals',
    cta: 'Open Approvals',
  },
  {
    id: 'demo',
    title: 'Run a demo',
    steps: [
      'Press "Try it now" on Home, or "Try a demo" at the top of any page.',
      'Confirm the short explanation. A harmless problem is added to the demo app only.',
      'Watch the steps. After about a minute you see how fast Sentinel fixed it.',
    ],
    to: '/demo',
    cta: 'Open Demo',
  },
  {
    id: 'ask',
    title: 'Ask a question',
    steps: ['Open Ask Sentinel.', 'Type a question in plain English, such as "Why did the database restart?".', 'Answers are based on what Sentinel has recorded.'],
    to: '/copilot',
    cta: 'Ask Sentinel',
  },
  {
    id: 'report',
    title: 'Read a report',
    steps: ['Open Incidents and pick one.', 'The top of the page tells the story: what happened, why, what Sentinel did and what you should do.', 'Technical details are folded away below it.'],
    to: '/incidents',
    cta: 'Open Incidents',
  },
]

const COLOURS: { tone: string; name: string; meaning: string }[] = [
  { tone: 'healthy', name: 'Green', meaning: 'Healthy. Nothing to do.' },
  { tone: 'warning', name: 'Amber', meaning: 'Slow or degraded. Keep an eye on it.' },
  { tone: 'critical', name: 'Red', meaning: 'Down or needs a decision from you.' },
  { tone: 'info', name: 'Blue', meaning: 'Information or a suggested next step.' },
]

export const FAQ: { q: string; a: string }[] = [
  {
    q: 'Is it safe?',
    a: 'Yes. Sentinel only uses a short list of fixes (such as restarting a service), checks the result, and records every step in the audit log. Demos only touch the demo app.',
  },
  {
    q: 'What does Sentinel never do without asking?',
    a: 'Risky actions, such as rolling back a release or cutting a service off, always wait for a person to approve. If nobody answers, nothing happens.',
  },
  {
    q: 'What if the AI is wrong or down?',
    a: 'Every AI suggestion is checked against safety rules before it runs. If the AI is wrong, the check blocks it or a person is asked. If the AI is down, Sentinel switches to basic fixed rules and keeps working. The chip at the top shows which mode is active.',
  },
]

export default function Guide() {
  const navigate = useNavigate()
  const startTour = useOnboarding((s) => s.startTour)
  const restore = useOnboarding((s) => s.restore)
  return (
    <div>
      <PageHeader
        icon={Icons.BookOpen}
        title="Guide"
        description="What Sentinel is, how to do the common things, and what the words mean."
        actions={
          <Button
            variant="secondary"
            size="sm"
            icon={<Icons.HelpCircle size={16} aria-hidden />}
            onClick={() => {
              restore()
              startTour()
              navigate('/')
            }}
          >
            Take the guided tour
          </Button>
        }
      />

      <section className="guide-section" aria-labelledby="g-what">
        <h2 id="g-what" className="section-title">What is Sentinel?</h2>
        <Card>
          <p style={{ margin: 0 }}>
            Sentinel watches your services around the clock and notices when something goes wrong.
            It works out the cause and fixes common problems on its own, and it asks you before anything risky.
            Every step is written down, so you can always see what happened and why.
          </p>
        </Card>
      </section>

      <section className="guide-section" aria-labelledby="g-do">
        <h2 id="g-do" className="section-title">What you can do here</h2>
        <div className="grid-2 guide-howto" data-testid="howtos">
          {HOW_TOS.map((h) => (
            <Card key={h.id} title={h.title}>
              <ol>
                {h.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <Link to={h.to}>{h.cta}</Link>
            </Card>
          ))}
          <Card title="Understand the colours">
            <ul className="colour-key" data-testid="colour-key">
              {COLOURS.map((c) => (
                <li key={c.tone}>
                  <span className={`colour-dot ${c.tone}`} aria-hidden="true" />
                  <span><strong>{c.name}.</strong> {c.meaning}</span>
                </li>
              ))}
            </ul>
            <p className="muted">Colours always come with a word or icon too, so you never have to rely on colour alone.</p>
          </Card>
        </div>
      </section>

      <section className="guide-section" aria-labelledby="g-faq">
        <h2 id="g-faq" className="section-title">Questions people ask</h2>
        <Card>
          <dl data-testid="faq" style={{ margin: 0 }}>
            {FAQ.map((f) => (
              <div key={f.q} style={{ marginBottom: 'var(--space-3)' }}>
                <dt><strong>{f.q}</strong></dt>
                <dd style={{ margin: 0 }} className="muted">{f.a}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </section>

      <h2 className="section-title">Glossary</h2>
      <Card>
        <dl className="kv" style={{ gridTemplateColumns: 'minmax(120px, 180px) 1fr' }} data-testid="glossary">
          {(Object.keys(GLOSSARY) as (keyof typeof GLOSSARY)[]).map((id) => (
            <div key={id} style={{ display: 'contents' }}>
              <dt><Term id={id} /></dt>
              <dd className="muted">{GLOSSARY[id].definition}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  )
}
