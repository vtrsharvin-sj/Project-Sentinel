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

export interface RouteDef {
  path: string
  label: string
  element: ComponentType
}

export const routes: RouteDef[] = [
  { path: 'overview', label: 'Overview', element: Overview },
  { path: 'incidents', label: 'Incidents', element: Incidents },
  { path: 'dependency-map', label: 'Dependency Map', element: DependencyMap },
  { path: 'insights', label: 'Insights', element: Insights },
  { path: 'audit', label: 'Audit', element: Audit },
  { path: 'control', label: 'Control', element: Control },
  { path: 'demo', label: 'Demo', element: Demo },
  { path: 'reliability', label: 'Reliability', element: Reliability },
  { path: 'copilot', label: 'Copilot', element: Copilot },
]

