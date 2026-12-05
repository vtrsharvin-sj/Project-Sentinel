import { useStore } from '../store'

export default function LlmStatusChip() {
  const config = useStore((s) => s.config)
  const health = useStore((s) => s.health)
  const enabled = config.llm_enabled !== false
  const available = config.llm_available ?? health.llm === 'ok'
  const state = !enabled ? 'off' : available ? 'on' : 'rules'
  const label = state === 'on' ? 'LLM online' : state === 'off' ? 'LLM off' : 'Rule-based'
  const model = config.llm_model ?? health.llm_model
  return (
    <span className={`chip llm llm-${state}`} title={model ? `Model: ${model}` : 'LLM status'} data-testid="llm-chip">
      {label}
    </span>
  )
}

