import { FormEvent, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../api'
import ChatMessage, { ChatEntry } from '../components/ChatMessage'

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
          ? 'The Copilot is not available right now.'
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
      <h2 className="page-title">Copilot</h2>
      <div className="readonly-notice" role="note">
        Read-only assistant. It can look up services, incidents and audit records but cannot take actions.
        To act on an incident, use the approval workflow.
      </div>
      <div className="card chat-panel">
        <div className="chat-history" aria-live="polite">
          {entries.length === 0 && (
            <div className="muted chat-empty">Ask a question about your services, or pick one below.</div>
          )}
          {entries.map((e) => (
            <ChatMessage key={e.id} entry={e} />
          ))}
          {busy && <div className="muted chat-thinking">Thinking…</div>}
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
          <button className="btn" type="submit" disabled={busy || !input.trim()}>
            Ask
          </button>
        </form>
      </div>
    </div>
  )
}
