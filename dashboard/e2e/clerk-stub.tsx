// Stand-in for @clerk/react, used only by `vite build --mode e2e` (see vite.config.ts).
// It behaves like a signed-in operator so the browser checks can render the signed-in pages.
import type { ReactNode } from 'react'

export function ClerkProvider({ children }: { children: ReactNode }) {
  return <>{children}</>
}

export function Show({ when, children }: { when: string; children: ReactNode }) {
  return when === 'signed-in' ? <>{children}</> : null
}

export function SignIn() {
  return null
}

export function useAuth() {
  return { getToken: async () => 'e2e-stub-token', isSignedIn: true }
}

export function UserButton() {
  return (
    <div
      aria-label="Account"
      style={{
        width: 28,
        height: 28,
        borderRadius: '50%',
        background: '#6366f1',
        color: '#fff',
        display: 'grid',
        placeItems: 'center',
        fontSize: 12,
        fontWeight: 600,
      }}
    >
      OP
    </div>
  )
}
