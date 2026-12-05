import { useStore } from '../store'

const LABEL = { connected: 'Live', reconnecting: 'Reconnecting', disconnected: 'Disconnected' } as const

export default function ConnectionIndicator() {
  const c = useStore((s) => s.connection)
  return (
    <span className={`chip conn conn-${c}`} title={`Realtime connection: ${c}`} data-testid="connection">
      <span className="dot" />
      {LABEL[c]}
    </span>
  )
}

