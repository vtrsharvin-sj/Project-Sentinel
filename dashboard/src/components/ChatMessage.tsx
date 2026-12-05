import { Link } from 'react-router-dom'

export interface CopilotAnswer {
  answer: string
  citations?: string[]
  tools_used?: string[]
  source?: 'llm' | 'fallback' | string
  note?: string | null
  declined?: boolean
}

export interface ChatEntry {
  id: number
  role: 'user' | 'assistant' | 'error'
  text: string
  answer?: CopilotAnswer
}

/** Map a citation id to a dashboard link, or null when it has no page. */
export function citationLink(id: string): string | null {
  const m = /^(incident|audit|service):(.+)$/i.exec(id)
  if (!m) return null
  const kind = m[1].toLowerCase()
  const ref = encodeURIComponent(m[2])
  if (kind === 'incident') return `/incidents?id=${ref}`
  if (kind === 'audit') return `/audit?id=${ref}`
  return null
}

export default function ChatMessage({ entry }: { entry: ChatEntry }) {
  if (entry.role === 'user') {
    return (
      <div className="chat-msg chat-user">
        <div className="chat-bubble">{entry.text}</div>
      </div>
    )
  }
  if (entry.role === 'error') {
    return (
      <div className="chat-msg">
        <div className="chat-bubble chat-error" role="alert">
          {entry.text}
        </div>
      </div>
    )
  }
  const a = entry.answer
  const declined = !!a?.declined
  return (
    <div className="chat-msg">
      <div className={`chat-bubble${declined ? ' chat-declined' : ''}`}>
        {declined && (
          <div className="chat-decline-head">
            Request declined. Copilot cannot take actions.{' '}
            <Link to="/incidents">Go to approvals</Link>
          </div>
        )}
        <div className="chat-text">{entry.text}</div>
        {a?.note && !declined && <div className="muted chat-note">{a.note}</div>}
        <div className="chat-meta">
          {a?.source && (
            <span className={`chip ${a.source === 'llm' ? 'llm-on' : 'llm-rules'}`} data-testid="source-chip">
              {a.source === 'llm' ? 'AI answer' : 'Fallback summary'}
            </span>
          )}
          {(a?.citations ?? []).map((c) => {
            const to = citationLink(c)
            return to ? (
              <Link key={c} to={to} className="chip cite-chip">
                {c}
              </Link>
            ) : (
              <span key={c} className="chip cite-chip">
                {c}
              </span>
            )
          })}
        </div>
      </div>
    </div>
  )
}
