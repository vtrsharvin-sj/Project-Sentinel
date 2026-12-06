import { useMemo, useState } from 'react'
import '../styles/incidents.css'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { Badge, Card, EmptyState, Icons, PageHeader, StatusPill } from '../components/ui'
import { timeSince, useNow } from '../components/IncidentParts'
import { useStore } from '../store'
import type { Incident } from '../types'
import {
  TERMINAL_STATES,
  incidentHeadline,
  matchesTab,
  plainState,
  severityTone,
  severityWord,
} from '../incidentStory'
import type { IncidentTab } from '../incidentStory'

const TERMINAL = TERMINAL_STATES

/** Active incidents by rank (severity desc, oldest first), finished ones after, newest first. */
export function sortIncidents(list: Incident[]): Incident[] {
  const num = (v: unknown, d = 0) => (typeof v === 'number' ? v : d)
  const active = list
    .filter((i) => !TERMINAL.includes(i.state))
    .sort(
      (a, b) =>
        num(b.severity) - num(a.severity) ||
        num(a.created_ts) - num(b.created_ts) ||
        Number(a.id) - Number(b.id),
    )
  const done = list
    .filter((i) => TERMINAL.includes(i.state))
    .sort((a, b) => num(b.created_ts) - num(a.created_ts) || Number(b.id) - Number(a.id))
  return [...active, ...done]
}

const TABS: { id: IncidentTab; label: string }[] = [
  { id: 'needs', label: 'Needs me' },
  { id: 'active', label: 'Active' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'all', label: 'All' },
]

const EMPTY: Record<IncidentTab, { title: string; description: string }> = {
  needs: { title: 'Nothing needs you right now', description: 'Sentinel will ask here if it needs an approval or a human fix.' },
  active: { title: 'Nothing is being fixed right now', description: 'Problems that Sentinel is working on appear here.' },
  resolved: { title: 'No fixed problems yet', description: 'Problems Sentinel has fixed will be listed here.' },
  all: {
    title: 'No problems right now - Sentinel is watching',
    description: 'If something breaks, it will appear here with a plain-English explanation. Want to see how that looks?',
  },
}

export default function Incidents() {
  const incidents = useStore((s) => s.incidents)
  const acked = useStore((s) => s.acknowledged)
  const now = useNow()
  const sorted = useMemo(() => sortIncidents(incidents), [incidents])
  const [params] = useSearchParams()
  const [picked, setPicked] = useState<IncidentTab | null>(null)
  const linked = params.get('id')
  // Copilot citation links use /incidents?id=<n>: open that incident.
  if (linked && /^\d+$/.test(linked)) return <Navigate to={`/incidents/${linked}`} replace />

  const isAcked = (i: Incident) => Boolean(i.acknowledged) || Boolean(acked[String(i.id)])
  const counts = Object.fromEntries(
    TABS.map((t) => [t.id, sorted.filter((i) => matchesTab(i, t.id, isAcked(i))).length]),
  ) as Record<IncidentTab, number>
  // Start on "Needs me" when something needs attention, otherwise show everything.
  // /incidents?tab=needs (the banner's Review link) opens that tab.
  const linkedTab = TABS.find((t) => t.id === params.get('tab'))?.id ?? null
  const tab = picked ?? linkedTab ?? (counts.needs > 0 ? 'needs' : 'all')
  const shown = sorted.filter((i) => matchesTab(i, tab, isAcked(i)))

  return (
    <div>
      <PageHeader
        icon={Icons.Siren}
        title="Problems"
        description="Things Sentinel found, most urgent first. Open one to see what happened and what to do."
      />
      <div className="tabs" role="tablist" aria-label="Filter problems">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setPicked(t.id)}
          >
            {t.label} <span className="tab-count">{counts[t.id]}</span>
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <Card>
          <EmptyState
            icon={Icons.ShieldCheck}
            title={EMPTY[tab].title}
            description={EMPTY[tab].description}
            actionLabel={tab === 'all' ? 'Run the demo' : undefined}
            actionTo={tab === 'all' ? '/demo' : undefined}
          />
        </Card>
      ) : (
        <div className="incident-list">
          {shown.map((i) => {
            const services = Array.isArray(i.services) ? (i.services as string[]) : []
            const finished = TERMINAL.includes(i.state) && !(i.state === 'escalated' && !isAcked(i))
            const state = plainState(i.state, { acknowledged: isAcked(i) })
            const sev = severityWord(i.severity)
            return (
              <Link key={String(i.id)} to={`/incidents/${i.id}`} className={`card incident-row${finished ? ' finished' : ''}`}>
                <span className="incident-main">
                  <strong>{incidentHeadline(i)}</strong>
                  <span className="svc-list">
                    {services.map((s) => (
                      <span key={s} className="chip svc">
                        {s}
                      </span>
                    ))}
                  </span>
                </span>
                <span className="badges">
                  <Badge tone={severityTone(sev)}>{sev}</Badge>
                  <StatusPill status={i.state} label={state.label} tone={state.tone} />
                  {i.type === 'predicted' && <Badge tone="info">Early warning</Badge>}
                </span>
                <span className="muted since">{timeSince(i.created_ts as number | undefined, now)}</span>
              </Link>
            )
          })}
        </div>
      )}
    </div>
  )
}
