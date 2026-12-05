import { Link } from 'react-router-dom'
import { api, request } from '../api'
import { usePolling } from '../dashboardData'
import {
  buildActivity,
  headlineNumbers,
  nextSteps,
  pipelineCounts,
  serviceLine,
  statusBanner,
  timeAgo,
} from '../homeModel'
import type { AuditLike, HomeState, SummaryLike, ValueLike } from '../homeModel'
import { useStore } from '../store'
import { useOnboarding } from '../onboarding'
import type { ChecklistId } from '../onboarding'
import TryItButton from '../components/TryIt'
import QuickScenarios from '../components/QuickScenarios'
import Term from '../components/Term'
import LatestRecoveryCard from '../components/LatestRecoveryCard'
import WelcomeChecklist from '../components/WelcomeChecklist'
import WelcomeTour from '../components/WelcomeTour'
import { Button, Card, EmptyState, Icons, PageHeader, SkeletonGrid, StatusPill, buttonClass } from '../components/ui'
import type { Tone } from '../components/ui/Badge'

const POLL_MS = 10_000

const BANNER_ICON: Record<Tone, typeof Icons.CheckCircle2> = {
  healthy: Icons.CheckCircle2,
  warning: Icons.AlertTriangle,
  critical: Icons.AlertCircle,
  info: Icons.Info,
  neutral: Icons.Loader2,
}

const HOW_STEPS = [
  { key: 'samples', title: 'Watch', body: 'Reads CPU, memory, speed and errors from every service.', unit: 'live readings' },
  { key: 'diagnosed', title: 'Understand', body: 'Works out what is wrong and the root cause.', unit: 'problems diagnosed' },
  { key: 'actions', title: 'Act safely', body: 'Applies a safe fix, or asks you first when it is risky.', unit: 'actions run' },
  { key: 'verified', title: 'Verify', body: 'Checks the service really recovered.', unit: 'verified recoveries' },
  { key: 'lessons', title: 'Learn', body: 'Remembers what worked for next time.', unit: 'lessons stored' },
] as const

function fmtCount(n: number | null): string {
  return n == null ? '-' : String(n)
}

export default function Home() {
  const services = useStore((s) => s.services)
  const incidents = useStore((s) => s.incidents)
  const approvals = useStore((s) => s.approvals)
  const acknowledged = useStore((s) => s.acknowledged)
  const health = useStore((s) => s.health)
  const liveAudit = useStore((s) => s.audit)
  const startTour = useOnboarding((s) => s.startTour)
  const tourSeen = useOnboarding((s) => s.tourSeen)
  const tourOpen = useOnboarding((s) => s.tourOpen)

  const summary = usePolling<SummaryLike>(() => api.summary(), POLL_MS)
  const value = usePolling<ValueLike>(() => api.value(), POLL_MS)
  const auditPoll = usePolling<AuditLike[]>(() => request<AuditLike[]>('/audit', { query: { limit: 100 } }), POLL_MS)
  const knowledge = usePolling<unknown[]>(() => request<unknown[]>('/knowledge'), POLL_MS * 3)
  const demo = usePolling<{ results?: unknown[] }>(() => api.demoStatus(), POLL_MS * 3)

  // Merge the REST snapshot with live audit events, newest first, no duplicates.
  const audit: AuditLike[] = (() => {
    const seen = new Set<string>()
    const out: AuditLike[] = []
    for (const e of [...(liveAudit as AuditLike[]), ...(auditPoll.data ?? [])]) {
      const k = String(e.id ?? `${e.type}-${e.ts}`)
      if (seen.has(k)) continue
      seen.add(k)
      out.push(e)
    }
    return out
  })()

  const demoed = (demo.data?.results?.length ?? 0) > 0 || audit.some((e) => e.type === 'fault_injected')
  const loaded = services.length > 0 || Object.keys(health).length > 0
  const state: HomeState = { loaded, services, incidents, approvals, acknowledged, health, demoed }

  const banner = statusBanner(state)
  const steps = nextSteps(state)
  const activity = buildActivity(audit, incidents)
  const nums = headlineNumbers(summary.data, value.data)
  const counts = pipelineCounts({
    services,
    incidents,
    audit,
    lessons: Array.isArray(knowledge.data) ? knowledge.data.length : null,
  })
  const nowSec = Date.now() / 1000
  const BannerIcon = BANNER_ICON[banner.tone]
  const auto: Partial<Record<ChecklistId, boolean>> = {
    demo: demoed,
    approve: audit.some((e) => e.type === 'approval'),
  }

  return (
    <div className="home" data-testid="home-page">
      <PageHeader
        icon={Icons.Home}
        title="Home"
        description="How your services are doing right now, and what to do next."
        actions={
          <span data-tour="help">
            <Button variant="secondary" size="sm" icon={<Icons.HelpCircle size={16} aria-hidden />} onClick={startTour}>
              Help
            </Button>
          </span>
        }
      />

      <section
        className={`status-banner tone-${banner.tone}`}
        data-tour="status"
        data-testid="status-banner"
        role="status"
        aria-live="polite"
      >
        <BannerIcon className="status-icon" size={36} aria-hidden />
        <div>
          <h2>{banner.headline}</h2>
          <p>{banner.detail}</p>
        </div>
      </section>

      <LatestRecoveryCard incidents={incidents} loaded={loaded} />

      <section className="try-hero" data-testid="try-hero" aria-labelledby="try-title">
        <div>
          <h2 id="try-title">Try it: break something and watch Sentinel fix it</h2>
          <p>A real fault is injected into a live container of the demo application. You see Sentinel find and fix it in about a minute.</p>
        </div>
        <TryItButton variant="primary" size="lg" testId="home-try">Try it now</TryItButton>
      </section>

      <QuickScenarios testId="home-quick" />

      <section className="create-hero" data-testid="home-create" aria-labelledby="create-title">
        <div>
          <h2 id="create-title">
            <Icons.Sparkles size={20} aria-hidden /> Create your own problem
          </h2>
          <p>Describe a failure in your own words. The AI turns it into a test you can run on the live demo application, after you confirm.</p>
        </div>
        <Link to="/create" className={buttonClass('secondary', 'md')} data-testid="home-create-link">
          Describe a problem
        </Link>
      </section>

      {!tourSeen && !tourOpen && (
        <Card inner>
          <div className="row between wrap gap">
            <span>New here? Take a 1-minute tour of this page.</span>
            <Button size="sm" onClick={startTour}>Start the tour</Button>
          </div>
        </Card>
      )}

      <WelcomeChecklist auto={auto} />

      <section data-tour="next" aria-labelledby="next-title">
        <h2 id="next-title" className="home-section-title">What to do next</h2>
        <div className="next-grid" data-testid="next-steps">
          {steps.map((s) => (
            <Link key={s.id} to={s.to} className={`next-card tone-${s.tone}`} data-testid={`next-${s.id}`}>
              <strong>{s.title}</strong>
              <p>{s.body}</p>
              <span className={`${buttonClass(s.tone === 'critical' ? 'primary' : 'secondary', 'sm')} next-cta`}>{s.cta}</span>
            </Link>
          ))}
        </div>
      </section>

      <Card title="How Sentinel works" data-tour="how">
        <div className="how-strip">
          {HOW_STEPS.map((h, i) => (
            <div className="how-step" key={h.key}>
              <span className="how-num">Step {i + 1}</span>
              <h3>{h.title}</h3>
              <p>{h.body}</p>
              <span className="how-count" data-testid={`how-${h.key}`}>{fmtCount(counts[h.key])}</span>
              <span className="how-count-label">{h.unit}</span>
            </div>
          ))}
        </div>
      </Card>

      <section data-tour="services" aria-labelledby="svc-title">
        <h2 id="svc-title" className="home-section-title">Your services</h2>
        {!loaded ? (
          <SkeletonGrid count={4} label="Loading services" />
        ) : services.length === 0 ? (
          <Card>
            <EmptyState
              compact
              icon={Icons.Server}
              title="No services yet"
              description="Sentinel has not found any services to watch. Check that the backend can see your containers."
              actionLabel="Read the guide"
              actionTo="/guide"
            />
          </Card>
        ) : (
          <div className="tile-grid">
            {services.map((s) => {
              const l = serviceLine(s)
              return (
                <Link key={s.name} to="/overview" className="service-tile" data-testid={`tile-${s.name}`}>
                  <strong>{s.name}</strong>
                  <StatusPill tone={l.tone} label={l.label} />
                  <span className="line">{l.line}</span>
                </Link>
              )
            })}
          </div>
        )}
      </section>

      <div className="home-split">
        <Card title="Recent activity">
          {auditPoll.loading && audit.length === 0 ? (
            <SkeletonGrid count={1} label="Loading activity" />
          ) : activity.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>Nothing has happened yet. Activity shows up here as Sentinel works.</p>
          ) : (
            <ul className="activity" data-testid="activity">
              {activity.map((a) => (
                <li key={a.id}>
                  <span className={`dot tone-${a.tone}`} aria-hidden="true" />
                  <span>
                    {a.incidentId != null ? <Link to={`/incidents/${a.incidentId}`}>{a.text}</Link> : a.text}
                  </span>
                  <span className="when">{timeAgo(a.ts, nowSec)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="The numbers">
          <div className="headline-grid">
            <div className="headline-num">
              <b data-testid="num-fixed">{nums.fixedAutomatically ?? '-'}</b>
              <span>problems fixed automatically</span>
            </div>
            <div className="headline-num">
              <b>{nums.avgTimeToFix}</b>
              <span>average time to fix (<Term id="mttr" />)</span>
            </div>
            <div className="headline-num">
              <b>{nums.downtimeAvoided}</b>
              <span>estimated downtime avoided vs. fixing by hand</span>
            </div>
          </div>
        </Card>
      </div>

      <WelcomeTour />
    </div>
  )
}
