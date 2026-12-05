import { useEffect, useState } from 'react'
import { api, request } from '../api'
import { StateView, useFetch } from '../components/InsightShared'
import { Button, Card, ConfirmDialog, Icons, PageHeader, StatusPill, toast } from '../components/ui'

export const FAULT_SCENARIOS = [
  'cpu_hog',
  'memory_hog',
  'latency',
  'crash',
  'database_failure',
  'bad_deployment',
] as const

/** Plain-language names for fault scenarios; the technical name stays in the tooltip. */
export const FAULT_LABELS: Record<string, string> = {
  cpu_hog: 'Overload the processor',
  memory_hog: 'Use up memory',
  latency: 'Make it slow',
  crash: 'Crash a service',
  database_failure: 'Break the database',
  bad_deployment: 'Ship a bad release',
}

interface ConfigView {
  settings?: Record<string, string>
  dry_run?: boolean
  dry_run_toggle_enabled?: boolean
  llm?: { available?: boolean; llm_enabled?: boolean; rule_based_mode?: boolean; model?: string | null } | null
  rule_based_mode?: boolean
  public_read_only?: boolean
}

interface HealthView {
  status?: string
  database?: { status?: string }
  docker?: { status?: string }
  llm?: { status?: string; mode?: string; model?: string | null }
}

type Pending = { kind: 'fault'; scenario: string } | { kind: 'reset' } | null

function Status({ value }: { value?: string }) {
  const v = value ?? 'unknown'
  const tone = v === 'ok' ? 'healthy' : v === 'unknown' || v === 'unavailable' ? 'warning' : 'critical'
  const text = v === 'ok' ? 'ok' : v
  return <StatusPill tone={tone} label={text} />
}

export default function Control() {
  const config = useFetch(() => request<ConfigView>('/config'), [])
  const health = useFetch(() => api.health() as Promise<HealthView>, [])
  const [pending, setPending] = useState<Pending>(null)
  const [busy, setBusy] = useState(false)
  const [cfg, setCfg] = useState<ConfigView | null>(null)

  useEffect(() => {
    if (config.data) setCfg(config.data)
  }, [config.data])

  const confirm = async () => {
    if (!pending) return
    setBusy(true)
    try {
      if (pending.kind === 'fault') {
        const r = await request<{ scenario?: string; target?: string }>('/faults', {
          method: 'POST',
          body: { scenario: pending.scenario },
        })
        toast.success(`Injected ${r.scenario ?? pending.scenario} on ${r.target ?? 'target'}. Watch Incidents to see Sentinel respond.`)
      } else {
        await request('/faults/reset', { method: 'POST' })
        toast.success('Environment reset to baseline')
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Request failed')
    } finally {
      setBusy(false)
      setPending(null)
    }
  }

  const toggle = async (path: string, enabled: boolean, label: string) => {
    try {
      const next = await request<ConfigView>(path, { method: 'PUT', body: { enabled } })
      setCfg(next)
      toast.success(`${label} ${enabled ? 'enabled' : 'disabled'}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Request failed')
    }
  }

  const dialogTitle =
    pending?.kind === 'fault' ? `${FAULT_LABELS[pending.scenario] ?? pending.scenario}?` : 'Put everything back to normal?'
  const dialogText =
    pending?.kind === 'fault'
      ? `This will deliberately break part of the demo environment (${pending.scenario}) so you can watch Sentinel respond. Only managed demo services are affected.`
      : 'This undoes any test faults and returns the demo environment to its starting state.'

  return (
    <div>
      <PageHeader
        icon={Icons.SlidersHorizontal}
        title="Control panel"
        description="Break the demo environment on purpose, switch safety settings, and check that Sentinel's own parts are healthy."
      />

      <div className="grid-2">
        <Card title="Test faults">
          <p className="muted small">Pick a problem to cause in the demo environment. Only managed services are affected.</p>
          <div className="btn-grid">
            {FAULT_SCENARIOS.map((s) => (
              <Button
                key={s}
                variant="danger"
                disabled={busy}
                title={`Technical name: ${s}`}
                onClick={() => setPending({ kind: 'fault', scenario: s })}
              >
                {FAULT_LABELS[s]}
              </Button>
            ))}
            <Button variant="secondary" disabled={busy} onClick={() => setPending({ kind: 'reset' })}>
              Reset to baseline
            </Button>
          </div>
        </Card>

        <Card title="Safety and AI settings">
          <StateView state={{ ...config, data: cfg }} empty="No configuration available.">
            {(c) => (
              <div className="stack">
                <label className="toggle-row">
                  <span>
                    Practice mode (dry-run) <span className="muted small">Sentinel records what it would do but changes nothing</span>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="Dry-run"
                    checked={!!c.dry_run}
                    disabled={c.dry_run_toggle_enabled === false}
                    onChange={(e) => void toggle('/config/dry-run', e.target.checked, 'Dry-run')}
                  />
                </label>
                {c.dry_run_toggle_enabled === false && <p className="muted small">Practice mode can't be changed here because of how Sentinel is configured.</p>}
                <label className="toggle-row">
                  <span>
                    AI explanations (LLM) <span className="muted small">Uses an AI model to explain problems</span>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="LLM enabled"
                    checked={!!c.llm?.llm_enabled}
                    disabled={!c.llm}
                    onChange={(e) => void toggle('/config/llm-enabled', e.target.checked, 'LLM')}
                  />
                </label>
                <div className="kv">
                  <span className="muted">Reachable</span>
                  <Status value={c.llm?.available ? 'ok' : 'unavailable'} />
                  <span className="muted">Model</span>
                  <span>{c.llm?.model ?? '—'}</span>
                  <span className="muted">Answers come from</span>
                  <span>{c.llm?.available && c.llm?.llm_enabled && !c.rule_based_mode ? 'AI model' : 'Built-in rules'}</span>
                </div>
              </div>
            )}
          </StateView>
        </Card>

        <Card title="System health">
          <StateView state={health} empty="No health data.">
            {(h) => (
              <div className="kv">
                <span className="muted">Database</span><Status value={h.database?.status} />
                <span className="muted">Docker</span><Status value={h.docker?.status} />
                <span className="muted">AI (LLM)</span><Status value={h.llm?.status} />
              </div>
            )}
          </StateView>
        </Card>

        <Card title="Settings (secrets hidden)">
          <StateView state={{ ...config, data: cfg }} isEmpty={(c) => !c.settings || Object.keys(c.settings).length === 0}
            empty="No settings reported.">
            {(c) => (
              <table className="table compact">
                <tbody>
                  {Object.entries(c.settings ?? {}).map(([k, v]) => (
                    <tr key={k}>
                      <td className="mono muted">{k}</td>
                      <td className="mono">{String(v)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </StateView>
        </Card>
      </div>

      {pending && (
        <ConfirmDialog
          title={dialogTitle}
          message={dialogText}
          confirmLabel="Confirm"
          danger={pending.kind === 'fault'}
          busy={busy}
          onConfirm={() => void confirm()}
          onCancel={() => setPending(null)}
          label="Confirm action"
        />
      )}
    </div>
  )
}
