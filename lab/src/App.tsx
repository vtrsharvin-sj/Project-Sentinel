import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { Layout } from './components/Layout'
import { DocsPage } from './pages/Docs'
import { FiguresPage } from './pages/Figures'
import { LandingPage } from './pages/Landing'

// The two pages that draw live charts carry the charting library, so they load on demand.
const PlaygroundPage = lazy(() => import('./pages/Playground').then((m) => ({ default: m.PlaygroundPage })))
const HistoryPage = lazy(() => import('./pages/History').then((m) => ({ default: m.HistoryPage })))

const Loading = () => (
  <div className="page" role="status" aria-live="polite">
    <div className="card empty">Loading…</div>
  </div>
)

/** HashRouter (set up in main.tsx) keeps every route working on GitHub Pages without server rewrites. */
export function App() {
  return (
    <Suspense fallback={<Loading />}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<LandingPage />} />
          <Route path="playground" element={<PlaygroundPage />} />
          <Route path="history" element={<HistoryPage />} />
          <Route path="figures" element={<FiguresPage />} />
          <Route path="docs" element={<DocsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  )
}
