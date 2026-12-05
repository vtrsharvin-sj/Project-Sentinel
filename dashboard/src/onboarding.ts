import { create } from 'zustand'

export const ONBOARDING_KEY = 'sentinel.onboarding.v1'

export const CHECKLIST = [
  { id: 'signin', label: 'Sign in', to: '/' },
  { id: 'services', label: 'See your services', to: '/overview' },
  { id: 'demo', label: 'Run a demo', to: '/demo' },
  { id: 'approve', label: 'Approve an action', to: '/approvals' },
  { id: 'ask', label: 'Ask Sentinel a question', to: '/copilot' },
] as const

export type ChecklistId = (typeof CHECKLIST)[number]['id']

export interface OnboardingData {
  done: Partial<Record<ChecklistId, true>>
  dismissed: boolean
  tourSeen: boolean
}

const EMPTY: OnboardingData = { done: {}, dismissed: false, tourSeen: false }

export function loadOnboarding(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): OnboardingData {
  try {
    const raw = storage?.getItem(ONBOARDING_KEY)
    if (!raw) return { ...EMPTY, done: {} }
    const p = JSON.parse(raw) as Partial<OnboardingData>
    const done: OnboardingData['done'] = {}
    for (const c of CHECKLIST) if (p.done?.[c.id] === true) done[c.id] = true
    return { done, dismissed: p.dismissed === true, tourSeen: p.tourSeen === true }
  } catch {
    return { ...EMPTY, done: {} }
  }
}

function safeStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

function save(d: OnboardingData): void {
  try {
    safeStorage()?.setItem(ONBOARDING_KEY, JSON.stringify(d))
  } catch {
    /* storage may be blocked; progress then lasts only for this session */
  }
}

interface OnboardingState extends OnboardingData {
  tourOpen: boolean
  markDone: (id: ChecklistId) => void
  dismiss: () => void
  restore: () => void
  startTour: () => void
  endTour: () => void
}

export const useOnboarding = create<OnboardingState>((set, get) => ({
  ...loadOnboarding(),
  tourOpen: false,
  markDone: (id) => {
    if (get().done[id]) return
    const next = { done: { ...get().done, [id]: true as const }, dismissed: get().dismissed, tourSeen: get().tourSeen }
    save(next)
    set(next)
  },
  dismiss: () => {
    const next = { done: get().done, dismissed: true, tourSeen: get().tourSeen }
    save(next)
    set(next)
  },
  restore: () => {
    const next = { done: get().done, dismissed: false, tourSeen: get().tourSeen }
    save(next)
    set(next)
  },
  startTour: () => set({ tourOpen: true }),
  endTour: () => {
    const next = { done: get().done, dismissed: get().dismissed, tourSeen: true }
    save(next)
    set({ ...next, tourOpen: false })
  },
}))
