import { Activity, BookOpen, History, Home, Image, Moon, Play, Shield, Sun, WifiOff, Sparkles, ExternalLink } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { GithubIcon } from './icons'
import { useAiStatus } from '../state/aiStatus'
import { applyTheme, getTheme, type Theme } from '../lib/theme'

export const REPO_URL = 'https://github.com/vtrsharvin-sj/Project-Sentinel'
export const DASHBOARD_URL = 'https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech'

const NAV = [
  { to: '/', label: 'Home', short: 'Home', icon: Home, end: true },
  { to: '/playground', label: 'Playground', short: 'Play', icon: Play },
  { to: '/history', label: 'History', short: 'History', icon: History },
  { to: '/figures', label: 'Figures', short: 'Figures', icon: Image },
  { to: '/docs', label: 'How it works', short: 'Docs', icon: BookOpen },
] as const

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => getTheme())
  useEffect(() => applyTheme(theme), [theme])
  const next: Theme = theme === 'dark' ? 'light' : 'dark'
  return (
    <button type="button" className="icon-btn" onClick={() => setTheme(next)} aria-label={`Switch to ${next} theme`} title={`Switch to ${next} theme`}>
      {theme === 'dark' ? <Sun size={18} aria-hidden /> : <Moon size={18} aria-hidden />}
    </button>
  )
}

/** Shows whether the AI service answers. In offline mode every AI feature uses the built-in engine. */
export function AiBadge() {
  const { mode, reason, recheck } = useAiStatus()
  if (mode === 'checking') {
    return (
      <span className="badge" role="status" aria-live="polite">
        <Activity size={13} aria-hidden /> <span className="badge-long">Checking AI</span>
      </span>
    )
  }
  if (mode === 'ai') {
    return (
      <span className="badge ai" role="status" title="The AI service answers. AI features are on.">
        <Sparkles size={13} aria-hidden /> AI on
      </span>
    )
  }
  return (
    <button type="button" className="badge warn" role="status" onClick={recheck} title={`${reason ?? 'The AI service is not reachable.'} Everything still works with the built-in engine. Click to check again.`} style={{ cursor: 'pointer' }}>
      <WifiOff size={13} aria-hidden /> Offline mode
    </button>
  )
}

export function Brand() {
  return (
    <NavLink to="/" className="brand" aria-label="Sentinel Lab home">
      <span className="brand-mark" aria-hidden>
        <Shield size={15} />
      </span>
      <span>
        Sentinel <small>Lab</small>
      </span>
    </NavLink>
  )
}

export function Footer(): ReactNode {
  return (
    <footer className="footer">
      <div className="footer-inner">
        <div>
          <strong>Sentinel Lab</strong> is an interactive in-browser playground. Lab data is generated in your browser and no real servers are touched.
          <div className="small">Part of Project Sentinel, built for HackHere TRIVORA 2026.</div>
        </div>
        <nav className="footer-links" aria-label="Footer">
          <a href={REPO_URL} target="_blank" rel="noreferrer">
            <span style={{ verticalAlign: '-2px', display: 'inline-block' }}><GithubIcon size={14} /></span> GitHub repository
          </a>
          <a href={DASHBOARD_URL} target="_blank" rel="noreferrer">
            Live dashboard <ExternalLink size={12} aria-hidden />
          </a>
          <NavLink to="/docs">How it works</NavLink>
        </nav>
      </div>
    </footer>
  )
}

export function Layout() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo?.(0, 0)
  }, [pathname])
  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <Brand />
        <nav className="nav-links" aria-label="Main">
          {NAV.map(({ to, label, icon: Icon, ...rest }) => (
            <NavLink key={to} to={to} end={'end' in rest} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
              <Icon size={16} aria-hidden /> {label}
            </NavLink>
          ))}
        </nav>
        <div className="topbar-right">
          <AiBadge />
          <a className="icon-btn" href={REPO_URL} target="_blank" rel="noreferrer" aria-label="GitHub repository (opens in a new tab)" title="GitHub repository">
            <GithubIcon size={18} />
          </a>
          <ThemeToggle />
        </div>
      </header>
      <main id="main" className="main" tabIndex={-1}>
        <Outlet />
      </main>
      <Footer />
      <nav className="bottom-nav" aria-label="Main (mobile)">
        {NAV.map(({ to, short, icon: Icon, ...rest }) => (
          <NavLink key={to} to={to} end={'end' in rest} className={({ isActive }) => (isActive ? 'active' : '')}>
            <Icon size={18} aria-hidden />
            <span>{short}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  )
}
