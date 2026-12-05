import type { ComponentType } from 'react'
import Overview from './pages/Overview'
import Incidents from './pages/Incidents'
import DependencyMap from './pages/DependencyMap'
import Insights from './pages/Insights'
import Audit from './pages/Audit'
import Control from './pages/Control'
import Demo from './pages/Demo'
import Copilot from './pages/Copilot'
import Reliability from './pages/Reliability'
import Approvals from './pages/Approvals'
import Guide from './pages/Guide'
import Create from './pages/Create'

export interface RouteDef {
  path: string
  label: string
  element: ComponentType
}

/** Routes below the shell. Home lives at the index route '/' (see App.tsx). */
export const routes: RouteDef[] = [
  { path: 'overview', label: 'Services', element: Overview },
  { path: 'dependency-map', label: 'Dependency map', element: DependencyMap },
  { path: 'incidents', label: 'Incidents', element: Incidents },
  { path: 'approvals', label: 'Approvals', element: Approvals },
  { path: 'reliability', label: 'Reliability', element: Reliability },
  { path: 'insights', label: 'Insights', element: Insights },
  { path: 'audit', label: 'Audit log', element: Audit },
  { path: 'demo', label: 'Demo', element: Demo },
  { path: 'create', label: 'Create a problem', element: Create },
  { path: 'copilot', label: 'Ask Sentinel', element: Copilot },
  { path: 'control', label: 'Control panel', element: Control },
  { path: 'guide', label: 'Guide', element: Guide },
]
