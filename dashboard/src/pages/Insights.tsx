import { useState } from 'react'
import {
  CostPanel,
  KnowledgePanel,
  LogPatternsPanel,
  PredictionsPanel,
  RunbooksPanel,
} from '../components/InsightPanels'
import { useStore } from '../store'

const TABS = [
  { id: 'predictions', label: 'Predictions' },
  { id: 'logs', label: 'Log patterns' },
  { id: 'cost', label: 'Cost optimization' },
  { id: 'runbooks', label: 'Runbooks' },
  { id: 'knowledge', label: 'Knowledge base' },
] as const

type TabId = (typeof TABS)[number]['id']

export default function Insights() {
  const [tab, setTab] = useState<TabId>('predictions')
  const services = useStore((s) => s.services)

  return (
    <div>
      <h1 className="page-title">Insights</h1>
      <div className="tabs" role="tablist">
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
