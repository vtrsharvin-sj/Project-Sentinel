import { useStore } from '../store'

const LABEL = { connected: 'Live', reconnecting: 'Reconnecting', disconnected: 'Offline' } as const
const HINT = {
  connected: 'Live: updates arrive instantly.',
  reconnecting: 'Reconnecting: trying to restore live updates.',
  disconnected: 'Offline: showing the latest data we could fetch.',
} as const

export default function ConnectionIndicator() {
  const c = useStore((s) => s.connection)
  return (
    <span className={`chip conn conn-${c}`} title={HINT[c]} role="status" aria-label={HINT[c]} data-testid="connection">
      <span className="dot" aria-hidden="true" />
      <span className="conn-label">{LABEL[c]}</span>
    </span>
  )
}
