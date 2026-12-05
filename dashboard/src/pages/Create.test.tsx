import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ signedIn: true }))
vi.mock('@clerk/react', () => ({ useAuth: () => ({ isSignedIn: auth.signedIn }) }))

import Create from './Create'
import { useStore } from '../store'
import { SAMPLE_PROBLEMS } from '../scenarioMap'

const MODEL = 'vendor/secret-model-name-7'
const T0 = Math.floor(Date.now() / 1000)

const SCENARIO = {
  name: 'Checkout memory leak',
  narrative: 'After the 3 pm release the checkout service keeps memory it should free.',
  service: 'orders-api',
  fault_type: 'memory_leak',
  severity: 4,
  onset_seconds: 20,
  ramp: 'gradual',
  symptoms: { metric_multipliers: {}, log_lines: [] },
  expected_root_cause: 'An unbounded cache introduced by the release.',
  plausible_fixes: ['rollback', 'restart'],
  model: MODEL, // the backend never sends this; the page must never show it anyway
}

const RESOLVED = {
  incident: { id: 12, state: 'resolved', created_ts: T0 + 3, resolved_ts: T0 + 40, services: ['orders-api'], type: 'active' },
  alerts: [],
  report: {
    root_cause: 'Memory on orders-api is at 97% of its limit',
    category: 'memory_exhaustion',
    affected_service: 'orders-api',
    confidence: 0.85,
    evidence: [],
    recommended_action_type: 'restart',
  },
  report_source: { source: 'rule_based', created_ts: T0 + 8 },
  summary: '',
  status: 'resolved',
  actions: [{ type: 'restart', target: 'orders-api', status: 'executed', created_ts: T0 + 15 }],
  approvals: [],
  verification: { ts: T0 + 35, passed: true },
  time_to_detect: 3,
  time_to_recovery: 37,
  acknowledged: null,
}

interface Net {
  author: () => Response
  injected: unknown[]
  calls: string[]
}

function installFetch(author: () => Response): Net {
  const net: Net = { author, injected: [], calls: [] }
  let afterInject = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      net.calls.push(`${method} ${url}`)
      const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      if (url === '/api/sandbox/author') return net.author()
      if (url === '/api/faults' && method === 'POST') {
        net.injected.push(JSON.parse(String(init?.body)))
        afterInject = true
        return ok({ scenario: 'memory_hog', target: 'orders-api', source: 'ai' })
      }
      if (url.startsWith('/api/demo/status')) return ok({ available: true, running: false })
      if (url.startsWith('/api/health')) return ok({ ts: Date.now() / 1000 })
      if (url === '/api/incidents') return ok(afterInject ? [{ id: 12, state: 'resolved', type: 'active' }] : [{ id: 4, state: 'resolved' }])
      if (url === '/api/incidents/12') return ok(RESOLVED)
      if (url === '/api/incidents/12/proof') return ok({ timings: { detect_s: 3, diagnose_s: 5, act_s: 7, recover_s: 22, total_s: 37, manual_baseline_s: 900, saved_s: 863 } })
      return ok({ detail: 'not mocked' }, 404)
    }),
  )
  return net
}

const aiOk = () => new Response(JSON.stringify(SCENARIO), { status: 200 })

function renderPage() {
  return render(
    <MemoryRouter>
      <Create />
    </MemoryRouter>,
  )
}

async function describeProblem(text = 'my checkout leaks memory after the 3 pm release') {
  fireEvent.change(screen.getByTestId('create-text'), { target: { value: text } })
  fireEvent.click(screen.getByTestId('design-btn'))
}

beforeEach(() => {
  auth.signedIn = true
  useStore.setState({ incidents: [] } as never)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Create your own problem: compose', () => {
  it('counts characters, limits to 500 and offers three clickable samples', () => {
    installFetch(aiOk)
    renderPage()
    const box = screen.getByTestId('create-text') as HTMLTextAreaElement
    expect(box.maxLength).toBe(500)
    expect(screen.getByTestId('char-count')).toHaveTextContent('0/500')
    expect(screen.getByTestId('design-btn')).toBeDisabled()
    const samples = screen.getAllByTestId('sample')
    expect(samples).toHaveLength(3)
    fireEvent.click(samples[1])
    expect(box.value).toBe(SAMPLE_PROBLEMS[1])
    expect(screen.getByTestId('char-count')).toHaveTextContent(`${SAMPLE_PROBLEMS[1].length}/500`)
    expect(screen.getByTestId('design-btn')).toBeEnabled()
  })
})

describe('Create your own problem: author -> plan -> confirm -> inject -> compare', () => {
  it('walks the whole flow and records the AI source with a short note', async () => {
    const net = installFetch(aiOk)
    renderPage()
    await describeProblem()

    // the validated scenario card
    const card = await screen.findByTestId('scenario-card')
    expect(card).toHaveTextContent('Checkout memory leak')
    expect(screen.getByTestId('fact-service')).toHaveTextContent('orders-api')
    expect(screen.getByTestId('fact-fault')).toHaveTextContent('Memory leak')
    expect(card).toHaveTextContent('High (4 out of 5)')
    expect(screen.getByTestId('fact-root-cause')).toHaveTextContent('An unbounded cache introduced by the release.')
    expect(card).toHaveTextContent('Roll back the last update')
    expect(card).toHaveTextContent('Designed by AI')

    // exactly what will be done, before anything happens
    expect(screen.getByTestId('plan-card')).toHaveTextContent('Leak memory')
    expect(screen.getByTestId('plan-target')).toHaveTextContent('orders-api')
    expect(screen.queryByTestId('plan-note')).toBeNull()
    expect(net.injected).toHaveLength(0)

    // confirmation first
    fireEvent.click(screen.getByTestId('inject-btn'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('orders-api')
    expect(screen.getByTestId('confirm-plan')).toHaveTextContent('large block of memory')
    expect(net.injected).toHaveLength(0)
    fireEvent.click(screen.getByText('Yes, inject it'))

    await waitFor(() => expect(net.injected).toHaveLength(1))
    const body = net.injected[0] as { scenario: string; target: string; source: string; note: string }
    expect(body).toMatchObject({ scenario: 'memory_hog', target: 'orders-api', source: 'ai' })
    expect(body.note.length).toBeLessThanOrEqual(200)
    expect(body.note).toContain('Checkout memory leak')
    expect(body.note).not.toContain('3 pm release') // the operator's own text is never sent to the audit log

    // live progress with the six-stage pipeline and the links
    expect(await screen.findByTestId('live-card')).toBeInTheDocument()
    expect(document.querySelectorAll('[data-stage]').length).toBe(6)
    const links = await screen.findByTestId('incident-links')
    expect(links.querySelector('a[href="/incidents/12"]')).not.toBeNull()
    expect(links.querySelector('a[href="/incidents/12/proof"]')).not.toBeNull()

    // AI prediction vs what Sentinel found, and recovery against the manual baseline
    const cmp = await screen.findByTestId('comparison-card', {}, { timeout: 4000 })
    expect(screen.getByTestId('compare-ai')).toHaveTextContent('An unbounded cache introduced by the release.')
    expect(screen.getByTestId('compare-sentinel')).toHaveTextContent('Memory on orders-api is at 97% of its limit')
    expect(screen.getByTestId('agreement')).toHaveTextContent('same kind of problem')
    expect(screen.getByTestId('recovery')).toHaveTextContent('Sentinel recovered it in 37 s. A person doing it by hand takes about 15 min.')
    expect(cmp).not.toHaveTextContent(MODEL)
    expect(document.body).not.toHaveTextContent(MODEL)
  })

  it('does not inject when the operator cancels the confirmation', async () => {
    const net = installFetch(aiOk)
    renderPage()
    await describeProblem()
    await screen.findByTestId('scenario-card')
    fireEvent.click(screen.getByTestId('inject-btn'))
    fireEvent.click(screen.getByText('Not now'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(net.injected).toHaveLength(0)
    expect(net.calls.filter((c) => c.includes('/api/faults'))).toHaveLength(0)
  })

  it('shows an honest note when the AI invents a fault the demo cannot inject', async () => {
    installFetch(() => new Response(JSON.stringify({ ...SCENARIO, fault_type: 'disk_full', service: 'postgres' }), { status: 200 }))
    renderPage()
    await describeProblem('the database disk is full')
    await screen.findByTestId('scenario-card')
    expect(screen.getByTestId('plan-note')).toHaveTextContent('closest real fault we can inject: Take the database down')
    expect(screen.getByTestId('plan-target')).toHaveTextContent('postgres')
  })

  it('surfaces a server refusal instead of pretending it worked', async () => {
    const net = installFetch(aiOk)
    const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (u: string, i?: RequestInit) =>
      u === '/api/faults' ? new Response(JSON.stringify({ detail: 'orders-api: container is not labelled sentinel.managed=true' }), { status: 403 }) : base(u, i),
    ))
    renderPage()
    await describeProblem()
    await screen.findByTestId('scenario-card')
    fireEvent.click(screen.getByTestId('inject-btn'))
    fireEvent.click(screen.getByText('Yes, inject it'))
    expect(await screen.findByTestId('inject-error')).toHaveTextContent('not a managed demo container')
    expect(screen.queryByTestId('live-card')).toBeNull()
    expect(net.injected).toHaveLength(0)
  })
})

describe('Create your own problem: friendly failure states', () => {
  it('falls back to basic matching with a visible badge when the sandbox is unavailable', async () => {
    const net = installFetch(() => new Response(JSON.stringify({ error: 'the AI sandbox is not available', fallback: true }), { status: 503 }))
    renderPage()
    await describeProblem('Every page is very slow and the latency is terrible')
    const card = await screen.findByTestId('scenario-card')
    expect(card).toHaveTextContent('AI offline - basic matching used')
    expect(screen.getByTestId('fact-fault')).toHaveTextContent('Slow responses')
    // it can still be injected, and the audit note says basic matching was used
    fireEvent.click(screen.getByTestId('inject-btn'))
    fireEvent.click(screen.getByText('Yes, inject it'))
    await waitFor(() => expect(net.injected).toHaveLength(1))
    expect(net.injected[0]).toMatchObject({ scenario: 'latency', source: 'ai' })
    expect((net.injected[0] as { note: string }).note).toContain('basic matching')
  })

  it('falls back when the network is down', async () => {
    installFetch(() => {
      throw new TypeError('Failed to fetch')
    })
    renderPage()
    await describeProblem('the database is down')
    expect(await screen.findByTestId('scenario-card')).toHaveTextContent('AI offline - basic matching used')
    expect(screen.getByTestId('plan-target')).toHaveTextContent('postgres')
  })

  it('shows the retry time on a 429 and lets the operator use basic matching', async () => {
    installFetch(() => new Response(JSON.stringify({ error: 'too many requests', fallback: true }), { status: 429, headers: { 'Retry-After': '7' } }))
    renderPage()
    await describeProblem('the orders service crashed')
    const note = await screen.findByTestId('rate-limited')
    expect(note).toHaveTextContent('Try again in about 7 seconds')
    expect(screen.getByTestId('design-btn')).toBeDisabled()
    expect(screen.queryByTestId('scenario-card')).toBeNull()
    fireEvent.click(screen.getByTestId('use-basic'))
    const card = await screen.findByTestId('scenario-card')
    expect(card).toHaveTextContent('AI offline - basic matching used')
    expect(screen.getByTestId('fact-fault')).toHaveTextContent('Crash')
  })

  it('tells the operator when the request is declined', async () => {
    installFetch(() => new Response(JSON.stringify({ error: 'invalid request', fallback: true }), { status: 400 }))
    renderPage()
    await describeProblem('some words here')
    expect(await screen.findByTestId('declined')).toHaveTextContent('was not accepted')
    expect(screen.queryByTestId('scenario-card')).toBeNull()
  })
})

describe('Create your own problem: injection is blocked when it is not safe', () => {
  it('disables injection with a reason while incidents are open', async () => {
    useStore.setState({ incidents: [{ id: 3, state: 'investigating' }] } as never)
    const net = installFetch(aiOk)
    renderPage()
    await describeProblem()
    await screen.findByTestId('scenario-card')
    expect(screen.getByTestId('inject-btn')).toBeDisabled()
    expect(screen.getByTestId('inject-why')).toHaveTextContent('One problem is still open')
    fireEvent.click(screen.getByTestId('inject-btn'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(net.injected).toHaveLength(0)
  })

  it('disables injection when signed out', async () => {
    auth.signedIn = false
    installFetch(aiOk)
    renderPage()
    await describeProblem()
    await screen.findByTestId('scenario-card')
    expect(screen.getByTestId('inject-btn')).toBeDisabled()
    expect(screen.getByTestId('inject-why')).toHaveTextContent('Sign in')
  })

  it('disables injection while a demo is running', async () => {
    installFetch(aiOk)
    const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (u: string, i?: RequestInit) =>
      u.startsWith('/api/demo/status') ? new Response(JSON.stringify({ available: true, running: true }), { status: 200 }) : base(u, i),
    ))
    renderPage()
    await describeProblem()
    await screen.findByTestId('scenario-card')
    await waitFor(() => expect(screen.getByTestId('inject-btn')).toBeDisabled())
    expect(screen.getByTestId('inject-why')).toHaveTextContent('already running')
  })
})
