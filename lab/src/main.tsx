import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import { App } from './App'
import { AiStatusProvider } from './state/aiStatus'
import './styles/index.css'

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <HashRouter>
      <AiStatusProvider>
        <App />
      </AiStatusProvider>
    </HashRouter>
  </StrictMode>,
)
