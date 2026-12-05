import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button, ConfirmDialog, EmptyState, PageHeader, StatusPill, ToastViewport, Tooltip, toast, useToasts } from '.'

afterEach(() => {
  cleanup()
  useToasts.getState().clear()
  vi.useRealTimers()
})

describe('Button', () => {
  it('blocks clicks and sets aria-busy while loading', () => {
    const onClick = vi.fn()
    render(<Button loading onClick={onClick}>Save</Button>)
    const b = screen.getByRole('button', { name: 'Save' })
    expect(b).toBeDisabled()
    expect(b).toHaveAttribute('aria-busy', 'true')
    fireEvent.click(b)
    expect(onClick).not.toHaveBeenCalled()
  })
  it('maps variants to classes', () => {
    render(<Button variant="danger">Delete</Button>)
    expect(screen.getByRole('button')).toHaveClass('btn', 'danger')
  })
})

describe('ConfirmDialog', () => {
  it('confirms, and cancels with Escape', () => {
    const ok = vi.fn()
    const no = vi.fn()
    render(<ConfirmDialog title="Sure?" message="Really?" onConfirm={ok} onCancel={no} />)
    expect(screen.getByRole('alertdialog', { name: 'Sure?' })).toBeInTheDocument()
    fireEvent.click(screen.getByText('Confirm'))
    expect(ok).toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(no).toHaveBeenCalled()
  })
})

describe('toasts', () => {
  it('shows a toast and auto-dismisses it', () => {
    vi.useFakeTimers()
    render(<ToastViewport />)
    act(() => {
      toast.success('Saved!')
    })
    expect(screen.getByText('Saved!')).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(6000)
    })
    expect(screen.queryByText('Saved!')).toBeNull()
  })
  it('can be dismissed manually', () => {
    render(<ToastViewport />)
    act(() => {
      toast.error('Nope', 0)
    })
    fireEvent.click(screen.getByLabelText('Dismiss notification'))
    expect(screen.queryByText('Nope')).toBeNull()
  })
})

describe('EmptyState, PageHeader, Tooltip, StatusPill', () => {
  it('renders an explanation and a primary action', () => {
    const go = vi.fn()
    render(<EmptyState title="Nothing yet" description="Plain words" actionLabel="Do it" onAction={go} />)
    expect(screen.getByText('Plain words')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Do it' }))
    expect(go).toHaveBeenCalled()
  })
  it('renders a link action', () => {
    render(
      <MemoryRouter>
        <EmptyState title="x" actionLabel="Go" actionTo="/demo" />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'Go' })).toHaveAttribute('href', '/demo')
  })
  it('PageHeader shows a heading and one-sentence description', () => {
    render(<PageHeader title="Services" description="What this page is." />)
    expect(screen.getByRole('heading', { level: 1, name: 'Services' })).toBeInTheDocument()
    expect(screen.getByText('What this page is.')).toBeInTheDocument()
  })
  it('Tooltip links the trigger to its description', () => {
    render(<Tooltip term text="Mean time to recover">MTTR</Tooltip>)
    const tip = screen.getByRole('tooltip')
    expect(screen.getByText('MTTR')).toHaveAttribute('aria-describedby', tip.id)
  })
  it('StatusPill pairs colour with a text label', () => {
    render(<StatusPill status="down" />)
    expect(screen.getByText('down').closest('.ui-badge')).toHaveClass('tone-critical')
  })
})
