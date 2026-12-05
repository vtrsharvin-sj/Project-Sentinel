import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import { SentinelAgent } from '../engine/agent'
import { getScenario } from '../engine/scenarios'
import type { Scenario } from '../engine/types'
import { nextStep, type NextStepInput } from '../lib/nextStep'
import { DocsPage } from '../pages/Docs'
import { FiguresPage, parseManifest } from '../pages/Figures'
import { HistoryPage } from '../pages/History'
import { LandingPage } from '../pages/Landing'
import { PlaygroundPage } from '../pages/Playground'
import { AiStatusProvider } from '../state/aiStatus'
import { AiBadge } from './Layout'
import { ApprovalCard } from './DecisionPanel'
import { Term } from './Term'

const wrap = (ui: React.ReactNode, mode: 'ai' | 'offline' = 'offline') => render(<MemoryRouter><AiStatusProvider initial={mode}>{ui}</AiStatusProvider></MemoryRouter>)

const base: NextStepInput = { started: false, running: false, finished: false, phase: 'watching', secondsToOnset: 8, outcome: 'running', pendingApproval: null, dryRun: false, aiAsked: false, hasAiAnswer: false, speed: 4 }

describe('"What to do next" always names the next click', () => {
  it('covers the whole life of a run with an action each time', () => {
    expect(nextStep(base).action?.id).toBe('start')
    expect(nextStep({ ...base, started: true }).action?.id).toBe('resume')
    expect(nextStep({ ...base, started: true, running: true }).body).toMatch(/injected in about 8/)
    expect(nextStep({ ...base, started: true, running: true, secondsToOnset: 0 }).title).toMatch(/Problem injected/)
    expect(nextStep({ ...base, started: true, running: true, phase: 'diagnosing' }).action?.id).toBe('ask-ai')
    expect(nextStep({ ...base, started: true, running: true, phase: 'verifying' }).title).toMatch(/checking/)
    expect(nextStep({ ...base, started: true, running: true, phase: 'escalated' }).action?.id).toBe('ask-ai')
    expect(nextStep({ ...base, started: true, running: true, phase: 'escalated', hasAiAnswer: true }).action?.id).toBe('run-ai')
    expect(nextStep({ ...base, started: true, running: true, phase: 'recovered' }).action?.id).toBe('history')
    for (const outcome of ['recovered', 'escalated', 'dry_run', 'undetected', 'stopped'] as const) {
      const s = nextStep({ ...base, started: true, finished: true, outcome })
      expect(s.action).toBeTruthy()
      expect(s.body.length).toBeGreaterThan(20)
    }
  })
})

describe('One-click row', () => {
  it('Playground offers six one-click problems that load and start the run', async () => {
    wrap(<PlaygroundPage />)
    const row = await screen.findByTestId('quick-row')
    const buttons = row.querySelectorAll('button')
    expect(buttons).toHaveLength(6)
    expect(row).toHaveTextContent('Take the database down')
    expect(row).toHaveTextContent('Lab data (generated in your browser)')
    expect(screen.getByRole('region', { name: /what to do next/i })).toHaveTextContent('Press Start')
    fireEvent.click(screen.getByTestId('quick-dependency_down'))
    await waitFor(() => expect(screen.getByRole('region', { name: /what to do next/i })).not.toHaveTextContent('Press Start'))
    expect(screen.getByTestId('quick-dependency_down').className).toContain('active')
    // the existing picker is untouched
    expect(screen.getAllByRole('radio').length).toBeGreaterThanOrEqual(11)
  })

  it('Landing links each one-click problem to an auto-starting playground', () => {
    wrap(<LandingPage />)
    const links = Array.from(screen.getByTestId('landing-quick').querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(links).toHaveLength(6)
    expect(links).toContain('/playground?scenario=bad_deploy&autostart=1')
  })
})

describe('Landing', () => {
  it('shows the hero and the three steps', () => {
    wrap(<LandingPage />)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Break it. Watch it heal.')
    expect(screen.getByRole('heading', { name: /three steps/i })).toBeInTheDocument()
    expect(screen.getByText('Break something')).toBeInTheDocument()
    expect(screen.getByText('Watch Sentinel work')).toBeInTheDocument()
    expect(screen.getByText('Inspect and compare')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /try it now/i })).toHaveAttribute('href', '/playground')
  })
})

describe('Term', () => {
  it('gives jargon a plain-English definition for hover, focus and screen readers', () => {
    render(<Term id="blast-radius">blast radius</Term>)
    const el = screen.getByText('blast radius')
    expect(el).toHaveAttribute('data-tip', expect.stringMatching(/other services/))
    expect(el).toHaveAttribute('tabindex', '0')
    expect(el.textContent).toMatch(/Which other services/)
  })
})

describe('AI badge', () => {
  it('shows "Offline mode" when the AI cannot be reached and "AI on" when it can', () => {
    const { unmount } = wrap(<AiBadge />, 'offline')
    expect(screen.getByRole('status')).toHaveTextContent('Offline mode')
    unmount()
    wrap(<AiBadge />, 'ai')
    expect(screen.getByRole('status')).toHaveTextContent('AI on')
  })
})

describe('Approval card', () => {
  it('shows the blast radius and lets the person approve or reject', () => {
    const agent = new SentinelAgent(getScenario('bad_deploy') as Scenario, { seed: 4, config: { approval: 'manual' } })
    let n = 0
    while (!agent.pendingApproval && n++ < 200) agent.tick()
    const onDecide = vi.fn()
    render(<AiStatusProvider initial="offline"><ApprovalCard agent={agent} onDecide={onDecide} /></AiStatusProvider>)
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Approval needed: rollback orders-api')
    expect(screen.getByText(/gateway depends on orders-api/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /approve/i }))
    expect(onDecide).toHaveBeenCalled()
    expect(agent.approvals[0].status).toBe('approved')
  })

  it('renders nothing when no approval is pending', () => {
    const agent = new SentinelAgent(getScenario('cpu_hog') as Scenario, { seed: 1 })
    const { container } = render(<ApprovalCard agent={agent} onDecide={() => undefined} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('Playground', () => {
  it('starts with a next-step hint, a scenario picker and an empty decision log; Step moves the clock', async () => {
    wrap(<PlaygroundPage />)
    const hint = await screen.findByRole('region', { name: /what to do next/i })
    expect(hint).toHaveTextContent('Press Start')
    expect(screen.getAllByRole('radio').length).toBeGreaterThanOrEqual(11)
    expect(screen.getByText('Nothing decided yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /ask ai to diagnose/i })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /^step/i }))
    await waitFor(() => expect(screen.getByRole('region', { name: /what to do next/i })).toHaveTextContent('Paused'))
  })

  it('offers the custom-problem box and falls back to the built-in author without a network', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    wrap(<PlaygroundPage />)
    const box = await screen.findByLabelText(/what goes wrong/i)
    fireEvent.change(box, { target: { value: 'the database disk is full' } })
    fireEvent.click(screen.getByRole('button', { name: /create with built-in author/i }))
    await waitFor(() => expect(screen.getByText(/Written by the built-in keyword author/)).toBeInTheDocument())
    expect(screen.getAllByText(/Offline mode/).length).toBeGreaterThan(0)
    vi.unstubAllGlobals()
  })
})

describe('History and Figures', () => {
  it('History shows a helpful empty state', () => {
    wrap(<HistoryPage />)
    expect(screen.getByText('No runs yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /open the playground/i })).toBeInTheDocument()
  })

  it('Figures validates the manifest and shows captions with download buttons', async () => {
    const manifest = {
      generated: 'x',
      figures: [
        { id: 'a', title: 'Recovery', caption: 'Cap A', provenance: 'real', source: 'docs', png: 'figures/a.png', svg: 'figures/a.svg' },
        { id: 'evil', title: 'Evil', caption: 'x', provenance: 'real', source: 's', png: 'https://evil.example/x.png', svg: 'figures/x.svg' },
        { id: 'bad', title: 'No provenance' },
      ],
    }
    expect(parseManifest(manifest)?.figures.map((f) => f.id)).toEqual(['a'])
    expect(parseManifest(null)).toBeNull()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => manifest }))
    wrap(<FiguresPage />)
    expect(await screen.findByText('Cap A')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /PNG/ })).toHaveAttribute('download')
    expect(screen.getByText('Real measurements')).toBeInTheDocument()
    vi.unstubAllGlobals()
  })

  it('Figures explains itself when the files are missing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }))
    wrap(<FiguresPage />)
    expect(await screen.findByText('Figures are not available')).toBeInTheDocument()
    vi.unstubAllGlobals()
  })
})

describe('How it works page: data provenance', () => {
  it('lists the three kinds of data and says the Lab data is generated in the browser', () => {
    wrap(<DocsPage />)
    const table = screen.getByTestId('provenance-table')
    expect(table.textContent).toMatch(/Live server data/)
    expect(table.textContent).toMatch(/Browser playground data/)
    expect(table.textContent).toMatch(/Synthetic evaluation data/)
    expect(table.textContent).toMatch(/generated in your browser/)
  })
})