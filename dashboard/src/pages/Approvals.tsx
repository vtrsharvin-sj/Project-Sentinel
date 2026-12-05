import ApprovalCard from '../components/ApprovalCard'
import { EmptyState, PageHeader, Icons } from '../components/ui'
import { refreshAll } from '../realtime'
import { useStore } from '../store'
import type { ApprovalItem } from '../incidentApi'

export default function Approvals() {
  const approvals = useStore((s) => s.approvals)
  const pending = approvals.filter((a) => a.status === 'pending')
  const decided = approvals.filter((a) => a.status !== 'pending').slice(0, 10)
  return (
    <div>
      <PageHeader
        icon={Icons.ClipboardCheck}
        title="Approvals"
        description="Sentinel asks before it does anything risky. Review each request and approve or reject it."
      />
      {pending.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={Icons.CheckCircle2}
            title="Nothing is waiting for you"
            description="When Sentinel wants to restart or change something that could affect users, the request will show up here."
            actionLabel="See incidents"
            actionTo="/incidents"
          />
        </div>
      ) : (
        <div className="stack" data-testid="pending-approvals">
          {pending.map((a) => (
            <ApprovalCard key={String(a.id)} approval={a as ApprovalItem} onDecided={() => void refreshAll()} />
          ))}
        </div>
      )}
      {decided.length > 0 && (
        <>
          <h2 className="section-title">Recently decided</h2>
          <div className="stack">
            {decided.map((a) => (
              <ApprovalCard key={String(a.id)} approval={a as ApprovalItem} />
            ))}
          </div>
        </>
      )}
    </div>
  )
}
