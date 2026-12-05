import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { ClerkProvider } from '@clerk/react'
import App from './App'
import { initTheme } from './theme'
import './styles/index.css'

initTheme()

const publishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {publishableKey ? (
      <ClerkProvider publishableKey={publishableKey} afterSignOutUrl="/">
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ClerkProvider>
    ) : (
      <div className="center-screen">
        <div className="card">
          <h1>Project Sentinel</h1>
          <p className="muted">
            VITE_CLERK_PUBLISHABLE_KEY is not set. Add it to the .env file in the repository root and restart.
          </p>
        </div>
      </div>
    )}
  </React.StrictMode>,
)


