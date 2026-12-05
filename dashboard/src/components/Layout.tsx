import { UserButton } from '@clerk/react'
import { useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { bottomNavItems, navGroups } from '../nav'
import type { NavItem } from '../nav'
import { useHealthSummary, usePendingApprovalCount } from '../health'
import { useTheme } from '../theme'
import ConnectionIndicator from './ConnectionIndicator'
import EscalationBanner from './EscalationBanner'
import LlmStatusChip from './LlmStatusChip'
import TryItButton from './TryIt'
import { Icons, StatusPill, ToastViewport } from './ui'

function HealthPill() {
  const h = useHealthSummary()
  return (
    <Link to="/overview" className="health-pill" aria-label={`System health: ${h.label}`} data-testid="health-pill">
      <StatusPill tone={h.tone} label={h.label} size="lg" />
    </Link>
  )
}

function ThemeToggle() {
  const theme = useTheme((s) => s.theme)
  const toggle = useTheme((s) => s.toggle)
  const next = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      className="icon-btn"
      onClick={toggle}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      data-testid="theme-toggle"
    >
      {theme === 'dark' ? <Icons.Sun size={18} aria-hidden /> : <Icons.Moon size={18} aria-hidden />}
    </button>
  )
}

function CountBadge({ item }: { item: NavItem }) {
  const pending = usePendingApprovalCount()
  if (item.badge !== 'approvals' || pending === 0) return null
  return (
    <span className="nav-count" data-testid="approvals-count" aria-label={`${pending} waiting`}>
      {pending > 99 ? '99+' : pending}
    </span>
  )
}

function SideLink({ item }: { item: NavItem }) {
  const Ico = item.icon
  return (
    <NavLink
      to={item.to}
      end={item.end}
      title={item.hint}
      className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
    >
      <Ico size={18} aria-hidden />
      <span className="nav-label">{item.label}</span>
      <CountBadge item={item} />
    </NavLink>
  )
}

export default function Layout() {
  const [open, setOpen] = useState(false)
  const { pathname } = useLocation()

  useEffect(() => setOpen(false), [pathname])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <div className="shell">
      <a href="#main" className="skip-link">Skip to content</a>
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="icon-btn menu-btn"
            aria-label="Open menu"
            aria-expanded={open}
            aria-controls="sidebar"
            onClick={() => setOpen(true)}
          >
            <Icons.Menu size={20} aria-hidden />
          </button>
          <Link to="/" className="brand" aria-label="Project Sentinel home">
            <span className="brand-mark" aria-hidden="true" />
            <span className="brand-text">Project Sentinel</span>
          </Link>
          <HealthPill />
        </div>
        <div className="topbar-right">
          <span className="topbar-try">
            <TryItButton variant="ghost" size="sm" testId="topbar-try">Try a demo</TryItButton>
          </span>
          <span className="llm-chip-wrap"><LlmStatusChip /></span>
          <ConnectionIndicator />
          <ThemeToggle />
          <div className="user-menu"><UserButton /></div>
        </div>
      </header>

      <div className={`drawer-backdrop${open ? ' open' : ''}`} onClick={() => setOpen(false)} aria-hidden="true" />
      <nav id="sidebar" className={`sidebar${open ? ' open' : ''}`} aria-label="Main">
        {navGroups.map((g) => (
          <div className="nav-group" key={g.title ?? 'top'} role="group" aria-label={g.title ?? 'Home'}>
            {g.title && <div className="nav-group-title">{g.title}</div>}
            {g.items.map((it) => (
              <SideLink key={it.to} item={it} />
            ))}
          </div>
        ))}
      </nav>

      <main className="content" id="main" tabIndex={-1}>
        <div className="content-inner">
          <EscalationBanner />
          <Outlet />
        </div>
      </main>

      <nav className="bottom-nav" aria-label="Quick navigation">
        {bottomNavItems.map((it) => {
          const Ico = it.icon
          return (
            <NavLink key={it.to} to={it.to} end={it.end} className={({ isActive }) => (isActive ? 'active' : '')}>
              <Ico size={20} aria-hidden />
              <span>{it.label}</span>
              <CountBadge item={it} />
            </NavLink>
          )
        })}
        <button type="button" onClick={() => setOpen(true)} aria-label="More pages">
          <Icons.Menu size={20} aria-hidden />
          <span>More</span>
        </button>
      </nav>
      <ToastViewport />
    </div>
  )
}
