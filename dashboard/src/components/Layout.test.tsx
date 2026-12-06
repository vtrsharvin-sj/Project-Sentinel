import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@clerk/react', () => ({ UserButton: () => <div data-testid="user-button" /> }))

import { summarizeHealth } from '../health'
import { useStore } from '../store'
import type { Service } from '../types'
import { THEME_KEY, useTheme } from '../theme'
import Layout from './Layout'

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<div>home page</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  localStorage.clear()
  useStore.setState({ services: [], incidents: [], approvals: [], acknowledged: {} })
})
afterEach(cleanup)

describe('summarizeHealth', () => {
  it('says all healthy when nothing is wrong', () => {
    expect(summarizeHealth([{ name: 'a', status: 'healthy' }], []).label).toBe('All systems healthy')
  })
  it('ignores a spent error budget on healthy services', () => {
    const svc: Service[] = [{ name: 'gateway', status: 'healthy', error_budget: { error_budget_remaining_pct: 0, error_budget_status: 'exhausted' } }]
    const s = summarizeHealth(svc, [])
    expect(s.label).toBe('All systems healthy')
    expect(s.issues).toBe(0)
  })
  it('counts issues in plain English', () => {
    const s = summarizeHealth(
      [
        { name: 'a', status: 'down' },
        { name: 'b', status: 'degraded' },
        { name: 'c', status: 'healthy' },
      ],
      [],
    )
    expect(s.label).toBe('2 issues need attention')
    expect(s.tone).toBe('critical')
    expect(summarizeHealth([{ name: 'a', status: 'degraded' }], []).label).toBe('1 issue needs attention')
  })
  it('reports no data before services load', () => {
    expect(summarizeHealth([], []).noData).toBe(true)
  })
})

describe('Layout', () => {
  it('groups navigation with plain-language labels', () => {
    renderLayout()
    const nav = screen.getByRole('navigation', { name: 'Main' })
    for (const g of ['Monitor', 'Respond', 'Improve', 'Try it', 'Help']) {
      expect(nav).toHaveTextContent(g)
    }
    for (const l of ['Home', 'Services', 'Dependency map', 'Incidents', 'Approvals', 'Reliability', 'Insights', 'Audit log', 'Demo', 'Create a problem', 'Ask Sentinel', 'Control panel', 'Guide']) {
      expect(nav).toHaveTextContent(l)
    }
  })

  it('shows the health pill and a live approvals count', () => {
    useStore.setState({
      services: [{ name: 'a', status: 'down' }],
      approvals: [{ id: 1, status: 'pending' }, { id: 2, status: 'approved' }],
    })
    renderLayout()
    expect(screen.getByTestId('health-pill')).toHaveTextContent('1 issue needs attention')
    expect(screen.getAllByTestId('approvals-count')[0]).toHaveTextContent('1')
    act(() => useStore.setState({ approvals: [] }))
    expect(screen.queryByTestId('approvals-count')).toBeNull()
  })

  it('toggles and persists the theme', () => {
    useTheme.setState({ theme: 'light' })
    renderLayout()
    fireEvent.click(screen.getByTestId('theme-toggle'))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(localStorage.getItem(THEME_KEY)).toBe('dark')
    fireEvent.click(screen.getByTestId('theme-toggle'))
    expect(localStorage.getItem(THEME_KEY)).toBe('light')
  })

  it('opens the mobile drawer from the menu button', () => {
    renderLayout()
    fireEvent.click(screen.getByLabelText('Open menu'))
    expect(document.getElementById('sidebar')).toHaveClass('open')
  })
})
