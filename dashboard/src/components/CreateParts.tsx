import { Link } from 'react-router-dom'
import { agreementText, categoryAgreement, recoveryLine } from '../createFlow'
import type { IncidentDetailData } from '../incidentApi'
import type { ProofTimings } from '../incidentProof'
import { AI_FAULT_LABEL, FAULT_LABEL, FIX_LABEL, describePlan, severityWord } from '../scenarioMap'
import type { AuthoredScenario, FaultMapping } from '../scenarioMap'
import ComparisonBars from './ComparisonBars'
import { Badge, Card, Icons } from './ui'

/** The validated scenario the AI (or the basic matcher) designed. */
export function ScenarioCard({ scenario, source, guessed }: { scenario: AuthoredScenario; source: 'ai' | 'basic'; guessed?: boolean }) {
  return (
    <Card
      title={scenario.name}
      data-testid="scenario-card"
      actions={
        source === 'ai' ? (
          <Badge tone="info">
            <Icons.Sparkles size={12} aria-hidden /> Designed by AI
          </Badge>
        ) : (
          <Badge tone="warning" title="The AI could not be used, so keywords in your text picked the closest scenario.">
            <Icons.AlertTriangle size={12} aria-hidden /> AI offline - basic matching used
          </Badge>
        )
      }
    >
      <p className="create-narrative">{scenario.narrative}</p>
      {guessed && <p className="muted">No keyword matched, so a generic slowdown was chosen. Mention the service and what breaks for a better match.</p>}
      <dl className="create-facts">
        <dt>Affected service</dt>
        <dd data-testid="fact-service">{scenario.service}</dd>
        <dt>Kind of fault</dt>
        <dd data-testid="fact-fault">{AI_FAULT_LABEL[scenario.fault_type]}</dd>
        <dt>Severity</dt>
        <dd>
          {severityWord(scenario.severity)} ({scenario.severity} out of 5)
        </dd>
        <dt>Expected root cause</dt>
        <dd data-testid="fact-root-cause">{scenario.expected_root_cause}</dd>
        <dt>Plausible fixes</dt>
        <dd>{scenario.plausible_fixes.map((f) => FIX_LABEL[f] ?? f).join(', ')}</dd>
      </dl>
    </Card>
  )
}

/** Exactly what will be done to which container, before anything happens. */
export function PlanCard({ mapping }: { mapping: FaultMapping }) {
  const plan = describePlan(mapping)
  return (
    <Card title="What will happen on the live demo app" data-testid="plan-card">
      <p className="create-plan-head">
        <strong>{FAULT_LABEL[mapping.fault]}</strong> on the <code data-testid="plan-target">{mapping.target}</code> container
      </p>
      {mapping.note && (
        <p className="create-note" role="note" data-testid="plan-note">
          <Icons.Info size={16} aria-hidden /> {mapping.note}
        </p>
      )}
      {mapping.targetNote && (
        <p className="create-note" role="note" data-testid="plan-target-note">
          <Icons.Info size={16} aria-hidden /> {mapping.targetNote}
        </p>
      )}
      <ol className="create-steps">
        {plan.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <p className="muted">
        <Icons.ShieldCheck size={14} aria-hidden /> Only containers marked as managed demo services can be changed. Nothing else on the server is touched, and the change goes into the audit log under your name.
      </p>
    </Card>
  )
}

/** "AI prediction vs what Sentinel found", side by side, plus recovery time against the manual baseline. */
export function ComparisonCard({
  scenario,
  mapping,
  detail,
  timings,
  incidentId,
}: {
  scenario: AuthoredScenario
  mapping: FaultMapping
  detail: IncidentDetailData
  timings: ProofTimings | null
  incidentId: number
}) {
  const report = detail.report
  const resolved = detail.incident.state === 'resolved'
  const agreement = categoryAgreement(mapping.fault, report?.category)
  const ttr = timings?.total_s ?? detail.time_to_recovery ?? null
  const baseline = timings?.manual_baseline_s ?? null
  const source = detail.report_source?.source === 'llm' ? 'AI-analysed' : 'Rule-based'
  return (
    <Card title="AI prediction vs what Sentinel found" data-testid="comparison-card">
      <div className="create-compare">
        <div className="create-side" data-testid="compare-ai">
          <h3>
            <Icons.Sparkles size={16} aria-hidden /> What the AI expected
          </h3>
          <p>{scenario.expected_root_cause}</p>
          <p className="muted">Kind of fault: {AI_FAULT_LABEL[scenario.fault_type]}</p>
        </div>
        <div className="create-side" data-testid="compare-sentinel">
          <h3>
            <Icons.ShieldCheck size={16} aria-hidden /> What Sentinel found
          </h3>
          <p>{report?.root_cause ?? 'Sentinel did not name a root cause.'}</p>
          <p className="muted">
            {report ? `Category: ${report.category.replace(/_/g, ' ')} - ${source}` : 'No diagnosis was recorded.'}
          </p>
        </div>
      </div>
      <p className={`create-agree agree-${agreement}`} data-testid="agreement">
        {agreementText(agreement, mapping.exact)}
      </p>
      {resolved ? (
        <div data-testid="recovery">
          <h3 className="create-subhead">Time to recovery vs doing it by hand</h3>
          <ComparisonBars ttr={ttr} baseline={baseline} />
          <p>{recoveryLine(ttr, baseline)}</p>
        </div>
      ) : (
        <p className="muted">Sentinel did not recover this one on its own, so there is no recovery time to compare.</p>
      )}
      <p className="create-links">
        <Link to={`/incidents/${incidentId}`}>Read the incident story</Link>
        {' · '}
        <Link to={`/incidents/${incidentId}/proof`}>Open the proof page</Link>
      </p>
    </Card>
  )
}
