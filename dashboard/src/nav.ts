import type { LucideIcon } from 'lucide-react'
import {
  BookOpen,
  Bot,
  ClipboardCheck,
  Gauge,
  Home,
  Lightbulb,
  Network,
  Play,
  ScrollText,
  Server,
  Siren,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'

export interface NavItem {
  to: string
  label: string
  /** Short plain-language hint shown as a tooltip/title. */
  hint: string
  icon: LucideIcon
  end?: boolean
  /** Show the live count of approvals waiting for a decision. */
  badge?: 'approvals'
}

export interface NavGroup {
  title: string | null
  items: NavItem[]
}

export const navGroups: NavGroup[] = [
  { title: null, items: [{ to: '/', label: 'Home', hint: 'Summary and what to do next', icon: Home, end: true }] },
  {
    title: 'Monitor',
    items: [
      { to: '/overview', label: 'Services', hint: 'Health of every service', icon: Server },
      { to: '/dependency-map', label: 'Dependency map', hint: 'Which services rely on which', icon: Network },
    ],
  },
  {
    title: 'Respond',
    items: [
      { to: '/incidents', label: 'Incidents', hint: 'Problems Sentinel found', icon: Siren },
      { to: '/approvals', label: 'Approvals', hint: 'Fixes waiting for your OK', icon: ClipboardCheck, badge: 'approvals' },
    ],
  },
  {
    title: 'Improve',
    items: [
      { to: '/reliability', label: 'Reliability', hint: 'Scores and reliability goals', icon: Gauge },
      { to: '/insights', label: 'Insights', hint: 'Trends, patterns and cost', icon: Lightbulb },
      { to: '/audit', label: 'Audit log', hint: 'A record of everything Sentinel did', icon: ScrollText },
    ],
  },
  {
    title: 'Try it',
    items: [
      { to: '/demo', label: 'Demo', hint: 'Break something on purpose and watch it get fixed', icon: Play },
      { to: '/create', label: 'Create a problem', hint: 'Describe a failure and let the AI design a test for the live demo', icon: Sparkles },
      { to: '/copilot', label: 'Ask Sentinel', hint: 'Ask questions in plain English', icon: Bot },
      { to: '/control', label: 'Control panel', hint: 'Settings and test faults', icon: SlidersHorizontal },
    ],
  },
  { title: 'Help', items: [{ to: '/guide', label: 'Guide', hint: 'How Sentinel works', icon: BookOpen }] },
]

/** The four destinations pinned in the mobile bottom bar (the fifth button opens the full menu). */
export const bottomNavItems: NavItem[] = [
  navGroups[0].items[0],
  navGroups[1].items[0],
  navGroups[2].items[0],
  navGroups[2].items[1],
]

