import { FormEvent, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../api'
import ChatMessage, { ChatEntry } from '../components/ChatMessage'
import { Button, EmptyState, Icons, PageHeader } from '../components/ui'

export const SUGGESTED_QUESTIONS = [
  'Why is orders-api slow?',
  'What changed in the last hour?',
  'Which incidents were auto-resolved?',
]

export default function Copilot() {
  const [entries, setEntries] = useState<ChatEntry[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const nextId = useRef(1)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' })
  }, [entries, busy])

  async function ask(question: string) {
    const q = question.trim()
    if (!q || busy) return
    setInput('')
    setBusy(true)
    setEntries((e) => [...e, { id: nextId.current++, role: 'user', text: q }])
    try {
      const a = await api.copilotAsk(q)
      setEntries((e) => [
        ...e,
        { id: nextId.current++, role: 'assistant', text: String(a?.answer ?? ''), answer: a },
      ])
    } catch (err) {
      const msg =
        err instanceof ApiError && err.status === 503
          ? 'Ask Sentinel is not available right now.'
          : err instanceof Error
            ? err.message
            : 'Request failed'
      setEntries((e) => [...e, { id: nextId.current++, role: 'error', text: msg }])
    } finally {
      setBusy(false)
    }
  }

  function onSubmit(ev: FormEvent) {
    ev.preventDefault()
    void ask(input)
  }

  return (
    <div className="copilot-page">
      <PageHeader
        icon={Icons.Bot}
        title="Ask Sentinel"
        description="Ask a question about your services in plain English and get an answer with links to the evidence."
      />
      <div className="readonly-notice" role="note">
        Read-only assistant. It can look up services, incidents and audit records but cannot take actions.
        To act on an incident, use the approval workflow.
      </div>
      <div className="card chat-panel">
        <div className="chat-history" aria-live="polite">
          {entries.length === 0 && (
            <EmptyState
              icon={Icons.Sparkles}
              title="Ask anything about your services"
              description="Type a question below, or pick one of the examples. Sentinel can look things up but never changes anything."
              compact
            />
          )}
          {entries.map((e) => (
            <ChatMessage key={e.id} entry={e} />
          ))}
          {busy && <div className="muted chat-thinking" role="status">Thinking…</div>}
          <div ref={endRef} />
        </div>
        <div className="chat-suggestions">
          {SUGGESTED_QUESTIONS.map((q) => (
            <button key={q} type="button" className="chip suggestion" disabled={busy} onClick={() => void ask(q)}>
              {q}
            </button>
          ))}
        </div>
        <form className="chat-form" onSubmit={onSubmit}>
          <input
            className="chat-input"
            value={input}
            maxLength={2000}
            placeholder="Ask about services, incidents or recent changes"
            aria-label="Question"
            onChange={(e) => setInput(e.target.value)}
          />
          <Button type="submit" loading={busy} disabled={!input.trim()}>
            Ask
          </Button>
        </form>
      </div>
    </div>
  )
}
