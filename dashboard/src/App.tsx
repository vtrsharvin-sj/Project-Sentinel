import { Show, SignIn, useAuth } from '@clerk/react'
import { useEffect } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { setTokenProvider } from './api'
import { createAppRealtime, refreshAll } from './realtime'
import Layout from './components/Layout'
import Home from './pages/Home'
import IncidentDetail from './pages/IncidentDetail'
import IncidentProof from './pages/IncidentProof'
import { routes } from './routes'

function Authenticated() {
  const { getToken } = useAuth()

  useEffect(() => {
    // Core 3: getToken() throws ClerkOfflineError when offline; treat that as "no token".
    setTokenProvider(async () => {
      try {
        return await getToken()
      } catch {
        return null
      }
    })
    void refreshAll()
    const rt = createAppRealtime()
    rt.start()
    return () => rt.stop()
  }, [getToken])

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        {routes.map((r) => (
          <Route key={r.path} path={r.path} element={<r.element />} />
        ))}
        <Route path="map" element={<Navigate to="/dependency-map" replace />} />
        <Route path="incidents/:id" element={<IncidentDetail />} />
        <Route path="incidents/:id/proof" element={<IncidentProof />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}

export default function App() {
  return (
    <>
      <Show when="signed-in">
        <Authenticated />
      </Show>
      <Show when="signed-out">
        <div className="center-screen signin">
          <div className="signin-hero">
            <div className="brand-mark large" />
            <h1>Project Sentinel</h1>
            <p className="muted">Autonomous incident detection, diagnosis and recovery for your services.</p>
          </div>
          <SignIn routing="hash" />
        </div>
      </Show>
    </>
  )
}


