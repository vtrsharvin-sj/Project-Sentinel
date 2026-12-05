import { useState } from 'react'
import {
  CostPanel,
  KnowledgePanel,
  LogPatternsPanel,
  PredictionsPanel,
  RunbooksPanel,
} from '../components/InsightPanels'
import { Icons, PageHeader } from '../components/ui'
import { useStore } from '../store'

const TABS = [
  { id: 'predictions', label: 'Early warnings' },
  { id: 'logs', label: 'Log patterns' },
  { id: 'cost', label: 'Save money' },
  { id: 'runbooks', label: 'Fix guides' },
  { id: 'knowledge', label: 'Past incidents' },
] as const

type TabId = (typeof TABS)[number]['id']

export default function Insights() {
  const [tab, setTab] = useState<TabId>('predictions')
  const services = useStore((s) => s.services)

  return (
    <div>
      <PageHeader
        icon={Icons.Lightbulb}
        title="Insights"
        description="Early warnings, patterns in your logs, ways to save money and step-by-step fixes Sentinel knows."
      />
      <div className="tabs" role="tablist" aria-label="Insight categories">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="card" role="tabpanel">
        {tab === 'predictions' && <PredictionsPanel />}
        {tab === 'logs' && <LogPatternsPanel services={services.map((s) => s.name)} />}
        {tab === 'cost' && <CostPanel />}
        {tab === 'runbooks' && <RunbooksPanel />}
        {tab === 'knowledge' && <KnowledgePanel />}
      </div>
    </div>
  )
}
