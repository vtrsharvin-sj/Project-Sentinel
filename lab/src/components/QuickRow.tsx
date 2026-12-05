import { Cpu, DatabaseZap, MemoryStick, PackageX, Power, Timer, type LucideIcon } from 'lucide-react'
import { getScenario } from '../engine/scenarios'
import type { Scenario } from '../engine/types'

/** The same six one-click problems as the live dashboard, mapped onto the Lab's scenario ids. */
export const QUICK_PROBLEMS: { id: string; label: string; icon: LucideIcon; hint: string }[] = [
  { id: 'cpu_hog', label: 'Overload a service', icon: Cpu, hint: 'A runaway process burns the CPU of orders-api.' },
  { id: 'memory_leak', label: 'Leak memory', icon: MemoryStick, hint: 'orders-api never frees some memory.' },
  { id: 'latency', label: 'Slow responses', icon: Timer, hint: 'Every answer of orders-api takes longer.' },
  { id: 'crash', label: 'Crash a service', icon: Power, hint: 'The orders-api process dies.' },
  { id: 'dependency_down', label: 'Take the database down', icon: DatabaseZap, hint: 'postgres stops and its dependents fail.' },
  { id: 'bad_deploy', label: 'Release a bad update', icon: PackageX, hint: 'A faulty release goes live. You approve the rollback.' },
]

/**
 * One click selects the problem and starts the run (Lab data, generated in your browser).
 * The picker below still offers every scenario and the "describe your own" box.
 */
export function QuickRow({ onPick, activeId }: { onPick: (s: Scenario) => void; activeId?: string }) {
  return (
    <section className="card" aria-labelledby="quick-h" data-testid="quick-row">
      <div className="card-head">
        <h2 id="quick-h">One click: break something and watch</h2>
        <span className="badge info">Lab data (generated in your browser)</span>
      </div>
      <div className="quick-grid" role="group" aria-label="One-click problems">
        {QUICK_PROBLEMS.map(({ id, label, icon: Icon, hint }) => {
          const sc = getScenario(id)
          return (
            <button
              key={id}
              type="button"
              className={`quick-btn${activeId === id ? ' active' : ''}`}
              title={hint}
              disabled={!sc}
              data-testid={`quick-${id}`}
              onClick={() => sc && onPick(sc)}
            >
              <Icon size={20} aria-hidden />
              <span className="quick-label">{label}</span>
              <span className="quick-hint">{hint}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
