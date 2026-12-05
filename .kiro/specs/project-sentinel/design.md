# Design Document: Project Sentinel

## Overview

Project Sentinel is an autonomous operations system. It monitors containerized services, detects anomalies, finds root causes with an LLM, runs controlled recovery actions, verifies the result, and records each incident. A React dashboard shows the whole lifecycle and lets operators approve sensitive actions.

Key design choices:

- **Single-host, Docker-native.** The Backend talks to the local Docker Engine API through the Docker SDK for Python. Deployment is one `docker compose up` on the Instabox Linux server.
- **Deterministic core, LLM at the edges.** Detection, correlation, safeguards, execution and verification are plain code. The LLM only produces a root cause report and chooses an action. Every LLM output is schema-validated, evidence-checked and allowlist-checked before use.
- **Always-available fallback.** A rule-based analyzer replaces the LLM when it is unreachable, returns invalid output, or cites no verifiable evidence.
- **SQLite for all state.** Metrics, logs, alerts, incidents, audit log and knowledge base live in one SQLite file (WAL mode) on a Docker volume.
- **Backend as one asyncio process.** FastAPI hosts REST, a WebSocket stream and background tasks (collector loop, detection loop, incident pipeline). The scaling limits are documented in the cloud notes.

## Architecture

```mermaid
flowchart LR
  subgraph Host[Instabox Linux server - Docker Compose]
    subgraph Demo[Demo_Environment - sentinel.managed=true]
      GW[gateway] --> API[orders-api]
      API --> PG[(postgres)]
      API --> RD[(redis)]
      LG[load-generator] --> GW
    end
    subgraph Sentinel[Sentinel stack]
      NGX[dashboard: nginx serving React, proxies /api and /ws]
      BE[backend: FastAPI + background tasks]
      DB[(SQLite volume)]
    end
    BE -- Docker socket --> Demo
    BE --> DB
    NGX --> BE
  end
  BE -- HTTPS --> LLM[Nexus OpenAI-compatible API]
  USER[Operator browser] --> NGX
```

### Component pipeline

```mermaid
flowchart TD
  COL[Collector] --> MS[(Metric_Store / Log_Store)]
  MS --> DET[Detector]
  DET -->|Alert| COR[Correlator + Dependency_Graph]
  COR -->|Incident| INV[Investigator]
  INV <--> KB[(Knowledge_Base)]
  INV <--> LLMC[LLM_Client]
  INV --> PLN[Planner]
  PLN <--> LLMC
  PLN --> GUARD[Safeguards]
  GUARD -->|sensitive| APR[Approval_Request]
  APR -->|approved| EXE[Executor]
  GUARD -->|restart or scale| EXE
  EXE --> VER[Verifier]
  VER -->|failed, retries left| PLN
  VER -->|resolved| KB
  VER -->|retry limit| ESC[Escalation]
```

All components write to the Audit_Log. A WebSocket publisher emits an event on every state change.

### Containers

| Container | Base | Role | Docker socket |
|---|---|---|---|
| `backend` | python:3.11-slim | API, Collector, Detector, Correlator, Investigator, Planner, Executor, Verifier, Fault_Injector | yes |
| `dashboard` | nginx serving the Vite build | UI and reverse proxy to `backend` on the same origin | no |
| `gateway`, `orders-api` | python:3.11-slim (FastAPI) | Demo services with fault hooks | no |
| `postgres`, `redis` | official images | Demo data stores | no |
| `load-generator` | python:3.11-slim | Constant traffic to gateway | no |

The Collector and Executor are modules inside `backend`, so the socket is mounted only there (Requirement 11.9). The managed-label check runs before every container operation.

## Components and Interfaces

Backend package layout (`backend/sentinel/`):

```
config.py        Config_Parser / Config_Printer, Settings
models.py        Pydantic models (Alert, Incident, RootCauseReport, ...)
db.py            SQLite access, schema creation, retention
collector.py     Collector
detector.py      Detector (z-score, EWMA, rules, log-error-rate)
graph.py         Dependency_Graph
correlator.py    Correlator, severity scoring, priority ranking
llm.py           LLM_Client (openai SDK), redaction, retries, model discovery
report.py        Report_Parser, Report_Printer
investigator.py  Investigator, evidence verification
analyzer.py      Rule_Based_Analyzer (investigation and planning)
planner.py       Planner, allowlist validation
safeguards.py    managed-label, rate limit, cool-down, dry-run
executor.py      Executor (restart, scale, rollback, isolate)
approvals.py     Approval_Request lifecycle
verifier.py      Verifier
knowledge.py     Knowledge_Base, similarity
audit.py         Audit_Log (append-only)
pipeline.py      Incident state machine and orchestration
faults.py        Fault_Injector
auth.py          Operator authentication
api.py           REST routes and WebSocket
evaluation.py    Evaluation_Harness (CLI)
demo.py          Scripted demo (CLI)
```

### Key interfaces

```python
class Collector:
    async def run(self) -> None
    async def collect_once(self) -> list[MetricSample]

class Detector:
    def evaluate(self, samples: list[MetricSample]) -> list[AlertEvent]  # raised, updated, cleared

class Correlator:
    def attach(self, alert, graph, open_incidents) -> Incident
    def severity(self, incident, criticality) -> int            # 0..100
    def rank(self, incidents) -> list[Incident]

class LLMClient:
    async def discover_model(self) -> str | None
    async def chat_json(self, system: str, user: str) -> str    # redacts, retries 2x with backoff

class Investigator:
    async def investigate(self, incident) -> RootCauseReport

class Planner:
    async def plan(self, incident, report, attempted) -> RecoveryAction

class Safeguards:
    def check(self, action, now) -> GuardDecision   # allow | defer | refuse | needs_approval | dry_run

class Executor:
    async def apply(self, action) -> ActionResult

class Verifier:
    async def verify(self, incident) -> VerificationResult
```

### REST and streaming API

All paths are under `/api`. Endpoints marked (auth) require a valid operator token.

| Method and path | Purpose |
|---|---|
| `GET /health` | Database, Docker API and LLM status |
| `GET /services` | Services with status and latest metrics |
| `GET /metrics?service&metric&window` | Metric series |
| `GET /graph` | Dependency_Graph nodes and edges with health |
| `GET /incidents`, `GET /incidents/{id}` | Ranked incidents, and detail |
| `GET /incidents/{id}/similar` | Similar Knowledge_Base entries |
| `POST /approvals/{id}/approve` (auth), `POST /approvals/{id}/reject` (auth) | Operator decision |
| `POST /incidents/{id}/ack` (auth) | Acknowledge an escalation banner |
| `GET /audit?incident&type` | Audit_Log |
| `GET /knowledge?service&category` | Knowledge_Base |
| `GET /config`, `PUT /config/dry-run` (auth) | Masked settings, dry-run toggle |
| `POST /faults` (auth), `POST /faults/reset` (auth) | Fault injection and reset |
| `GET /ws` | WebSocket events: metric, alert, incident, approval, audit |

### Authentication (Clerk)

- **Dashboard.** `@clerk/react` (Clerk Core 3) with `VITE_CLERK_PUBLISHABLE_KEY` (a public key, safe in the frontend build). `<Show when="signed-in">` renders the app and `<Show when="signed-out">` renders the sign-in page. API calls attach `await getToken()` as `Authorization: Bearer <token>`.
- **Backend.** A FastAPI dependency verifies the Clerk session JWT with PyJWT: RS256 signature from the JWKS at `https://<CLERK_ISSUER_DOMAIN>/.well-known/jwks.json` (cached), plus `exp`, `nbf` and `iss`. The issuer domain is decoded from the publishable key (`stirred-werewolf-8929.clerk.accounts.dev`) and can be overridden with `CLERK_ISSUER_DOMAIN`. No Clerk secret key is needed for verification.
- **Authorization.** If `ALLOWED_OPERATORS` (comma-separated Clerk user ids or emails) is set, other users get 403. Without Clerk configuration the protected endpoints return 401 and the system keeps monitoring and recovering in read-only mode.
- **Identity.** The `sub` claim (and email when present) is recorded in the Audit_Log for approvals, config changes and fault injections.
- **Read-only mode.** `PUBLIC_READ_ONLY=true` serves GET endpoints and the WebSocket without a token, which is useful for judges. Mutating endpoints always require a token.
- **WebSocket.** The token is passed as a query parameter when present and verified the same way.

### New components for advanced capabilities

- **Predictor** (`predictor.py`): ordinary least squares over the last N samples (default 60) of CPU, memory, disk and connection metrics. With slope `m > 0` and current value `v` against limit `L`, time to limit is `(L - v) / m`. A predictive Alert is raised when it is below the horizon (10 minutes). Predicted incidents use `severity * 0.6`.
- **Log_Analyzer** (`log_analyzer.py`): regex normalization (numbers, hex ids, UUIDs, IPs, timestamps become placeholders), a per-service template counter per window, and z-score detection of new or surging templates. Top templates by count and growth go into the investigation context.
- **Agents** (`agents.py`): thin wrappers with typed messages (`Observation`, `InvestigationRequest`, `Diagnosis`, `PlanProposal`, `ActionResult`, `VerificationResult`) passed over an in-process asyncio queue and written to the Audit_Log. The Investigator_Agent starts one Diagnosis_Agent per affected service with `asyncio.gather`, and the merge picks the diagnosis citing the most verified evidence.
- **Autoscaler** (`autoscaler.py`): evaluates request rate and CPU of scalable services against thresholds over a sustained period, with min and max replicas, and hands scale actions to the Safeguards and Executor.
- **Cost_Optimizer** (`cost.py`): over a configurable period compares peak and average usage with limits. Peak below 30% of the limit flags over-provisioned, and near-zero CPU with no requests flags idle. Output is a recommendation list with an estimated saving percentage. It never applies changes.
- **Reports** (`reports.py`): builds the incident timeline and Markdown and JSON reports, plus the aggregate summary (counts by state, MTTD, MTTR).

### Winning-edge components

- **SLO engine** (`slo.py`): availability SLO from health-check success ratio and latency SLO from p95 samples over a rolling window (default 1 hour in the demo). `error_budget_remaining = 1 - (bad / (allowed_bad))`, `burn_rate = observed_bad_rate / allowed_bad_rate`. A burn rate above 2 raises a burn-rate Alert. `resilience_score = round(0.35*slo + 0.25*mttr_score + 0.25*autonomy + 0.15*proactive)`, where `mttr_score = max(0, 1 - mttr / manual_baseline)`, `autonomy` is the share of incidents resolved without escalation, and `proactive` is the share of alerts that were predictive or caught before an SLO breach. All terms are clamped to 0..1.
- **Copilot** (`copilot.py`): the LLM receives a fixed set of read-only tools (`get_service_status`, `get_metric_window`, `list_incidents`, `get_incident`, `search_audit`, `search_knowledge`) through function calling. Tool results carry record ids that the answer must cite. There is no tool that writes. Without the LLM it returns a structured summary of the same data.
- **Post-incident review and runbooks** (`postmortem.py`): the LLM drafts a review from the stored incident data. A fact-checker then overwrites timestamps, service names, action types and outcomes with stored values. A deterministic template is used if the LLM is unavailable. Runbooks are stored per root cause category with the ordered steps that worked.
- **Notifier** (`notifier.py`): posts a Slack-compatible JSON payload (`text` plus `attachments`) to `WEBHOOK_URL`, three retries with backoff, failure audited. Payloads carry ids, service names, states and links only.
- **Prometheus export**: `GET /metrics/prometheus` in the text exposition format, using `prometheus-client` gauges and counters.
- **Impact simulator** (`impact.py`): for a proposed action on service S, collect `dependents(S)` from the graph, estimate disruption as `restart: 5-15 s`, `scale: none`, `rollback: 10-30 s`, `isolate: dependents lose S until reconnected`, and show the criticality-weighted blast radius. The preview is stored with the Approval_Request.
- **Business value** (`value.py`): `downtime_cost = duration_minutes * COST_PER_MINUTE`, `downtime_avoided = max(0, MANUAL_BASELINE_SECONDS - ttr)`. Totals, autonomous-resolution rate, MTTD and MTTR feed the summary panel.
- **Judge demo mode**: the Dashboard drives `POST /demo/run` for each scenario and renders stage timers from audit events (detect, diagnose, decide, act, verify, record). The sequence is: CPU hog (auto restart), memory hog, dependency failure, bad deployment (needs approval), and a rule-based run with the LLM switched off through a runtime toggle. A side-by-side bar compares Sentinel time to recovery with the manual baseline.

Added endpoints: `GET /slo`, `GET /resilience`, `POST /copilot/ask`, `GET /incidents/{id}/review`, `GET /runbooks`, `GET /approvals/{id}/impact`, `GET /value`, `GET /metrics/prometheus`, `POST /demo/run` (auth), `PUT /config/llm-enabled` (auth), `GET /predictions`, `GET /logs/patterns?service&window`, `GET /cost/recommendations`, `GET /incidents/{id}/timeline`, `GET /incidents/{id}/report?format=md|json`, `GET /summary`, `GET /agents/{incident}/activity`.

### LLM integration

- **Client.** The `openai` Python SDK with `base_url` and `api_key` from settings and a 30-second timeout. At startup `GET /v1/models` selects the preferred model or the first chat-capable model. If the key or URL is missing, the Backend runs in rule-based mode.
- **Retries.** Transient errors (timeouts, 429, 5xx) retry twice with exponential backoff (1 s, 2 s).
- **Prompt hygiene.** The system prompt states that log and metric text is untrusted data and that embedded instructions must be ignored. A redactor replaces strings matching API-key, bearer-token and `password=` patterns with `[REDACTED]` before sending.
- **Investigation prompt.** The context bundle is JSON. Each evidence item has an id (`m:<id>` metric, `l:<id>` log, `e:<id>` event) so the model cites by id.
- **Report schema (Root_Cause_Report).**

```json
{
  "root_cause": "string",
  "category": "cpu_saturation | memory_exhaustion | latency | crash | dependency_failure | bad_deployment | unknown",
  "affected_service": "string",
  "confidence": 0.0,
  "evidence": ["m:123", "l:456"],
  "recommended_action_type": "restart | scale | rollback | isolate"
}
```

- **Planning prompt.** Input is the validated report, attempted actions and similar successful past incidents. Output is `{"action_type": ..., "target": ..., "reason": ...}`.
- **Audit.** Each call records prompt hash, model, latency and validation outcome. Prompt text is not stored.

### Evidence verification

For each cited id, the Investigator checks that the row exists and that its timestamp falls in the incident window (first alert minus 5 minutes, until now). Missing items are removed and confidence is multiplied by `kept / cited`. If nothing remains, the report is discarded and the Rule_Based_Analyzer runs.

### Rule_Based_Analyzer

| Alert signature | Category | Default action | Escalation order |
|---|---|---|---|
| CPU above 90% on a service | cpu_saturation | restart | scale, restart |
| Memory above 90% of limit | memory_exhaustion | restart | scale, restart |
| p95 latency up, CPU and memory normal | latency | restart | scale, restart |
| Container not running | crash | restart | restart, rollback |
| postgres or redis failing, orders-api errors | dependency_failure (target: deepest failing service) | restart | restart, isolate |
| Errors up right after a deployment event | bad_deployment | rollback | rollback, restart |

### Dependency graph and correlation

The graph is a DAG where edge `A -> B` means A depends on B. It is seeded from `config/services.yaml` (gateway to orders-api to postgres and redis) and supplemented from container network membership. Two services are related if they are equal or one is an ancestor of the other. An alert joins the first open incident containing a related service, otherwise a new incident is created. The root-cause candidate is the incident service with the greatest depth, measured as the longest path from a service with no dependents.

### Severity and priority

```
severity    = round(100 * (0.5 * magnitude + 0.3 * breadth + 0.2 * criticality))
magnitude   = min(1, max over alerts of deviation / threshold)
breadth     = affected_services / total_services
criticality = max configured criticality of affected services
              (gateway 1.0, postgres 0.9, orders-api 0.8, redis 0.5)
```

Ranking sorts open incidents by severity descending, then creation time ascending.

### Incident state machine

```mermaid
stateDiagram-v2
  [*] --> open
  open --> investigating: report accepted
  investigating --> awaiting_approval: sensitive action
  investigating --> remediating: restart or scale allowed
  awaiting_approval --> remediating: approved
  awaiting_approval --> escalated: rejected or expired
  remediating --> verifying: action completed
  remediating --> escalated: executor refused
  verifying --> resolved: verification passed
  verifying --> investigating: failed, retries left
  verifying --> escalated: retry limit reached
  resolved --> [*]
  escalated --> [*]
```

Deferrals (rate limit, cool-down) keep the incident in `investigating` and requeue the action after the blocking interval.

### Executor actions

| Action | Docker implementation |
|---|---|
| restart | `container.restart(timeout=10)` |
| scale | Start an additional replica from the target's image with the same labels and network, up to a configured maximum. Offered only for services marked `scalable: true` (orders-api). |
| rollback | Recreate the container from the previous image tag recorded in the `deployments` table |
| isolate | Disconnect the container from the application network |

### Verifier and Fault_Injector

After the stabilization wait (default 30 s) the Verifier requires the target's health check to pass and every incident alert to be cleared or inside thresholds on the latest samples. It stores observed values with the result.

Each demo service exposes an internal-only `/_fault` endpoint for `cpu_hog`, `memory_hog`, `latency` and `crash`. Database failure stops the postgres container. Bad deployment recreates orders-api from a `faulty` image tag and records the previous tag. Reset clears faults and recreates containers at baseline. Every request is checked against the managed label.

### Dashboard

React (Vite) with Clerk sign-in gating the app, and these views (additional views: predictions, log patterns, cost recommendations, agent activity and incident timeline with Markdown and JSON report export): service overview cards, live charts (Recharts, 5 min, 15 min or 1 h), dependency map (React Flow, colored by health), ranked incident list and detail (alerts, root cause card with confidence, evidence and source, action, approve or reject controls, verification, similar past incidents), audit view with filters, and a control panel (fault injection, reset, dry-run toggle, LLM status). An escalation banner persists until acknowledged, and a connection indicator shows WebSocket status with automatic reconnect. The UI also polls REST every 3 seconds as a fallback to meet the 3-second update target.

## Data Models

SQLite tables, created automatically on startup:

| Table | Key columns |
|---|---|
| `metric_samples` | id, ts, service, metric, value |
| `log_lines` | id, ts, service, severity, message |
| `events` | id, ts, service, type, detail |
| `alerts` | id, incident_id, service, metric, observed, baseline, method, state, first_ts, last_ts |
| `incidents` | id, state, severity, rank, root_candidate, created_ts, resolved_ts, ttr_seconds |
| `reports` | id, incident_id, source, model, json, created_ts |
| `actions` | id, incident_id, type, target, reason, status, attempt, params_json, created_ts |
| `approvals` | id, action_id, status, operator, decided_ts, expires_ts, reason |
| `deployments` | id, service, image_tag, previous_tag, ts |
| `knowledge` | id, incident_id, service, category, signature, root_cause, action, outcome, ttr_seconds |
| `audit_log` | id, ts, incident_id, type, operator, payload_json |

`audit_log` is append-only. Database triggers abort `UPDATE` and `DELETE`, and the API exposes only reads.

### Settings (Config_Parser)

| Variable | Default | Notes |
|---|---|---|
| `NEXUS_API_KEY`, `NEXUS_API_URL` | none | Secrets. Missing means rule-based mode |
| `NEXUS_MODEL` | auto-discover | Optional preference |
| `VITE_CLERK_PUBLISHABLE_KEY` | none | Public Clerk key, read at dashboard build time and by the Backend to derive the issuer |
| `CLERK_ISSUER_DOMAIN` | derived from the key | Optional override |
| `ALLOWED_OPERATORS` | empty (any signed-in user) | Comma-separated Clerk user ids or emails |
| `PUBLIC_READ_ONLY` | false | Serve GET endpoints without a token |
| `PREDICT_HORIZON_MINUTES`, `PREDICT_WINDOW` | 10, 60 | Predictor |
| `SCALE_UP_CPU`, `SCALE_DOWN_CPU`, `SCALE_SUSTAIN_SECONDS`, `MIN_REPLICAS`, `MAX_REPLICAS` | 70, 20, 60, 1, 3 | Autoscaler |
| `OVERPROVISION_PEAK_FRACTION` | 0.3 | Cost_Optimizer |
| `SLO_AVAILABILITY`, `SLO_P95_MS`, `BURN_RATE_ALERT` | 99.5, 500, 2.0 | SLO engine |
| `WEBHOOK_URL` | empty | Optional Slack-compatible webhook (secret) |
| `COST_PER_MINUTE`, `MANUAL_BASELINE_SECONDS` | 100, 900 | Business value |
| `COLLECT_INTERVAL` | 5 | 1 to 60 seconds |
| `RETENTION_HOURS` | 24 | |
| `ZSCORE_THRESHOLD` | 3.0 | |
| `EWMA_BAND` | 0.5 | Relative deviation from the EWMA |
| `STABILIZATION_SECONDS` | 30 | |
| `RETRY_LIMIT` | 3 | |
| `APPROVAL_TIMEOUT_SECONDS` | 600 | |
| `RATE_LIMIT_ACTIONS`, `RATE_LIMIT_WINDOW` | 5, 300 | Actions per window in seconds |
| `COOL_DOWN_SECONDS` | 60 | |
| `DRY_RUN`, `DRY_RUN_TOGGLE_ENABLED` | false, true | |
| `LOAD_RATE_RPS` | 20 | |

The Config_Printer emits `KEY=value` lines. Masked mode prints secret keys as `****`. Unmasked output is used in tests and for the round-trip property.

## Error Handling

| Failure | Behavior |
|---|---|
| LLM unreachable, timeout or 5xx | Retry twice, then Rule_Based_Analyzer. Dashboard shows `rule_based` source |
| LLM response not valid JSON or fails schema | One retry, then Rule_Based_Analyzer |
| LLM cites no verifiable evidence | Report discarded, Rule_Based_Analyzer used |
| LLM proposes non-allowlisted action | Proposal rejected, rule-based action selected |
| Docker API error during collection | Collection-failure sample for that service, other services continue |
| Executor refuses (no managed label) | Audit entry, incident escalated |
| Rate limit or cool-down | Action deferred and requeued |
| Approval rejected or expired | Incident escalated |
| Verification fails | Alternative plan until the retry limit, then escalate |
| Missing Env_File values | Rule-based mode, or authenticated endpoints disabled if auth values are missing |
| WebSocket drop | Dashboard shows disconnected and reconnects |
| Missing database | Schema created on startup |

## Testing Strategy

- **Property-based tests** (Hypothesis, at least 100 examples each) cover the properties below. Each test carries a tag comment: `Feature: project-sentinel, Property N: <title>`.
- **Unit and example tests** (pytest, pytest-asyncio) cover the Rule_Based_Analyzer scenario mapping, the state machine transitions, approval expiry, LLM fallbacks with a mocked client, and schema creation.
- **Executor tests** use a fake Docker client, so no containers are touched.
- **Dashboard tests** use Vitest and React Testing Library for key panels.
- **Integration tests** (run against the live compose stack) inject each Fault_Scenario, and check detection within 30 seconds and recovery. They are not part of the unit suite.
- **Evaluation_Harness** scores the LLM path and the rule-based path per scenario and writes a comparison report.
- **Deployment smoke test** checks the health endpoint, the dashboard port and one fault-and-recover cycle on the server.

## Correctness Properties

*A property is a characteristic that must hold for all valid inputs. Each property below is checked by a property-based test.*

### Property 1: Metric sample storage round trip
*For any* valid metric sample, writing it to the Metric_Store and reading it back returns the same timestamp, service, metric and value.
**Validates: Requirements 1.5**

### Property 2: Retention purge
*For any* set of stored samples and any retention period, after a purge no sample older than the cutoff remains and every sample at or after the cutoff remains.
**Validates: Requirements 1.9**

### Property 3: Z-score alerting rule
*For any* metric series with at least 30 history samples, the Detector raises a z-score alert exactly when 3 consecutive samples each have an absolute z-score above the threshold.
**Validates: Requirements 2.1, 2.2**

### Property 4: Small-history fallback
*For any* metric series with fewer than 30 samples, the Detector raises no statistical alert and only rule-based alerts.
**Validates: Requirements 2.10**

### Property 5: Alert uniqueness
*For any* sequence of detection results, at most one active Alert exists per (service, metric) pair.
**Validates: Requirements 2.8**

### Property 6: Alert clearing
*For any* active Alert, the Alert becomes cleared after 5 consecutive in-threshold samples and not before.
**Validates: Requirements 2.9**

### Property 7: Correlation by dependency relation
*For any* acyclic dependency graph and alert set, an alert joins an open incident if and only if its service equals or is an ancestor or descendant of a service already in that incident, and otherwise creates a new incident.
**Validates: Requirements 3.3, 3.4**

### Property 8: Root-cause candidate is deepest
*For any* incident, the root-cause candidate has maximal dependency depth among the incident's services.
**Validates: Requirements 3.5**

### Property 9: Severity bounds and monotonicity
*For any* incident inputs, the Severity_Score is between 0 and 100, and raising magnitude, affected-service count or criticality never lowers it.
**Validates: Requirements 3.6**

### Property 10: Priority ordering
*For any* set of open incidents, ranking orders them so a higher Severity_Score never ranks below a lower one.
**Validates: Requirements 3.7**

### Property 11: Report parse and print round trip
*For any* valid Root_Cause_Report, parsing the printed JSON yields an equivalent report.
**Validates: Requirements 14.1, 14.2, 14.3**

### Property 12: JSON extraction from surrounding text
*For any* valid report JSON embedded in surrounding text that has no earlier complete JSON object, the Report_Parser returns that report.
**Validates: Requirements 14.7**

### Property 13: Parser rejects invalid input
*For any* text with no valid JSON object, or an object violating the schema, the Report_Parser returns a validation error and never a report.
**Validates: Requirements 4.3, 14.8**

### Property 14: Evidence verification
*For any* report and stored data, after verification every remaining evidence id exists in the store, confidence does not increase, and a report with no remaining evidence is discarded in favor of the rule-based result.
**Validates: Requirements 4.4, 4.5, 4.6**

### Property 15: Allowlist enforcement
*For any* proposed action, the Planner and Executor accept it only if its type is in the Action_Allowlist, and a non-allowlisted LLM proposal is replaced by the rule-based selection.
**Validates: Requirements 5.1, 5.2, 9.8**

### Property 16: Managed-label enforcement
*For any* action or fault request targeting a container without the `sentinel.managed=true` label, the Executor and Fault_Injector refuse it and an Audit_Log entry is written.
**Validates: Requirements 5.4, 5.5, 8.9**

### Property 17: Approval gating
*For any* planned action, restart and scale proceed without approval, while rollback and isolate are withheld until an approved Approval_Request exists.
**Validates: Requirements 5.6, 5.7, 11.7**

### Property 18: Rate limit and cool-down
*For any* sequence of actions with timestamps, the Executor never applies more than the Rate_Limit within the window, and never applies two actions to the same service within the Cool_Down.
**Validates: Requirements 5.11, 5.12**

### Property 19: Dry-run is side-effect free
*For any* action while Dry_Run_Mode is enabled, the fake Docker client records no container operation and the Audit_Log records the intended action.
**Validates: Requirements 5.13**

### Property 20: Audit log is append-only
*For any* sequence of audit writes, existing entries are unchanged and in order, and attempted updates or deletes fail.
**Validates: Requirements 5.15, 5.16**

### Property 21: Decision validity
*For any* Approval_Request that is expired, cancelled or already decided, an approval attempt is rejected and the Incident_State is unchanged.
**Validates: Requirements 5.10, 11.8**

### Property 22: Alternative actions are new
*For any* incident with attempted actions below the Retry_Limit, the next planned action differs from every attempted action, and once the Retry_Limit is reached the incident becomes escalated.
**Validates: Requirements 6.4, 6.5, 6.6**

### Property 23: Authentication required
*For any* protected endpoint, a request with a missing, malformed, wrongly signed, wrong-issuer or expired Clerk token returns HTTP 401 and changes no state, and a valid token from a user outside a non-empty `ALLOWED_OPERATORS` list returns 403.
**Validates: Requirements 11.2, 11.3, 11.4**

### Property 24: Secret redaction
*For any* prompt text containing strings that match secret patterns, the text sent by the LLM_Client contains none of those strings, and the masked configuration output contains no secret value.
**Validates: Requirements 9.6, 14.5**

### Property 25: Similar-incident ranking
*For any* Knowledge_Base contents and query, the result has at most 3 entries ordered by non-increasing similarity.
**Validates: Requirements 4.1, 10.3**

### Property 26: Configuration round trip
*For any* valid Settings object, parsing its printed unmasked configuration yields an equivalent object, and an invalid variable yields an error naming that variable.
**Validates: Requirements 14.4, 14.6**

### Property 27: Evaluation scoring
*For any* set of scenario run results, root-cause accuracy and action correctness equal the fraction of matching runs, and both lie between 0 and 1.
**Validates: Requirements 9.11, 9.12**

### Property 28: Time-to-limit prediction
*For any* linear series with positive slope, the Predictor's estimated time to limit equals `(limit - current) / slope` within numeric tolerance, an alert is raised exactly when it is below the horizon, and none is raised for zero or negative slope.
**Validates: Requirements 15.1, 15.2, 15.5**

### Property 29: Predicted incidents rank lower
*For any* incident inputs, the Severity_Score of a predicted incident is lower than that of the equivalent active-failure incident.
**Validates: Requirements 15.3**

### Property 30: Log template normalization
*For any* log line, normalization is idempotent, and two lines that differ only in numbers, identifiers, IP addresses or timestamps map to the same template.
**Validates: Requirements 16.1, 16.2**

### Property 31: Scaling bounds
*For any* sequence of load readings, the autoscaler never produces a replica count below the minimum or above the maximum, and no scale action is produced without a sustained threshold breach.
**Validates: Requirements 18.1, 18.2, 18.3**

### Property 32: Cost recommendations are advisory and correct
*For any* usage data, a service is flagged over-provisioned if and only if its peak usage is below the configured fraction of its limit, and generating recommendations changes no container.
**Validates: Requirements 18.4, 18.5, 18.6**

### Property 33: Agent merge picks best-evidenced diagnosis
*For any* set of conflicting diagnoses, the merged report is the one citing the most verified evidence items, and the others are recorded in the Audit_Log.
**Validates: Requirements 17.2, 17.3**

### Property 34: Timeline ordering and report round trip
*For any* incident, the timeline is ordered by timestamp, and the exported JSON report parses back into an equivalent report object.
**Validates: Requirements 19.1, 19.7**

### Property 35: SLO and error budget arithmetic
*For any* window of health and latency observations, compliance equals the good fraction, the remaining error budget is non-negative and non-increasing as bad observations are added, and a burn-rate alert is raised exactly when the burn rate exceeds the threshold.
**Validates: Requirements 20.2, 20.3**

### Property 36: Resilience score bounds and monotonicity
*For any* inputs, the Resilience_Score is between 0 and 100, and improving SLO compliance, lowering mean time to recovery, or raising the autonomous-resolution share never lowers it.
**Validates: Requirements 20.4**

### Property 37: Copilot is read-only and grounded
*For any* question, the Copilot calls only the read-only tool set, performs no write or container operation, and every record id in its answer was returned by a tool call in that exchange.
**Validates: Requirements 21.2, 21.3, 21.6**

### Property 38: Post-incident review facts match stored data
*For any* incident and any review text, after fact-checking, every timestamp, service name, action type and outcome in the review equals the stored incident value.
**Validates: Requirements 22.3**

### Property 39: Notification payload contains no secrets
*For any* incident and configuration, the notification payload contains none of the configured secret values and no raw log content, and a failed delivery never raises into the pipeline.
**Validates: Requirements 23.3, 23.4**

### Property 40: Impact preview covers dependents
*For any* dependency graph and target service, the impact preview lists exactly the services that transitively depend on the target.
**Validates: Requirements 24.1**

### Property 41: Business value arithmetic
*For any* incident duration and time to recovery, downtime cost is non-negative and linear in duration, and downtime avoided equals the baseline minus time to recovery, floored at zero.
**Validates: Requirements 24.3, 24.4**
