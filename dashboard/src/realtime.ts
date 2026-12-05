import { api, getAuthToken } from './api'
import { useStore } from './store'
import type { ConnectionState, RealtimeEvent } from './types'

export const POLL_INTERVAL_MS = 3000
export const BACKOFF_BASE_MS = 1000
export const BACKOFF_MAX_MS = 30000
export const DISCONNECTED_AFTER = 5

/** Exponential backoff delay for the given zero-based attempt. */
export function backoffDelay(attempt: number, base = BACKOFF_BASE_MS, max = BACKOFF_MAX_MS): number {
  return Math.min(max, base * 2 ** attempt)
}

export interface RealtimeOptions {
  getToken?: () => Promise<string | null>
  onEvent: (e: RealtimeEvent) => void
  onStatus: (s: ConnectionState) => void
  /** Called every POLL_INTERVAL_MS while the socket is not connected. */
  poll?: () => Promise<void> | void
  /** Injectable for tests. */
  createSocket?: (url: string) => WebSocket
  buildUrl?: (token: string | null) => string
}

function defaultUrl(token: string | null): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const q = token ? `?token=${encodeURIComponent(token)}` : ''
  return `//${location.host}/api/ws${q}`
}

export class RealtimeClient {
  private opts: RealtimeOptions
  private ws: WebSocket | null = null
  private attempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private stopped = true
  status: ConnectionState = 'disconnected'

  constructor(opts: RealtimeOptions) {
    this.opts = opts
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.setStatus('reconnecting')
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.stopPolling()
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onclose = null
      ws.close()
    }
    this.setStatus('disconnected')
  }

  private setStatus(s: ConnectionState): void {
    if (this.status === s) return
    this.status = s
    this.opts.onStatus(s)
  }

  private startPolling(): void {
    if (this.pollTimer || !this.opts.poll) return
    const tick = () => {
      Promise.resolve(this.opts.poll?.()).catch(() => undefined)
    }
    tick()
    this.pollTimer = setInterval(tick, POLL_INTERVAL_MS)
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    const token = await (this.opts.getToken ?? getAuthToken)()
    if (this.stopped) return
    const url = (this.opts.buildUrl ?? defaultUrl)(token)
    let ws: WebSocket
    try {
      ws = (this.opts.createSocket ?? ((u) => new WebSocket(u)))(url)
    } catch {
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    ws.onopen = () => {
      this.attempt = 0
      this.stopPolling()
      this.setStatus('connected')
    }
    ws.onmessage = (m) => {
      try {
        const evt = JSON.parse(String(m.data)) as RealtimeEvent
        if (evt && evt.type) this.opts.onEvent(evt)
      } catch {
        /* ignore malformed frames */
      }
    }
    ws.onerror = () => {
      /* onclose follows */
    }
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return
    // Keep retrying forever, but report disconnected after repeated failures.
    this.setStatus(this.attempt < DISCONNECTED_AFTER ? 'reconnecting' : 'disconnected')
    this.startPolling()
    const delay = backoffDelay(this.attempt++)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.connect()
    }, delay)
  }
}

/** Fetch the REST snapshot into the store. Used as the polling fallback and for the initial load. */
export async function refreshAll(): Promise<void> {
  const st = useStore.getState()
  const results = await Promise.allSettled([
    api.services(),
    api.incidents(),
    api.approvals(),
    api.config(),
    api.health(),
  ])
  const [services, incidents, approvals, config, health] = results
  if (services.status === 'fulfilled') st.setServices(services.value)
  if (incidents.status === 'fulfilled') st.setIncidents(incidents.value)
  if (approvals.status === 'fulfilled') st.setApprovals(approvals.value)
  if (config.status === 'fulfilled') st.setConfig(config.value)
  if (health.status === 'fulfilled') st.setHealth(health.value)
}

export function createAppRealtime(): RealtimeClient {
  return new RealtimeClient({
    onEvent: (e) => useStore.getState().applyEvent(e),
    onStatus: (s) => useStore.getState().setConnection(s),
    poll: refreshAll,
  })
}



