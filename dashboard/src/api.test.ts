import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, onUnauthorized, request, setTokenProvider } from './api'

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }))
  vi.stubGlobal('fetch', fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
  setTokenProvider(async () => null)
})

describe('api client', () => {
  it('attaches the Clerk token as a Bearer header under /api', async () => {
    setTokenProvider(async () => 'tok123')
    const fn = mockFetch(200, [])
    await api.services()
    const [url, init] = fn.mock.calls[0]
    expect(url).toBe('/api/services')
    expect(init.headers.Authorization).toBe('Bearer tok123')
  })

  it('omits Authorization without a token', async () => {
    const fn = mockFetch(200, {})
    await request('/health')
    expect(fn.mock.calls[0][1].headers.Authorization).toBeUndefined()
  })

  it('throws ApiError and notifies handlers on 401', async () => {
    mockFetch(401, { detail: 'nope' })
    const handler = vi.fn()
    const off = onUnauthorized(handler)
    const err = await api.config().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(401)
    expect(handler).toHaveBeenCalled()
    off()
  })
})


