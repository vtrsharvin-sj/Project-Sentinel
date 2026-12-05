import { useState } from 'react'
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { RECOMMENDED_SCENARIO } from '../demo'
import { Button, ConfirmDialog, Icons } from './ui'

/** Router state passed to the Demo page so it starts a scenario on arrival. */
export interface DemoAutostartState {
  autostart: string
}

export function TryItDialog({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  return (
    <ConfirmDialog
      title="Try a demo?"
      confirmLabel="Yes, start the demo"
      cancelLabel="Not now"
      onConfirm={onConfirm}
      onCancel={onCancel}
      message={
        <>
          <p>Here is what will happen:</p>
          <ol>
            <li>Sentinel injects a real fault into a live container of the demo application.</li>
            <li>It notices the problem, works out the cause and fixes it while you watch.</li>
            <li>You see how long it took compared with a person.</li>
          </ol>
          <p>
            The fault goes into the demo application only, never into other systems. It takes about 1 minute.
          </p>
        </>
      }
    />
  )
}

/** A button that asks for confirmation, then opens the Demo page and starts the first scenario. */
export default function TryItButton({
  variant,
  size,
  children,
  testId,
}: {
  variant: 'primary' | 'ghost' | 'secondary'
  size?: 'sm' | 'md' | 'lg'
  children: ReactNode
  testId?: string
}) {
  const [open, setOpen] = useState(false)
  const navigate = useNavigate()
  const confirm = () => {
    setOpen(false)
    const state: DemoAutostartState = { autostart: RECOMMENDED_SCENARIO }
    navigate('/demo', { state })
  }
  return (
    <>
      <Button
        variant={variant}
        size={size}
        icon={<Icons.Play size={16} aria-hidden />}
        onClick={() => setOpen(true)}
        data-testid={testId}
      >
        {children}
      </Button>
      {open && <TryItDialog onConfirm={confirm} onCancel={() => setOpen(false)} />}
    </>
  )
}
