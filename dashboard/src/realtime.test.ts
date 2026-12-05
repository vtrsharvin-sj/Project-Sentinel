import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POLL_INTERVAL_MS, RealtimeClient, backoffDelay } from './realtime'
import type { ConnectionState } from './types'

class FakeSocket {
  static instances: FakeSocket[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((m: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeSocket.instances.push(this)
  }
  close() {}
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeSocket.instances = []
})
afterEach(() => vi.useRealTimers())

function make() {
  const statuses: ConnectionState[] = []
  const events: unknown[] = []
  const poll = vi.fn()
  const client = new RealtimeClient({
    getToken: async () => 'abc',
    onEvent: (e) => events.push(e),
    onStatus: (s) => statuses.push(s),
    poll,
    createSocket: (u) => new FakeSocket(u) as unknown as WebSocket,
    buildUrl: (t) => `ws://x/api/ws?token=${t}`,
  })
  return { client, statuses, events, poll }
}

describe('backoffDelay', () => {
  it('grows exponentially and caps', () => {
    expect(backoffDelay(0)).toBe(1000)
    expect(backoffDelay(1)).toBe(2000)
    expect(backoffDelay(2)).toBe(4000)
    expect(backoffDelay(20)).toBe(30000)
  })
})

describe('RealtimeClient', () => {
  it('connects with the token, dispatches events and stops polling', async () => {
    const { client, statuses, events } = make()
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    const ws = FakeSocket.instances[0]
    expect(ws.url).toBe('ws://x/api/ws?token=abc')
    ws.onopen?.()
    ws.onmessage?.({ data: JSON.stringify({ type: 'incident', data: { id: 1 } }) })
    expect(statuses.at(-1)).toBe('connected')
    expect(events).toEqual([{ type: 'incident', data: { id: 1 } }])
    client.stop()
  })

  it('reconnects with backoff and polls every 3s while down', async () => {
    const { client, statuses, poll } = make()
    client.start()
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.instances[0].onclose?.()
    expect(statuses.at(-1)).toBe('reconnecting')
    expect(poll).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeSocket.instances).toHaveLength(2)
    FakeSocket.instances[1].onclose?.()
    await vi.advanceTimersByTimeAsync(1999)
    expect(FakeSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeSocket.instances).toHaveLength(3)
    const before = poll.mock.calls.length
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(poll.mock.calls.length).toBeGreaterThan(before)
    FakeSocket.instances[2].onopen?.()
    const after = poll.mock.calls.length
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(poll.mock.calls.length).toBe(after)
    client.stop()
  })
})

