import { useStore } from '../store'
import Tooltip from './ui/Tooltip'

export default function LlmStatusChip() {
  const config = useStore((s) => s.config)
  const health = useStore((s) => s.health)
  const enabled = config.llm_enabled !== false
  const available = config.llm_available ?? health.llm === 'ok'
  const state = !enabled ? 'off' : available ? 'on' : 'rules'
  const label = state === 'on' ? 'AI on' : state === 'off' ? 'AI off' : 'Basic mode'
  const model = config.llm_model ?? health.llm_model
  const explain =
    state === 'on'
      ? `The AI language model (LLM) is helping explain problems${model ? `. Model: ${model}` : ''}.`
      : state === 'off'
        ? 'The AI language model (LLM) is turned off. Sentinel uses fixed rules only.'
        : 'The AI language model (LLM) is unreachable, so Sentinel is using built-in rules (rule-based mode).'
  return (
    <Tooltip text={explain} below>
      <span className={`chip llm llm-${state}`} tabIndex={0} aria-label={`${label}. ${explain}`} data-testid="llm-chip">
        {label}
      </span>
    </Tooltip>
  )
}
