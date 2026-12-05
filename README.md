# Project Sentinel

Sentinel is a watchful assistant for the services that run your app. It notices when something breaks, works out why, fixes common problems on its own and asks you first before anything risky. Every step is written down so you can see what happened. You use it from a web page, and you do not need to know Docker or operations to try it.

## Use it in 2 minutes

1. **Open the URL:** https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech
2. **Sign in** with your account (the page asks you to).
3. **Click "Try it now"** on the Home page (or "Try a demo" at the top of any page), then confirm. A harmless test problem is added to the demo app only, never real systems. About a minute later the page shows how fast Sentinel fixed it and what to look at next.

The in-app **Guide** page explains the screens, the colours and the safety rules in plain words.

### If something looks wrong

- **The page does not load.** The server goes to sleep when idle. Open an SSH session to wake it (see [docs/demo-walkthrough.md](docs/demo-walkthrough.md)), wait a minute and reload.
- **Sign-in fails or the page is blank.** The web address must be listed as an allowed origin in the Clerk dashboard, and the dashboard must be built with `VITE_CLERK_PUBLISHABLE_KEY`.
- **No data or empty charts.** Services need up to about 3 minutes after a start to report. After the server wakes up, a gap in the charts is normal. If it stays empty, check `docker compose ps`.

## Screenshots

Captured with a headless browser (Chromium via Playwright) against the built dashboard with realistic API data. Every page also exists in dark theme and at phone width (375 px); all images are in [docs/screenshots](docs/screenshots).

| | |
| --- | --- |
| ![Home, light, desktop](docs/screenshots/home-desktop-light.png) | ![A problem waiting for approval, dark, mobile](docs/screenshots/problem-detail-mobile-dark.png) |
| **Home:** one sentence on health, what needs a decision, services, recent activity. | **A problem with its story, progress steps and approval card** (phone, dark theme). |
| ![Demo, dark, desktop](docs/screenshots/demo-desktop-dark.png) | ![Sign-in on the public URL, light, desktop](docs/screenshots/sign-in-desktop-light.png) |
| **Demo:** break something and watch Sentinel fix it. | **Sign-in** on the live public URL. |

**Incident proof** (`/incidents/:id/proof`, linked from the "Latest recovery" card on Home): trigger, cited evidence, decision, safeguards, action, before/after chart, verification and time versus a manual fix on one page. Export with "Download incident proof" (Markdown, also `GET /api/incidents/{id}/proof?format=md`) or print it.

![Incident proof, light, desktop](docs/screenshots/incident-proof-desktop-light.png)

To regenerate them: `cd dashboard/e2e && npm install && npx playwright install chromium && node shots.mjs` (add `--public` for the sign-in page of the deployed site). The script lists console errors, failed requests and horizontal overflow per page and exits 1 if it finds any. The signed-in pages use a build with Clerk replaced by a stub (`vite build --mode e2e`) and fixtures captured from the live API in `dashboard/e2e/fixtures`. Both are dev-only and not part of the dashboard image.
## Technical overview

Project Sentinel is an autonomous operations system for containerized services. It collects metrics and logs, detects anomalies, groups alerts into incidents using a service dependency graph, finds the root cause with an LLM (with a rule-based fallback), carries out a recovery action inside strict safeguards, verifies that the service recovered, and records everything in an append-only audit log. A React dashboard shows the whole lifecycle and lets an Operator approve sensitive actions.

It was built for the HackHere TRIVORA 2026 "Project Sentinel" problem statement. The source PDF was not in the workspace while the specification was written, so the section numbers below come from the agreed scope summary in `.kiro/specs/project-sentinel/requirements.md`.

- Stack: Python 3.11, FastAPI, SQLite (WAL), React (Vite), Docker Compose.
- Live deployment (Instabox server, read-only public view, mutations need a Clerk sign-in): https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech. The server auto-suspends when idle, so the URL may not answer until someone opens an SSH session (see [docs/demo-walkthrough.md](docs/demo-walkthrough.md)).

## Documentation

| Document | Content |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Components, data flow, data model, incident lifecycle, safeguards, containers, security |
| [docs/ai-techniques.md](docs/ai-techniques.md) | Role of the LLM, prompts and schemas, redaction, evidence verification, fallbacks, evaluation, responsible-AI safeguards |
| [docs/demo-walkthrough.md](docs/demo-walkthrough.md) | Reproducible demo, expected results and timings, pre-demo checklist, pitch script, judge Q&A |
| [docs/cloud-notes.md](docs/cloud-notes.md) | Cloud architecture, scaling, cost, failure handling, SQLite limits and migration path, Instabox constraints |
| [docs/server-discovery.md](docs/server-discovery.md) | Read-only discovery of the Instabox server (done before any change) |
| [docs/deployment-log.md](docs/deployment-log.md) | Deployment record: bugs found on the live stack, fixes, final results |
| [docs/llm-probe.md](docs/llm-probe.md) | LLM provider probe and model choice |
| [docs/evaluation-report.md](docs/evaluation-report.md) | Generated evaluation report (LLM path vs rule-based path) |

## Features and problem-statement mapping

| Problem statement | What Sentinel does | Main modules (`backend/sentinel/`) |
| --- | --- | --- |
| 3.1 Infrastructure monitoring | Collects CPU, memory, network I/O, container status, request rate, error rate, p95 latency, logs and health checks every 5 s (configurable 1 to 60 s) from containers labelled `sentinel.managed=true`; 24 h retention | `collector.py`, `db.py` |
| 3.2 Anomaly detection | Rolling z-score, EWMA band, rule thresholds, log-error-rate; alert de-duplication and clearing; log-template analysis; linear-trend prediction of limit breaches | `detector.py`, `log_analyzer.py`, `predictor.py` |
| 3.3 Root cause analysis | Context bundle (alerts, metric windows, logs, dependency slice, deployment events, similar past incidents) to the LLM; JSON schema validation; every cited evidence id is checked against stored data; rule-based fallback | `investigator.py`, `llm.py`, `report.py`, `analyzer.py`, `graph.py`, `correlator.py` |
| 3.4 Autonomous response | Planner picks one allowlisted action (restart, scale, rollback, isolate). Safeguards: managed-label check, allowlist, approval for rollback and isolate, rate limit, cool-down, dry-run, audit | `planner.py`, `safeguards.py`, `executor.py`, `approvals.py` |
| 3.5 Recovery verification | Waits a stabilization period (default 30 s), then checks health and that all incident alerts cleared. On failure it plans a different action until the retry limit (default 3), then escalates | `verifier.py`, `pipeline.py` |
| 3.6 Dashboard | Overview, live charts, dependency map, ranked incidents with root cause, evidence and approve/reject, audit view, control panel, escalation banner, connection indicator | `dashboard/src/` |
| 4 / 4.1 Self-healing demo | gateway, orders-api, postgres, redis and a load generator; six fault scenarios (CPU hog, memory hog, latency, crash, database failure, bad deployment); reset; scripted demo command | `faults.py`, `demo.py`, `demo/` |
| 5.1 Generative AI | LLM for root cause and action selection only; redaction; injection-resistant prompt; evaluation harness; AI explanation document | `llm.py`, `evaluation.py`, [docs/ai-techniques.md](docs/ai-techniques.md) |
| 5.2 Cloud deployment | One `docker compose up -d --build`, deployed over SSH to an Instabox server; health endpoint; restart policies; volume-backed SQLite | `docker-compose.yml`, `scripts/deploy.sh` |

Extras beyond the listed sections: dependency mapping, incident prioritization (severity score and rank), incident-history knowledge base, SLOs and error budgets with a resilience score, read-only Copilot chat, post-incident review and runbooks, Slack-compatible webhook notifier, Prometheus export, impact preview before approval, business-value figures, autoscaler and cost recommendations, agent activity timeline.

## Quick start

### Prerequisites

- Docker Engine with the Compose plugin (the Instabox server runs Docker 29.8.2 and Compose v5.6.0).
- A Linux host (or Docker Desktop) with about 2 GB of free memory and about 5 GB of free disk for images.
- Free host port 8080 (set `DASHBOARD_PORT` to change it). It is the only published port.
- Optional: an OpenAI-compatible LLM endpoint and key. Without them Sentinel runs in rule-based mode.
- Optional: a Clerk application (publishable key) for Operator sign-in. Without it, mutating endpoints return 401 and the system stays read-only.

### Run

```bash
cp .env.example .env          # then edit the values (see the configuration reference)
# Linux host: tell the backend which group owns the Docker socket
echo "DOCKER_GID=$(getent group docker | cut -d: -f3)" >> .env
bash scripts/demo-build.sh    # builds the demo images and the orders-api:faulty tag (PowerShell: scripts/demo-build.ps1)
docker compose up -d --build
```

`scripts/deploy.sh` does the same steps on the server and builds the faulty image tag for you. The `bad_deployment` scenario needs the `orders-api:faulty` image, which Compose only builds under the `build-only` profile (`docker compose --profile build-only build orders-api-faulty`).

Open `http://localhost:8080`. Within about 3 minutes every managed service should report a health result. Check:

```bash
curl http://localhost:8080/api/health     # needs PUBLIC_READ_ONLY=true or a Clerk token
docker compose ps
bash scripts/smoke_test.sh http://127.0.0.1:8080
```

## Configuration reference

All settings are environment variables read from the git-ignored `.env`. [`.env.example`](.env.example) lists every variable with a one-line comment, marked required or optional, and fake placeholder values. Copy it to .env and never commit .env. Sections:

| Section in `.env.example` | Variables |
| --- | --- |
| 1. LLM provider (optional, secret) | `NEXUS_API_KEY`, `NEXUS_API_URL`, `NEXUS_MODEL` (empty means auto-discover). Missing key or URL means rule-based mode |
| 2. Authentication (Clerk) | `VITE_CLERK_PUBLISHABLE_KEY` (public, baked into the dashboard build), `CLERK_ISSUER_DOMAIN` |
| 3. Operators | `ALLOWED_OPERATORS`, `PUBLIC_READ_ONLY` |
| 4. Detection thresholds, prediction, scaling, SLO | `COLLECT_INTERVAL`, `RETENTION_HOURS`, `ZSCORE_THRESHOLD`, `EWMA_BAND`, `PREDICT_*`, `SCALE_*`, `MIN_REPLICAS`, `MAX_REPLICAS`, `OVERPROVISION_PEAK_FRACTION`, `SLO_*`, `BURN_RATE_ALERT` |
| 5. Safeguards | `STABILIZATION_SECONDS`, `RETRY_LIMIT`, `APPROVAL_TIMEOUT_SECONDS`, `RATE_LIMIT_ACTIONS`, `RATE_LIMIT_WINDOW`, `COOL_DOWN_SECONDS`, `DRY_RUN`, `DRY_RUN_TOGGLE_ENABLED` |
| 6. Notifications | `WEBHOOK_URL` (secret, optional) |
| 7. Business value | `COST_PER_MINUTE`, `MANUAL_BASELINE_SECONDS` |
| 8. Deployment helpers | `DASHBOARD_PORT`, `DOCKER_GID`, `LOAD_RATE_RPS`, `INSTABOX_SSH_*` (used by the deploy scripts only; never uploaded to the server) |

`NEXUS_API_URL` may be given with or without a trailing `/v1`. The dashboard shows settings with secrets masked.

## Run the tests

One command from the repository root runs the backend suite and the demo service suites:

```powershell
powershell -File scripts/test.ps1      # Windows
```

```bash
bash scripts/test.sh                   # Linux, macOS, WSL
```

One-time setup (creates `backend/.venv` that both scripts use):

```bash
python -m venv backend/.venv
backend/.venv/bin/python -m pip install -e "backend[dev]" -r demo/orders-api/requirements.txt -r demo/gateway/requirements.txt -r demo/requirements-dev.txt
```

(On Windows use `backend/.venv/Scripts/python`.) The script runs `pytest` in `backend/` (unit and Hypothesis property tests for the Detector, Correlator, Investigator validation, Planner allowlist, Executor safeguards, Verifier and more) and in each of `orders-api`, `gateway` and `load-generator`. The last recorded run, in [docs/deployment-log.md](docs/deployment-log.md), was 527 backend tests passing. The final checkpoint run (2026 final checkpoint 17) gave backend 527, orders-api 10 passed and 1 skipped, gateway 6, load-generator 10, and dashboard 37 (9 files). One orders-api test is POSIX-only and is skipped on Windows. The dashboard tests are separate: `cd dashboard && npm ci && npm test`. The executor tests use a fake Docker client; no containers are touched.

## Deploy to a server

`scripts/deploy.sh` deploys to an Instabox server over SSH.

1. Put `INSTABOX_SSH_HOST`, `INSTABOX_SSH_PORT` and `INSTABOX_SSH_USER` in the local `.env`. For Instabox the "user" is the access token, so treat it as a secret. It is used only as the SSH login name, is never printed, and the `.env` uploaded to the server has every `INSTABOX_SSH_*` line removed.
2. `bash scripts/deploy.sh --check` validates the local setup and prints the plan without connecting.
3. `bash scripts/deploy.sh` streams the repository as a tar archive (no `.env`, `.git`, caches, databases), uploads `.env` with mode 600, sets `DOCKER_GID`, builds the faulty image tag, runs `docker compose up -d --build`, and runs `instabox-port publish 8080` to obtain the HTTPS URL.
4. Add that URL to the allowed origins of your Clerk application.
5. `bash scripts/smoke_test.sh <url>` checks the dashboard, backend health and that all four services report health.

Flags: `--skip-env` (keep the server `.env`), `--no-publish`, `--validate`. Run a command on the server with `bash scripts/remote.sh '<command>'`. See [docs/cloud-notes.md](docs/cloud-notes.md) for constraints and [docs/deployment-log.md](docs/deployment-log.md) for what happened on the real server.

## Demo

[docs/demo-walkthrough.md](docs/demo-walkthrough.md) has the step-by-step demo, expected timings, a pre-demo checklist, a 2-minute pitch and judge Q&A. Short version: open the Dashboard Demo page and run the sequence, or run `python -m sentinel.demo --scenario all` / `bash scripts/e2e_live.sh`.

Measured on the live server (best runs, `scripts/e2e_live.sh`): cpu_hog resolved in 104.8 s, database_failure in 43.9 s, bad_deployment in 44.2 s (includes a 5 s scripted approval), rule_based in 38.0 s, against a configured manual baseline of 900 s. Details and caveats are in the walkthrough.

## Security model

- **Authentication.** The dashboard signs Operators in with Clerk. The backend verifies the session JWT (RS256 signature from the Clerk JWKS, `exp`, `nbf`, `iss`). Approve, reject, fault injection, reset, configuration changes and demo runs need a valid token (401 otherwise). `ALLOWED_OPERATORS` restricts them further (403). `PUBLIC_READ_ONLY=true` opens GET endpoints and the WebSocket only.
- **Action control.** Only `restart`, `scale`, `rollback`, `isolate` exist. The LLM cannot add to the list. Rollback and isolate need an approved request. Every container operation first checks the `sentinel.managed=true` label.
- **Secrets.** `.env` is git-ignored and never copied into an image or logged. The backend reads it at run time through `env_file`. Only the public Clerk publishable key goes into the dashboard build. The LLM client redacts API keys, bearer tokens and `password=`-style strings before sending.
- **Audit.** Every decision, LLM call (prompt hash, model, latency, validation outcome), approval and action is logged with the verified Operator identity. Database triggers block `UPDATE` and `DELETE` on the audit table.
- **Network.** Only the dashboard container publishes a host port. The backend sits on an `internal: true` network with the dashboard and on the demo network.
- **Trust boundary.** The backend mounts the Docker socket, which is root-equivalent on the host. See known limitations.

Details: [docs/architecture.md](docs/architecture.md#security).

## Known limitations

- **The z-score is two-sided** (it uses the absolute value, as Requirement 2.2 says). After a long CPU spike the baseline adapts and normal CPU then reads as a downward anomaly that keeps an alert active. Per-metric minimum absolute deviations reduce false positives but do not remove this. A one-sided check would be a spec change.
- **LLM variance.** Plan quality differs between runs. For cpu_hog the model often picks `scale` before `restart`, which added about 60 s in the best live run. In one live bad_deployment run it diagnosed `unknown` and acted on the gateway (escalated). The rule-based path chose correctly in every run.
- **Docker-socket trust boundary.** Anyone who can make the backend run arbitrary Docker calls controls the host. Mitigations are the label check, the allowlist, approvals and the Clerk gate, not a socket proxy.
- **Synthetic evaluation.** The 100% scores in the evaluation report come from synthetic datasets that follow the signatures the rules encode. They do not show the LLM beating the rules.
- **Out-of-band deploys are inferred.** A `deployment` event (kind `deploy`, `rollback` or `restore`) is written for every deployment Sentinel makes. For an image change made outside Sentinel, the Collector writes a `deploy` event once it sees the new tag on two consecutive cycles, so the rule-based analyzer learns of it up to one collection cycle late. Live rule-based `bad_deployment` is verified (incident #51, resolved in 40.9 s, see [docs/deployment-log.md](docs/deployment-log.md)).
- **Single host, SQLite.** No high availability, one backend process. See [docs/cloud-notes.md](docs/cloud-notes.md).
- **Redeploys open transient incidents** (Compose recreates gateway and orders-api). A sensitive action proposed for such an incident waits up to 10 minutes for approval and can block a demo run.
- **Live timings** exist only for cpu_hog, database_failure, bad_deployment and rule_based. memory_hog, latency and crash are covered by tests and the synthetic evaluation, not by a recorded live run.
- Provider facts used in this README (licenses, free-tier rate limits) were not all verified against the providers' current terms; see the notes in the disclosure table.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Public URL does not answer | The Instabox sandbox auto-suspends after about 30 idle minutes. Open an SSH session (or run any exec) to resume it, then wait for the health checks |
| `docker: error` in `/api/health`, backend degraded | The backend user cannot read the socket. Set `DOCKER_GID` to the host docker group id (`getent group docker \| cut -d: -f3`) and recreate the backend |
| Dashboard shows sign-in error or blank page | `VITE_CLERK_PUBLISHABLE_KEY` is baked in at build time. Set it and rebuild the dashboard. Add the public URL to the Clerk allowed origins |
| Every mutation returns 401 | No valid Clerk token. Sign in. If `ALLOWED_OPERATORS` is set and your account is not listed you get 403 |
| Dashboard says LLM unavailable / `rule_based` source | Missing or unreachable `NEXUS_API_KEY` / `NEXUS_API_URL`. Sentinel keeps working in rule-based mode. Test the endpoint with `python scripts/probe_llm.py` |
| `bad_deployment` fails to start | The `orders-api:faulty` image is missing. Run `bash scripts/demo-build.sh` or `docker compose --profile build-only build orders-api-faulty` |
| Demo run reports `no_incident` or does not start a new incident | An earlier incident is still open or an alert is still active. The runner waits up to 150 s; clear pending approvals first |
| Approval card never resolves | Pending approvals expire after `APPROVAL_TIMEOUT_SECONDS` (600 s). Approve or reject it in the dashboard |
| Containers show unknown status right after `up` | Services need up to about 3 minutes to pass health checks. `docker compose ps` |
| `deploy.sh` exit code 1 from PowerShell via WSL although every step worked | PowerShell wraps WSL stderr as an error. Judge success by the printed `docker compose ps` |
| Metrics gap after idle | Expected while the sandbox was suspended. It is not an outage |
| SSH output missing from very short commands | Instabox gateway quirk. `scripts/remote.sh` already appends a short sleep |

## Third-party disclosure

Everything below is used by Project Sentinel. Licenses are those declared by each project to the best of our knowledge; check the upstream project for the authoritative text.

### Backend libraries (Python)

| Component | Purpose | License |
| --- | --- | --- |
| FastAPI | REST and WebSocket API | MIT |
| Uvicorn (`uvicorn[standard]`) | ASGI server | BSD-3-Clause |
| Pydantic | Models and schema validation | MIT |
| openai (Python SDK) | OpenAI-compatible LLM client | Apache-2.0 |
| docker (Docker SDK for Python) | Container discovery and actions | Apache-2.0 |
| PyJWT (`PyJWT[crypto]`) | Clerk session token verification | MIT |
| httpx | HTTP client for scraping, JWKS, webhooks | BSD-3-Clause |
| prometheus-client | `/api/metrics/prometheus` export | Apache-2.0 |
| PyYAML | Reads `config/services.yaml` | MIT |
| pytest, pytest-asyncio | Test runner | MIT, Apache-2.0 |
| Hypothesis | Property-based tests | MPL-2.0 |

The demo services (`demo/`) are small FastAPI apps and use their own pinned requirements in `demo/*/requirements.txt`; those libraries are covered by the entries above plus their database and cache drivers.

### Dashboard libraries (JavaScript)

| Component | Purpose | License |
| --- | --- | --- |
| React, React DOM | UI | MIT |
| Vite, @vitejs/plugin-react | Build and dev server | MIT |
| TypeScript | Type checking | Apache-2.0 |
| Recharts | Metric charts | MIT |
| @xyflow/react (React Flow) | Dependency map | MIT |
| zustand | State store | MIT |
| react-router-dom | Routing | MIT |
| @clerk/react | Sign-in UI and session tokens | MIT |
| Vitest, jsdom, Testing Library | Dashboard tests | MIT |
| Playwright (Chromium), sharp | Dev-only browser checks and screenshots (dashboard/e2e) | Apache-2.0 (Playwright), Apache-2.0 (sharp) |

### Container images

| Image | Purpose | License |
| --- | --- | --- |
| `python:3.11-slim` | Backend and demo services (Debian base) | Python: PSF License; Debian packages: various open-source licenses |
| `node:22-alpine` | Dashboard build stage only | Node.js: MIT; Alpine packages: various |
| `nginx:1.27-alpine` | Serves the dashboard, proxies `/api` | BSD-2-Clause |
| `postgres:16-alpine` | Demo database | PostgreSQL License |
| `redis:7-alpine` | Demo cache | Redis 7.0 to 7.2 are BSD-3-Clause; later 7.x releases use RSALv2/SSPLv1. The tag floats, so check the license of the version pulled |

### Data store

| Component | Purpose | License |
| --- | --- | --- |
| SQLite (Python standard library `sqlite3`) | Metrics, logs, incidents, audit log, knowledge base | Public domain |

### Services and AI models

| Service or model | Purpose | License / terms |
| --- | --- | --- |
| NVIDIA NIM hosted API (`https://integrate.api.nvidia.com`) | OpenAI-compatible LLM endpoint used for root cause analysis, planning, Copilot and review drafting | Service terms of NVIDIA's API catalogue and an API key under the account of the person who runs Sentinel. Hosted trial tier is rate limited |
| Hosted large language model (small, instruction-tuned) | The model chosen after probing (fastest valid JSON, see [docs/llm-probe.md](docs/llm-probe.md)). The model name is not shown in the product; it is kept internally for traceability | Model license not verified here; see the model card in the provider catalogue |
| Nexus API (`https://apidev.navigatelabsai.com`) | The endpoint named in the specification. We tried it, but it returned HTTP 522 from the workstation and the server, so it is not used | Not applicable: no successful calls were made |
| Clerk (hosted service) | Operator authentication and session tokens; the backend only verifies tokens against the public JWKS (no Clerk secret key) | Commercial service under Clerk's terms; free tier used |
| Instabox (sandbox hosting) | The Linux server we deploy to | Account terms of the provider |

### Development tools and origin of the work

AI-assisted development tools were used: the code, tests and documents were written with Kiro, an AI coding assistant, working from the specification in `.kiro/specs/project-sentinel/`. The work was done during the hackathon. Generated output was reviewed and tested against the live server, and the bugs that testing found are recorded in [docs/deployment-log.md](docs/deployment-log.md).
