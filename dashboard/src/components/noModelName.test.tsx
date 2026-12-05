import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { withoutModel } from './AuditTable'
import { SourceChip } from './IncidentParts'
import LlmStatusChip from './LlmStatusChip'
import { useStore } from '../store'

const MODEL = 'vendor/secret-model-1b'

describe('the model identifier is never shown', () => {
  it('SourceChip says AI-analysed for LLM reports', () => {
    const { container } = render(<SourceChip source="llm" />)
    expect(container).toHaveTextContent('AI-analysed')
    expect(container).not.toHaveTextContent(MODEL)
    render(<SourceChip source="rule_based" />)
    expect(screen.getByText('Rule-based')).toBeInTheDocument()
  })

  it('LlmStatusChip shows "AI on" without a model, even if the server sends one', () => {
    useStore.setState({
      config: { llm_enabled: true, llm_available: true, llm_model: MODEL },
      health: { llm: 'ok', llm_model: MODEL },
    } as never)
    render(<LlmStatusChip />)
    const chip = screen.getByTestId('llm-chip')
    expect(chip).toHaveTextContent('AI on')
    expect(chip.getAttribute('aria-label')).not.toContain(MODEL)
  })

  it('withoutModel drops model keys at any depth', () => {
    const out = withoutModel({ model: MODEL, outcome: 'ok', nested: [{ model: MODEL, latency_ms: 3 }] })
    expect(JSON.stringify(out)).not.toContain(MODEL)
    expect(out).toEqual({ outcome: 'ok', nested: [{ latency_ms: 3 }] })
  })
})
