import { create } from 'zustand'
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from './icons'

export type ToastKind = 'success' | 'error' | 'info' | 'warning'

export interface ToastItem {
  id: number
  kind: ToastKind
  text: string
}

interface ToastState {
  toasts: ToastItem[]
  push: (kind: ToastKind, text: string, ms?: number) => number
  dismiss: (id: number) => void
  clear: () => void
}

let seq = 1

export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  push: (kind, text, ms) => {
    const id = seq++
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, text }] }))
    const life = ms ?? (kind === 'error' ? 8000 : 5000)
    if (life > 0) setTimeout(() => get().dismiss(id), life)
    return id
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  clear: () => set({ toasts: [] }),
}))

/** Imperative API usable from anywhere: toast.success('Saved'). */
export const toast = {
  success: (text: string, ms?: number) => useToasts.getState().push('success', text, ms),
  error: (text: string, ms?: number) => useToasts.getState().push('error', text, ms),
  info: (text: string, ms?: number) => useToasts.getState().push('info', text, ms),
  warning: (text: string, ms?: number) => useToasts.getState().push('warning', text, ms),
}

const ICONS = { success: CheckCircle2, error: AlertCircle, info: Info, warning: AlertTriangle } as const

/** Mount once near the app root (Layout does this). */
export function ToastViewport() {
  const toasts = useToasts((s) => s.toasts)
  const dismiss = useToasts((s) => s.dismiss)
  return (
    <div className="toasts" aria-live="polite" aria-label="Notifications">
      {toasts.map((t) => {
        const Ico = ICONS[t.kind]
        return (
          <div key={t.id} className={`toast toast-${t.kind}`} role="status">
            <Ico className="toast-icon" size={18} aria-hidden="true" />
            <span className="toast-text">{t.text}</span>
            <button className="toast-close" aria-label="Dismiss notification" onClick={() => dismiss(t.id)}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
