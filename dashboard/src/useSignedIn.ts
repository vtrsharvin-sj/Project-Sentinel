import { useAuth } from '@clerk/react'

/** True while an operator is signed in (the pages sit behind Clerk, so this guards an expired session). */
export function useSignedIn(): boolean {
  return !!useAuth().isSignedIn
}
