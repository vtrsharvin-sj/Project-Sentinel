import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { fetchStatus } from '../ai/client'

/**
 * Whether the AI proxy is reachable. "Offline mode" is shown whenever it is not, or when a call
 * just failed. The Lab always keeps working: every AI feature has a built-in fallback.
 */
export type AiMode = 'checking' | 'ai' | 'offline'

interface AiStatus {
  mode: AiMode
  reason: string | null
  markOffline: (reason: string) => void
  markOnline: () => void
  recheck: () => void
}

const Ctx = createContext<AiStatus>({ mode: 'offline', reason: null, markOffline: () => undefined, markOnline: () => undefined, recheck: () => undefined })

export function AiStatusProvider({ children, initial }: { children: ReactNode; initial?: AiMode }) {
  const [mode, setMode] = useState<AiMode>(initial ?? 'checking')
  const [reason, setReason] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (initial) return
    let alive = true
    fetchStatus().then((s) => {
      if (!alive) return
      setMode(s.available ? 'ai' : 'offline')
      setReason(s.available ? null : 'The AI service is not available right now.')
    })
    return () => {
      alive = false
    }
  }, [initial, nonce])

  const markOffline = useCallback((r: string) => {
    setMode('offline')
    setReason(r)
  }, [])
  const markOnline = useCallback(() => {
    setMode('ai')
    setReason(null)
  }, [])
  const recheck = useCallback(() => {
    setMode('checking')
    setNonce((n) => n + 1)
  }, [])
  const value = useMemo(() => ({ mode, reason, markOffline, markOnline, recheck }), [mode, reason, markOffline, markOnline, recheck])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export const useAiStatus = (): AiStatus => useContext(Ctx)
