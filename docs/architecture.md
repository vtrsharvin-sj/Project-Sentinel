# Architecture

Project Sentinel is one FastAPI process (the Backend) that watches Docker containers on the same host, plus an nginx container that serves the React dashboard and proxies the API. State lives in one SQLite file on a Docker volume. The deterministic core (detection, correlation, safeguards, execution, verification) is plain code. The LLM is used for two decisions only: the root-cause report and the choice of recovery action. Both are validated before use and have a rule-based replacement.

## Component diagram

```mermaid
flowchart LR
  USER[Operator browser] -->|HTTPS, Clerk sign-in| PUB[Instabox public URL]
  PUB --> NGX
  subgraph Host[Linux host - Docker Compose]
    subgraph Edge[sentinel-edge network]
      NGX[dashboard: nginx + React build<br/>only published port, 8080]
    end
    subgraph Internal[sentinel-internal network, internal: true]
      NGX -->|/api, /api/ws| BE
    end
    subgraph Sentinel[Backend container, non-root user]
      BE[FastAPI app + background tasks]
      DB[(SQLite WAL<br/>volume sentinel-data)]
      BE --> DB
    end
    subgraph App[sentinel-app network: Demo_Environment, label sentinel.managed=true]
      LG[load-generator] --> GW[gateway]
      GW --> API[orders-api]
      API --> PG[(postgres)]
      API --> RD[(redis)]
    end
    BE -->|scrape app metrics, health| App
    BE -.->|Docker socket: Collector, Executor, Fault_Injector| App
  end
  BE -->|HTTPS, OpenAI-compatible API| LLM[NVIDIA NIM<br/>nvidia/nemotron-3.5-bolt-e4b]
  BE -->|JWKS fetch| CLERK[Clerk]
  BE -.->|optional webhook| HOOK[Slack-style receiver]
```

Inside the Backend the incident pipeline looks like this:

```mermaid
flowchart TD
  COL[Collector] --> MS[(metric_samples, log_lines, events)]
  MS --> DET[Detector + Predictor + Log_Analyzer + SLO engine]
  DET -->|Alert| COR[Correlator + Dependency_Graph]
  COR -->|Incident| INV[Investigator]
  INV <--> KB[(knowledge)]
  INV <--> LLMC[LLM_Client]
  INV -->|Root_Cause_Report| PLN[Planner]
  PLN <--> LLMC
  PLN --> GUARD[Safeguards]
  GUARD -->|rollback, isolate| APR[Approval_Request]
  APR -->|approved| EXE[Executor]
  GUARD -->|restart, scale| EXE
  EXE --> VER[Verifier]
  VER -->|failed, retries left| PLN
  VER -->|resolved| KB
  VER -->|retry limit| ESC[Escalation]
```

Every stage writes to the audit log, and a WebSocket broadcaster pushes an event to the dashboard on each state change. The dashboard also polls REST every 3 seconds as a fallback.

## Data flow

1. **Collect.** Every `COLLECT_INTERVAL` seconds (default 5) the Collector lists containers with `sentinel.managed=true`, reads Docker stats (CPU, memory, network I/O, status), scrapes application metrics (request rate, error rate, p95 latency) from the gateway and orders-api, runs a health check per service and tails recent log lines. Samples go to `metric_samples` and `log_lines`. A failing call produces a `collection_failure` sample for that service and the cycle continues.
2. **Detect.** The Detector runs a rolling z-score and an EWMA band on metrics with at least 30 samples, and rule thresholds (container down, three failed health checks, error rate above 5%, CPU above 90%, memory above 90% of limit). With fewer than 30 samples only rules apply. Alerts for the same service and metric are updated, not duplicated, and clear after 5 consecutive normal samples. Per-metric minimum absolute deviations stop jitter from raising alerts (see [deployment-log.md](deployment-log.md), bug 1).
3. **Correlate.** The Correlator attaches an alert to the first open incident that contains the same service or a service upstream or downstream of it in the dependency graph. Otherwise it opens a new incident. The deepest service in the incident is the root-cause candidate. Severity and rank are recomputed.
4. **Investigate.** The Investigator builds a context bundle and asks the LLM for a Root_Cause_Report. The report is parsed, schema-validated and evidence-checked. On failure it falls back to the rule-based analyzer ([ai-techniques.md](ai-techniques.md)).
5. **Plan.** The Planner asks the LLM for one action from the allowlist, or uses the rule table. Non-allowlisted proposals are discarded.
6. **Guard and act.** Safeguards decide: allow, defer, refuse, needs approval or dry-run. Allowed restart and scale go straight to the Executor. Rollback and isolate create an Approval_Request with an impact preview and wait for an Operator.
7. **Verify.** After the stabilization period (default 30 s) the Verifier checks health and that every incident alert has cleared. Success resolves the incident and stores it in the knowledge base. Failure plans a different action until the retry limit (default 3), then escalates.
8. **Record.** On resolution or escalation the Backend stores the knowledge entry, generates the post-incident review and runbook entry, and sends webhook notifications if configured.

## Dependency graph

An edge `A -> B` means A depends on B. The graph is seeded from `config/services.yaml` and extended from container network membership.

```mermaid
flowchart LR
  gateway --> orders-api
  orders-api --> postgres
  orders-api --> redis
```

Configured criticality: gateway 1.0, postgres 0.9, orders-api 0.8, redis 0.5. Only orders-api is `scalable`.

Severity is `round(100 * (0.5*magnitude + 0.3*breadth + 0.2*criticality))`, where magnitude is the largest deviation-to-threshold ratio capped at 1, breadth is affected services over total services, and criticality is the highest configured value among affected services. Open incidents are ranked by severity (descending), then creation time. Predicted incidents use severity multiplied by 0.6.

## Data model

SQLite tables, created automatically at startup if the file is missing (WAL mode):

| Table | Key columns |
| --- | --- |
| `metric_samples` | id, ts, service, metric, value |
| `log_lines` | id, ts, service, severity, message |
| `events` | id, ts, service, type, detail |
| `alerts` | id, incident_id, service, metric, observed, baseline, method, state, first_ts, last_ts |
| `incidents` | id, state, severity, rank, root_candidate, created_ts, resolved_ts, ttr_seconds |
| `reports` | id, incident_id, source (`llm` or `rule_based`), model, json, created_ts |
| `actions` | id, incident_id, type, target, reason, status, attempt, params_json, created_ts |
| `approvals` | id, action_id, status, operator, decided_ts, expires_ts, reason |
| `deployments` | id, service, image_tag, previous_tag, ts |
| `knowledge` | id, incident_id, service, category, signature, root_cause, action, outcome, ttr_seconds |
| `audit_log` | id, ts, incident_id, type, operator, payload_json |

The Metric_Store and Log_Store are the `metric_samples` and `log_lines` tables. Samples older than `RETENTION_HOURS` (default 24) are deleted. The API has no write path to `audit_log`, and the triggers `audit_log_no_update` and `audit_log_no_delete` abort any `UPDATE` or `DELETE` at the database level. The table list above is the design baseline; further tables (for example runbooks and reviews) exist in `backend/sentinel/db.py`, which is the authoritative schema.

## Incident lifecycle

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

- Rate-limit and cool-down deferrals keep the incident in `investigating`; the action is requeued after the blocking interval. This is why the live cpu_hog run took 104.8 s: the first `scale` failed verification and the follow-up `restart` waited out the 60 s cool-down.
- At startup, incidents left in `investigating`, `awaiting_approval`, `remediating` or `verifying` by a previous backend process are escalated with the note "interrupted by a backend restart; needs Operator review", and their pending approvals and planned actions are cancelled. A half-finished action is never replayed.
- Escalation shows a banner on the dashboard until an Operator acknowledges it.

## Safeguard design

The decision is a pure function, `safeguards.decide`, over the action, the target's labels and the history of applied actions. It is evaluated in this order:

| Order | Check | Result |
| --- | --- | --- |
| 1 | Target container lacks `sentinel.managed=true` | refuse (audited) |
| 2 | Action type not in `{restart, scale, rollback, isolate}` | refuse (audited) |
| 3 | Action is `rollback` or `isolate` | needs approval |
| 4 | More than `RATE_LIMIT_ACTIONS` applied in the last `RATE_LIMIT_WINDOW` s (defaults 5 and 300) | defer |
| 5 | Same target acted on within `COOL_DOWN_SECONDS` (default 60) | defer |
| 6 | `DRY_RUN` enabled | record intended action, change nothing |
| 7 | otherwise | allow |

Additional protections in the Executor and Approvals:

- The label check runs again inside the Executor before every Docker call.
- Approval decisions on expired, cancelled or already-decided requests are rejected and leave the incident unchanged. Requests expire after `APPROVAL_TIMEOUT_SECONDS` (default 600) and the incident escalates.
- The approving Operator and time are recorded from the verified Clerk token claims.
- Scale-out replicas drop every `com.docker.compose.*` label (otherwise `docker compose up` removes them or the primary container) and carry `sentinel.replica_of`.
- Rollback reads the deployment history as an undo stack, so a rollback of a rollback never redeploys the bad tag, and it does not carry over environment defaults of the old image.
- A reset reconnects containers that an `isolate` action disconnected from `sentinel-app`.

Executor actions:

| Action | Implementation |
| --- | --- |
| restart | `container.restart(timeout=10)` |
| scale | Start another replica of the target image with the same labels and network, between `MIN_REPLICAS` and `MAX_REPLICAS`; only for `scalable: true` services |
| rollback | Recreate the container from the previous image tag recorded in `deployments` |
| isolate | Disconnect the container from the application network |

## Container layout

| Container | Image base | Role | Docker socket | Host port |
| --- | --- | --- | --- | --- |
| `sentinel-backend` | `python:3.11-slim`, non-root user `sentinel` (uid 10001) | API, Collector, Detector, Correlator, Investigator, Planner, Executor, Verifier, Fault_Injector | yes (via `group_add` of the host docker group) | none (`expose: 8000`) |
| `sentinel-dashboard` | `nginx:1.27-alpine` with a `node:22-alpine` build stage | Serves the React build, proxies `/api` and `/api/ws` to the backend on the same origin | no | `DASHBOARD_PORT` (default 8080) |
| `gateway`, `orders-api` | `python:3.11-slim` | Demo services with `/_fault` hooks. `restart: "no"` so a crash stays down until Sentinel acts | no | none (gateway: `127.0.0.1:8081` in the dev compose file only) |
| `postgres`, `redis` | `postgres:16-alpine`, `redis:7-alpine` | Demo data stores | no | none |
| `load-generator` | `python:3.11-slim` | Constant traffic to the gateway, default 20 req/s | no | none |

Networks: `sentinel-edge` (dashboard and host), `sentinel-internal` (`internal: true`, dashboard and backend), `sentinel-app` (demo services and backend; the Executor isolates a container by disconnecting it from here). Volume `sentinel-data` holds `/data/sentinel.db`. Every Sentinel and demo container has a Docker health check, and Sentinel containers use `restart: unless-stopped`. Resource limits: backend 1 GB and 1 CPU, dashboard 128 MB and 0.5 CPU, orders-api 512 MB and 1 CPU, gateway 256 MB and 0.5 CPU. Logs use `json-file` with rotation (10 MB, 3 files) for the Sentinel containers.

The backend health endpoint, `GET /api/health`, reports database, Docker API and LLM status.

## Security

| Area | Design |
| --- | --- |
| Operator authentication | Dashboard uses Clerk (`@clerk/react`). The backend verifies the RS256 session JWT with PyJWT against the JWKS of the Clerk issuer (cached), checking `exp`, `nbf` and `iss`. No Clerk secret key and no passwords are stored |
| Authorization | Approve, reject, ack, fault injection, reset, config changes, demo runs and Copilot need a valid token (401 otherwise). `ALLOWED_OPERATORS` limits to listed ids or emails (403 otherwise). With `PUBLIC_READ_ONLY=true`, GET endpoints and the WebSocket work without a token; mutating endpoints never do. Verified on the public URL: mutations without a token returned 401 |
| Operator identity | The `sub` and email claims are written to the audit log for approvals, rejections, configuration changes and fault injections |
| Secrets | `.env` is git-ignored, passed to the backend at run time with `env_file`, never copied into an image or committed. The dashboard build receives only the public Clerk publishable key. The deploy script strips `INSTABOX_SSH_*` before uploading `.env` and does not store SSH credentials in the repository. Config output masks secrets |
| LLM data handling | Only metrics, logs and metadata of managed services are sent. Secret patterns are redacted. The system prompt marks log and metric text as untrusted data. Details in [ai-techniques.md](ai-techniques.md) |
| Blast radius | Label check, allowlist, approval for rollback and isolate, rate limit, cool-down, dry-run (toggle itself needs authentication and is audited) |
| Network exposure | One published host port. Backend only on internal networks. The demo gateway port is bound to `127.0.0.1` in the dev file and the production override resets it (`ports: !reset []`) |
| Container hardening | Backend runs as a non-root user; Docker socket access comes from the host docker group instead of root |
| Audit | Append-only, enforced by triggers; no API to change it |

Residual risk: the Docker socket is root-equivalent on the host. Code execution inside the backend, or a bypass of the label check, would give control of the host. The current mitigations are the checks listed above; a socket proxy that filters API calls would reduce the risk further and is not implemented.
