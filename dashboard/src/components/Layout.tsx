import { UserButton } from '@clerk/react'
import { NavLink, Outlet } from 'react-router-dom'
import { routes } from '../routes'
import ConnectionIndicator from './ConnectionIndicator'
import EscalationBanner from './EscalationBanner'
import LlmStatusChip from './LlmStatusChip'

export default function Layout() {
  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          <span>Project Sentinel</span>
        </div>
        <div className="topbar-right">
          <LlmStatusChip />
          <ConnectionIndicator />
          <UserButton />
        </div>
      </header>
      <nav className="sidebar" aria-label="Main">
        {routes.map((r) => (
          <NavLink key={r.path} to={`/${r.path}`} className={({ isActive }) => (isActive ? 'nav active' : 'nav')}>
            {r.label}
          </NavLink>
        ))}
      </nav>
      <main className="content">
        <EscalationBanner />
        <Outlet />
      </main>
    </div>
  )
}

