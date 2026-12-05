import { useCallback, useEffect, useState } from 'react'
import { api, request } from '../api'
import { StateView, useFetch } from '../components/InsightShared'

export const FAULT_SCENARIOS = [
  'cpu_hog',
  'memory_hog',
  'latency',
  'crash',
  'database_failure',
  'bad_deployment',
] as const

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

interface Toast {
  id: number
  kind: 'ok' | 'error'
  text: string
}

type Pending = { kind: 'fault'; scenario: string } | { kind: 'reset' } | null

function Status({ value }: { value?: string }) {
  const v = value ?? 'unknown'
  const tone = v === 'ok' ? 'ok' : v === 'unknown' || v === 'unavailable' ? 'warn' : 'danger'
  return <span className={`chip tone-${tone}`}><span className="dot" />{v}</span>
}

export default function Control() {
  const config = useFetch(() => request<ConfigView>('/config'), [])
  const health = useFetch(() => api.health() as Promise<HealthView>, [])
  const [pending, setPending] = useState<Pending>(null)
  const [busy, setBusy] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [cfg, setCfg] = useState<ConfigView | null>(null)

  useEffect(() => {
    if (config.data) setCfg(config.data)
  }, [config.data])

  const toast = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random()
    setToasts((t) => [...t, { id, kind, text }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 6000)
  }, [])

  const confirm = async () => {
    if (!pending) return
    setBusy(true)
    try {
      if (pending.kind === 'fault') {
        const r = await request<{ scenario?: string; target?: string }>('/faults', {
          method: 'POST',
          body: { scenario: pending.scenario },
        })
        toast('ok', `Injected ${r.scenario ?? pending.scenario} on ${r.target ?? 'target'}`)
      } else {
        await request('/faults/reset', { method: 'POST' })
        toast('ok', 'Environment reset to baseline')
      }
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Request failed')
    } finally {
      setBusy(false)
      setPending(null)
    }
  }

  const toggle = async (path: string, enabled: boolean, label: string) => {
    try {
      const next = await request<ConfigView>(path, { method: 'PUT', body: { enabled } })
      setCfg(next)
      toast('ok', `${label} ${enabled ? 'enabled' : 'disabled'}`)
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Request failed')
    }
  }

  const label = pending?.kind === 'fault' ? `inject ${pending.scenario}` : 'reset to baseline'

  return (
    <div>
      <h1 className="page-title">Control</h1>

      <div className="grid-2">
        <section className="card">
          <h2>Fault injection</h2>
          <p className="muted small">Demo-environment faults. Only managed services are affected.</p>
          <div className="btn-grid">
            {FAULT_SCENARIOS.map((s) => (
              <button key={s} className="btn danger" disabled={busy} onClick={() => setPending({ kind: 'fault', scenario: s })}>
                {s}
              </button>
            ))}
            <button className="btn ghost" disabled={busy} onClick={() => setPending({ kind: 'reset' })}>
              Reset to baseline
            </button>
          </div>
          {pending && (
            <div className="confirm" role="alertdialog" aria-label="Confirm action">
              <span>Are you sure you want to {label}?</span>
              <button className="btn danger" disabled={busy} onClick={confirm}>Confirm</button>
              <button className="btn ghost" disabled={busy} onClick={() => setPending(null)}>Cancel</button>
            </div>
          )}
        </section>

        <section className="card">
          <h2>Safeguards and LLM</h2>
          <StateView state={{ ...config, data: cfg }} empty="No configuration available.">
            {(c) => (
              <div className="stack">
                <label className="toggle-row">
                  <span>
                    Dry-run mode <span className="muted small">(record actions, change nothing)</span>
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
                {c.dry_run_toggle_enabled === false && <p className="muted small">Dry-run toggle is disabled by configuration.</p>}
                <label className="toggle-row">
                  <span>LLM enabled</span>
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
                  <span className="muted">Availability</span>
                  <Status value={c.llm?.available ? 'ok' : 'unavailable'} />
                  <span className="muted">Model</span>
                  <span>{c.llm?.model ?? '—'}</span>
                  <span className="muted">Source</span>
                  <span>{c.llm?.available && c.llm?.llm_enabled && !c.rule_based_mode ? 'llm' : 'rule_based'}</span>
                </div>
              </div>
            )}
          </StateView>
        </section>

        <section className="card">
          <h2>System health</h2>
          <StateView state={health} empty="No health data.">
            {(h) => (
              <div className="kv">
                <span className="muted">Database</span><Status value={h.database?.status} />
                <span className="muted">Docker</span><Status value={h.docker?.status} />
                <span className="muted">LLM</span><Status value={h.llm?.status} />
              </div>
            )}
          </StateView>
        </section>

        <section className="card">
          <h2>Configuration (secrets masked)</h2>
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
        </section>
      </div>

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} role="status">{t.text}</div>
        ))}
      </div>
    </div>
  )
}
