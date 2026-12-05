import { Show, SignIn, useAuth } from '@clerk/react'
import { useEffect } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { setTokenProvider } from './api'
import { createAppRealtime, refreshAll } from './realtime'
import Layout from './components/Layout'
import IncidentDetail from './pages/IncidentDetail'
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
        <Route index element={<Navigate to="/overview" replace />} />
        {routes.map((r) => (
          <Route key={r.path} path={r.path} element={<r.element />} />
        ))}
        <Route path="incidents/:id" element={<IncidentDetail />} />
        <Route path="*" element={<Navigate to="/overview" replace />} />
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

