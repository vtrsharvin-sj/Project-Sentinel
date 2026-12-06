# Implementation Plan: Project Sentinel

## Overview

Build order: scaffold and environment discovery, storage and config, demo target, monitoring and detection, correlation, LLM investigation, planning and safe execution, verification, advanced capabilities, API with Clerk auth, dashboard, evaluation, deployment, documentation. Backend is Python 3.11 (FastAPI, pytest, Hypothesis). Dashboard is React (Vite). Secrets live only in a git-ignored `.env`.

## Tasks

- [x] 1. Scaffold the repository and discover the environment
  - [x] 1.1 Create the project skeleton
    - Create `backend/`, `dashboard/`, `demo/`, `config/`, `docs/`, `scripts/`, `.gitignore` (excluding `.env`), `.env.example` listing every variable, and `backend/pyproject.toml` with pytest and Hypothesis
    - _Requirements: 9.2, 13.7, 13.8_
  - [x] 1.2 Discover the Instabox server (read-only)
    - Over SSH, record OS, CPU, RAM, disk, Docker and Compose versions, free ports and sudo availability into `docs/server-discovery.md`; make no changes on the server
    - _Requirements: 12.4, 12.5, 12.10_
  - [x] 1.3 Probe the Nexus API
    - Write `scripts/probe_llm.py` that reads `.env`, calls `/v1/models`, tests one chat completion, and prints the chosen model name
    - _Requirements: 9.1, 9.4_

- [x] 2. Implement configuration and the database layer
  - [x] 2.1 Implement Settings, Config_Parser and Config_Printer
    - Typed settings with defaults, errors naming the invalid variable, masked and unmasked printing, Clerk issuer derived from the publishable key
    - _Requirements: 14.4, 14.5, 9.3, 11.1_
  - [ ]* 2.2 Write property test for configuration round trip
    - **Property 26: Configuration round trip**
    - **Validates: Requirements 14.4, 14.6**
  - [x] 2.3 Implement SQLite schema, access layer and retention purge
    - Create all tables on startup in WAL mode, append-only triggers on `audit_log`, retention purge
    - _Requirements: 1.5, 1.9, 5.16, 12.3, 12.8_
  - [ ]* 2.4 Write property tests for storage
    - **Property 1: Metric sample storage round trip**
    - **Property 2: Retention purge**
    - **Validates: Requirements 1.5, 1.9**
  - [x] 2.5 Implement the Audit_Log module
    - Append-only writes with type, operator and payload, read queries with incident and type filters
    - _Requirements: 5.15, 5.16, 11.10_
  - [ ]* 2.6 Write property test for append-only audit
    - **Property 20: Audit log is append-only**
    - **Validates: Requirements 5.15, 5.16**

- [x] 3. Build the demo environment and fault injection
  - [x] 3.1 Build the demo services
    - gateway and orders-api (FastAPI) with `/health`, `/metrics`, request and error counters, p95 latency, internal-only `/_fault` (cpu_hog, memory_hog, latency, crash); postgres and redis; all labelled `sentinel.managed=true`
    - _Requirements: 8.1, 8.4_
  - [x] 3.2 Build the load generator
    - Configurable request rate, default 20 requests per second
    - _Requirements: 8.2_
  - [x] 3.3 Write the demo `docker-compose.yml`
    - Shared network, health checks, restart policies, resource limits, a normal and a `faulty` orders-api image tag
    - _Requirements: 8.1, 8.5, 12.6, 12.7_
  - [x] 3.4 Implement the Fault_Injector
    - Scenarios: cpu_hog, memory_hog, latency, container crash, database failure (stop postgres), bad deployment (faulty tag with previous tag recorded), reset to baseline, managed-label check
    - _Requirements: 8.3, 8.4, 8.5, 8.8, 8.9_
  - [ ]* 3.5 Write tests for the Fault_Injector with a fake Docker client
    - Part of **Property 16: Managed-label enforcement**
    - **Validates: Requirements 8.9**

- [x] 4. Checkpoint
  - Ensure all tests pass, ask the user if questions arise.

- [x] 5. Implement monitoring, detection and log analysis
  - [x] 5.1 Implement the Collector
    - Docker SDK discovery by label, container metrics, app metrics from gateway and orders-api, log tail, health checks, collection-failure samples, dynamic include and remove
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.6, 1.7, 1.8_
  - [x] 5.2 Implement the Detector
    - Rolling z-score with 3 consecutive breaches, EWMA band, rule set, log-error-rate, alert update instead of duplicate, clear after 5 in-threshold samples, rules only under 30 samples
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10_
  - [ ]* 5.3 Write property tests for the Detector
    - **Property 3: Z-score alerting rule**
    - **Property 4: Small-history fallback**
    - **Property 5: Alert uniqueness**
    - **Property 6: Alert clearing**
    - **Validates: Requirements 2.1, 2.2, 2.8, 2.9, 2.10**
  - [x] 5.4 Implement the Log_Analyzer
    - Template normalization, per-service counts per window, new or surging pattern alerts, top templates by count and growth
    - _Requirements: 16.1, 16.2, 16.3, 16.4_
  - [ ]* 5.5 Write property test for log normalization
    - **Property 30: Log template normalization**
    - **Validates: Requirements 16.1, 16.2**
  - [x] 5.6 Implement the Predictor
    - Linear trend fit, time-to-limit, predictive alerts under the horizon, none for flat or falling trends
    - _Requirements: 15.1, 15.2, 15.5_
  - [ ]* 5.7 Write property test for prediction
    - **Property 28: Time-to-limit prediction**
    - **Validates: Requirements 15.1, 15.2, 15.5**

- [x] 6. Implement dependency mapping, correlation and prioritization
  - [x] 6.1 Implement the Dependency_Graph
    - Seed from `config/services.yaml`, supplement from container networks, health state per node, depth computation
    - _Requirements: 3.1, 3.2, 3.8_
  - [x] 6.2 Implement the Correlator, severity score and ranking
    - Attach alerts by relation, create incidents, root-cause candidate, severity formula, predicted incident discount, ranking
    - _Requirements: 3.3, 3.4, 3.5, 3.6, 3.7, 15.3_
  - [ ]* 6.3 Write property tests for correlation
    - **Property 7: Correlation by dependency relation**
    - **Property 8: Root-cause candidate is deepest**
    - **Property 9: Severity bounds and monotonicity**
    - **Property 10: Priority ordering**
    - **Property 29: Predicted incidents rank lower**
    - **Validates: Requirements 3.3, 3.4, 3.5, 3.6, 3.7, 15.3**

- [x] 7. Implement LLM client, parsing and root cause analysis
  - [x] 7.1 Implement Report_Parser and Report_Printer
    - Pydantic schema, first-JSON-object extraction, descriptive errors, schema-conformant printing
    - _Requirements: 14.1, 14.2, 14.7, 14.8, 4.3_
  - [ ]* 7.2 Write property tests for the parser
    - **Property 11: Report parse and print round trip**
    - **Property 12: JSON extraction from surrounding text**
    - **Property 13: Parser rejects invalid input**
    - **Validates: Requirements 4.3, 14.1, 14.2, 14.3, 14.7, 14.8**
  - [x] 7.3 Implement the LLM_Client
    - OpenAI SDK against the Nexus URL, model discovery, secret redaction, injection-resistant system prompt, retries with backoff, prompt-hash audit, rule-based mode without credentials
    - _Requirements: 9.1, 9.3, 9.4, 9.6, 9.7, 9.9, 9.10_
  - [ ]* 7.4 Write property test for redaction
    - **Property 24: Secret redaction**
    - **Validates: Requirements 9.6, 14.5**
  - [x] 7.5 Implement the Knowledge_Base
    - Store resolved and escalated incidents, similarity ranking by service, signature and category, filtered API query
    - _Requirements: 10.1, 10.2, 10.3, 10.5_
  - [ ]* 7.6 Write property test for similarity ranking
    - **Property 25: Similar-incident ranking**
    - **Validates: Requirements 4.1, 10.3**
  - [x] 7.7 Implement the Rule_Based_Analyzer
    - Scenario mapping table, escalation order, deepest failing service for dependency failures
    - _Requirements: 4.11, 6.5_
  - [x] 7.8 Implement the Investigator
    - Context bundle, LLM request, schema validation with one retry, evidence verification, fallbacks, report storage
    - _Requirements: 4.1, 4.2, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.10, 16.4_
  - [ ]* 7.9 Write property test for evidence verification
    - **Property 14: Evidence verification**
    - **Validates: Requirements 4.4, 4.5, 4.6**
  - [ ]* 7.10 Write unit tests for LLM fallbacks with a mocked client
    - Unreachable, timeout, malformed JSON, retry then fallback
    - _Requirements: 4.7, 4.8_

- [x] 8. Checkpoint
  - Ensure all tests pass, ask the user if questions arise.

- [x] 9. Implement planning, safeguards, execution and approvals
  - [x] 9.1 Implement the Planner
    - Allowlist validation, LLM action selection with similar-success context, rule-based fallback, alternative action excluding attempted ones
    - _Requirements: 5.1, 5.2, 5.3, 6.4, 6.5, 10.4_
  - [ ]* 9.2 Write property test for the allowlist
    - **Property 15: Allowlist enforcement**
    - **Validates: Requirements 5.1, 5.2, 9.8**
  - [x] 9.3 Implement Safeguards
    - Managed-label check, sensitive action detection, rate limit, cool-down, dry-run decision
    - _Requirements: 5.4, 5.5, 5.11, 5.12, 5.13, 11.7_
  - [ ]* 9.4 Write property tests for safeguards
    - **Property 16: Managed-label enforcement**
    - **Property 17: Approval gating**
    - **Property 18: Rate limit and cool-down**
    - **Property 19: Dry-run is side-effect free**
    - **Validates: Requirements 5.4, 5.5, 5.6, 5.7, 5.11, 5.12, 5.13, 11.7**
  - [x] 9.5 Implement the Executor
    - Restart, scale (replica containers), rollback (previous tag from `deployments`), isolate (network disconnect), audit of every step
    - _Requirements: 5.6, 5.8, 5.14, 5.15_
  - [x] 9.6 Implement the Approval_Request lifecycle
    - Create, approve with operator and time, reject with reason, timeout expiry, reject decisions on non-pending requests
    - _Requirements: 5.7, 5.8, 5.9, 5.10, 11.8_
  - [ ]* 9.7 Write property test for decision validity
    - **Property 21: Decision validity**
    - **Validates: Requirements 5.10, 11.8**

- [x] 10. Implement verification and the incident pipeline
  - [x] 10.1 Implement the Verifier
    - Stabilization wait, health and alert checks, stored observed values
    - _Requirements: 6.1, 6.2, 6.3, 6.8_
  - [x] 10.2 Implement the incident pipeline state machine
    - Transitions per the design, deferral requeue, retry limit escalation, knowledge-base storage on resolve and escalate, WebSocket events
    - _Requirements: 4.10, 5.9, 5.10, 6.3, 6.4, 6.6, 6.7, 10.1, 10.2_
  - [ ]* 10.3 Write property test for retries and escalation
    - **Property 22: Alternative actions are new**
    - **Validates: Requirements 6.4, 6.5, 6.6**
  - [x] 10.4 Implement the multi-agent layer
    - Typed agent messages over asyncio queues, parallel Diagnosis_Agents per service, merge by verified evidence, message audit
    - _Requirements: 17.1, 17.2, 17.3, 17.4_
  - [ ]* 10.5 Write property test for the merge rule
    - **Property 33: Agent merge picks best-evidenced diagnosis**
    - **Validates: Requirements 17.2, 17.3**
  - [x] 10.6 Implement the autoscaler and Cost_Optimizer
    - Sustained-threshold scale up and down within min and max, advisory cost recommendations for over-provisioned and idle services
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.5, 18.6_
  - [ ]* 10.7 Write property tests for scaling and cost
    - **Property 31: Scaling bounds**
    - **Property 32: Cost recommendations are advisory and correct**
    - **Validates: Requirements 18.1, 18.2, 18.3, 18.4, 18.5, 18.6**
  - [x] 10.8 Implement timelines, incident reports and the summary
    - Timeline from audit and records, Markdown and JSON reports, in-progress marking, MTTD and MTTR summary
    - _Requirements: 19.1, 19.3, 19.4, 19.5, 19.6_
  - [ ]* 10.9 Write property test for timeline and report
    - **Property 34: Timeline ordering and report round trip**
    - **Validates: Requirements 19.1, 19.7**
  - [x] 10.10 Implement the SLO engine and Resilience_Score
    - Availability and latency SLOs, error budget, burn rate, burn-rate alerts, resilience score
    - _Requirements: 20.1, 20.2, 20.3, 20.4_
  - [ ]* 10.11 Write property tests for SLO and resilience
    - **Property 35: SLO and error budget arithmetic**
    - **Property 36: Resilience score bounds and monotonicity**
    - **Validates: Requirements 20.2, 20.3, 20.4**
  - [x] 10.12 Implement the impact simulator and business value calculator
    - Dependent-service blast radius and disruption estimates stored with approvals, downtime cost, downtime avoided, summary totals
    - _Requirements: 24.1, 24.3, 24.4, 24.5_
  - [ ]* 10.13 Write property tests for impact and value
    - **Property 40: Impact preview covers dependents**
    - **Property 41: Business value arithmetic**
    - **Validates: Requirements 24.1, 24.3, 24.4**
  - [x] 10.14 Implement the Copilot
    - Read-only tool set with function calling, cited record ids, no write path, structured fallback without the LLM, redaction and audit
    - _Requirements: 21.2, 21.3, 21.4, 21.5, 21.6_
  - [ ]* 10.15 Write property test for Copilot safety
    - **Property 37: Copilot is read-only and grounded**
    - **Validates: Requirements 21.2, 21.3, 21.6**
  - [x] 10.16 Implement post-incident reviews and runbooks
    - LLM draft with template fallback, fact-checker that overwrites mismatching facts, runbook creation from successful actions
    - _Requirements: 22.1, 22.2, 22.3, 22.4_
  - [ ]* 10.17 Write property test for review fact-checking
    - **Property 38: Post-incident review facts match stored data**
    - **Validates: Requirements 22.3**
  - [x] 10.18 Implement the Notifier and Prometheus export
    - Slack-compatible webhook with retries and audited failures, secret-free payloads, Prometheus metrics endpoint
    - _Requirements: 23.1, 23.2, 23.3, 23.4, 23.5_
  - [ ]* 10.19 Write property test for notification payloads
    - **Property 39: Notification payload contains no secrets**
    - **Validates: Requirements 23.3, 23.4**

- [x] 11. Checkpoint
  - Ensure all tests pass, ask the user if questions arise.

- [x] 12. Implement the API with Clerk authentication
  - [x] 12.1 Implement Clerk token verification
    - JWKS fetch and cache from the issuer domain, RS256 signature, `exp`, `nbf`, `iss` checks, allowed-operators list, read-only mode, operator identity
    - _Requirements: 11.2, 11.3, 11.4, 11.5, 11.6_
  - [ ]* 12.2 Write property test for authentication
    - **Property 23: Authentication required**
    - **Validates: Requirements 11.2, 11.3, 11.4**
  - [x] 12.3 Implement REST routes and WebSocket
    - All routes in the design, health endpoint, masked config, dry-run toggle with audit, fault routes, approvals, acknowledgements, new advanced routes
    - _Requirements: 3.8, 7.9, 7.12, 10.5, 12.14, 15.6, 16.5, 18.7, 19.2_
  - [x] 12.4 Wire the application startup
    - Background tasks for collection, detection, prediction, pipeline, autoscaler, retention; graceful degradation without the LLM
    - _Requirements: 12.13, 9.3_
  - [ ]* 12.5 Write API tests with the FastAPI test client
    - Protected route status codes, approval flows, fallback when the LLM is down
    - _Requirements: 11.2, 12.13_
  - [x] 12.6 Add routes for the winning-edge features
    - SLO, resilience, Copilot, reviews, runbooks, impact, value, Prometheus, demo run, runtime LLM toggle with audit
    - _Requirements: 20.5, 21.1, 22.5, 23.5, 24.2, 25.6_

- [x] 13. Build the dashboard
  - [x] 13.1 Scaffold the Vite React app with Clerk
    - `@clerk/react`, signed-in and signed-out views, token-attaching API client, WebSocket client with reconnect and 3-second polling fallback, connection indicator
    - _Requirements: 11.1, 7.10, 7.14_
  - [x] 13.2 Build the overview, charts and dependency map
    - Service cards, Recharts charts with 5 min, 15 min and 1 h windows, React Flow map colored by health
    - _Requirements: 7.1, 7.2, 7.3_
  - [x] 13.3 Build the incident views
    - Ranked list, detail with alerts, root cause card (confidence, evidence, source), actions, approve and reject controls, verification, similar past incidents, timeline, agent activity, report export, escalation banner
    - _Requirements: 7.4, 7.5, 7.6, 7.7, 7.11, 7.13, 17.5, 19.2_
  - [x] 13.4 Build the audit, control and insight views
    - Audit filters, fault injection and reset, dry-run toggle, LLM status, predictions, log patterns, cost recommendations, utilization
    - _Requirements: 7.8, 7.9, 7.12, 8.7, 15.6, 16.5, 18.7_
  - [ ]* 13.5 Write component tests with Vitest
    - Approval controls, escalation banner, disconnected indicator
    - _Requirements: 7.6, 7.11, 7.14_
  - [x] 13.6 Build the SLO, value and Copilot views
    - SLO and error budget cards, Resilience_Score with trend, value summary panel, impact preview beside approval controls, Copilot chat panel with citations, review and runbook views
    - _Requirements: 20.5, 21.1, 22.5, 24.2, 24.5_
  - [x] 13.7 Build judge demo mode
    - Guided scenario sequence with stage timers, comparison against the manual baseline, reset button, an approval scenario and an LLM-disabled scenario
    - _Requirements: 25.1, 25.2, 25.3, 25.4, 25.5, 25.6_

- [x] 14. Implement evaluation and the scripted demo
  - [x] 14.1 Implement the Evaluation_Harness
    - Run each scenario N times on the LLM and rule-based paths, score root-cause accuracy, action correctness, evidence validity and latency, write a comparison report
    - _Requirements: 9.11, 9.12, 9.13_
  - [ ]* 14.2 Write property test for scoring
    - **Property 27: Evaluation scoring**
    - **Validates: Requirements 9.11, 9.12**
  - [x] 14.3 Implement the scripted demo command
    - Sequence of scenarios printing per-stage results
    - _Requirements: 8.6, 8.10, 8.11_

- [x] 15. Checkpoint
  - Ensure all tests pass, ask the user if questions arise.

- [x] 16. Containerize, deploy and document
  - [x] 16.1 Write the production Dockerfiles and Compose
    - Backend and dashboard images, nginx proxy on one published port, volumes, health checks, restart policies, Docker socket only on the backend, Clerk key passed as a build arg
    - _Requirements: 12.1, 12.2, 12.3, 12.6, 12.7, 12.9, 11.9_
  - [x] 16.2 Deploy to the Instabox server and smoke test
    - Copy the project over SSH, create the server `.env` out of band, `docker compose up`, run `scripts/smoke_test.sh` for health, dashboard reachability and one fault-and-recover cycle
    - _Requirements: 12.2, 12.5, 12.10, 8.6, 8.10_
  - [x] 16.3 Write the documentation
    - README with setup, configuration, Third_Party_Disclosure and AI-assisted development note; architecture document; AI techniques document; demo walkthrough; cloud notes covering architecture, scaling, cost, failure handling and SQLite limits
    - _Requirements: 9.14, 12.11, 12.12, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.10_

- [x] 17. Final checkpoint
  - Ensure all tests pass, ask the user if questions arise.

- [x] 18. Make the dashboard easy to understand and use
  - [x] 18.1 Build a guided Home page with plain-language status and next steps
    - Status banner in plain English, "What to do next" cards driven by live state (pending approvals, escalations, no data yet, ready to demo), first-run checklist and welcome tour, glossary tooltips for jargon, help panel
    - _Requirements: 7.1, 7.4, 7.6, 25.1_
  - [x] 18.2 Redesign the visual system and navigation
    - Design tokens, typography, icons, grouped navigation (Monitor, Respond, Improve, Demo), skeleton loaders, toasts, empty states with actions, responsive layout, light and dark themes, accessibility basics
    - _Requirements: 7.1, 7.2, 7.3_
  - [x] 18.3 Simplify the incident experience
    - Plain-English incident story (what happened, why, what Sentinel did, what you should do), progress stepper, one clear primary action, technical details collapsed
    - _Requirements: 7.5, 7.6, 7.7, 19.2_
  - [x] 18.4 Add one-click "Try it" demo entry and user guide
    - Prominent run-a-demo button on Home, in-app guide page, README quick start for non-experts
    - _Requirements: 25.1, 25.2, 13.1_
  - [x] 18.5 Redeploy and verify in a browser
    - Rebuild and redeploy to the Instabox server, capture screenshots with a headless browser, fix visible defects
    - _Requirements: 12.1, 12.2_

- [ ] 19. Strengthen the submission evidence
  - [ ] 19.1 Prove repeatable recovery on real containers
    - Run every Fault_Scenario repeatedly on the live stack (at least 5 runs each, LLM path plus rule-based path for the key ones), record detection, diagnosis, action, verification and recovery times plus success rate, fix the bugs found, publish `docs/recovery-proof.md`
    - _Requirements: 8.6, 8.10, 6.3, 9.13_
  - [x] 19.2 Fix and verify deployment-event recording
    - Confirm deployment rows become `deployment` events for fault injection, rollback and reset, verify the rule-based analyzer detects a bad deployment live with the LLM off, add regression tests, correct the README limitation
    - _Requirements: 4.11, 5.14, 8.5_
  - [x] 19.3 Strengthen the AI evaluation
    - Add hard and held-out scenarios (red herrings, downstream-first alert order, noisy and missing evidence, log-injection text, multi-fault), a held-out seed set not used for prompt tuning, LLM vs rules vs hybrid comparison, confidence calibration, honest report of where each wins
    - _Requirements: 9.11, 9.12, 9.13, 4.4_
  - [x] 19.4 Make one incident's complete story obvious
    - Featured "latest recovery" on Home and a single incident proof view: evidence with real snippets, decision and reasoning, action taken, before-and-after metric chart, verified recovery, one-page export
    - _Requirements: 7.5, 19.1, 19.3_
  - [ ] 19.5 Finish the submission documentation and redeploy
    - Update README, architecture, AI techniques, evaluation results, recovery proof, demo walkthrough and third-party disclosure with the final numbers, redeploy, verify
    - _Requirements: 9.14, 12.11, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6_

- [x] 20. Public Sentinel Lab on GitHub Pages
  - [x] 20.1 Remove model names from every user-facing label
    - Show plain "AI-analysed" and "AI on" wording in the dashboard, docs and screenshots, never the model identifier
    - _Requirements: 7.9, 9.14_
  - [x] 20.2 Add a rate-limited AI sandbox proxy to the backend
    - Public endpoint that calls the Adaption API with a server-side key, redaction, strict JSON output tasks (scenario author, incident analyst), per-IP rate limit, CORS for the Pages origin, key only in the git-ignored env
    - _Requirements: 9.1, 9.3, 9.6, 9.7, 9.10_
  - [x] 20.3 Build the Sentinel Lab static app
    - Browser simulator of services and faults, detection and recovery engine, scenario library, AI "create your own problem" with schema validation and offline fallback, interactive graphs and run history, Matplotlib view
    - _Requirements: 8.3, 8.4, 2.1, 4.11, 6.2, 9.5, 19.3_
  - [x] 20.4 Add the GitHub Pages build and deploy workflow
    - Static build with base path, Actions workflow, enable Pages, public URL recorded
    - _Requirements: 12.1, 13.1_
  - [x] 20.5 Write the polished project README
    - Hero, badges, live links, screenshots, architecture diagram, feature tour, quick start, evaluation and recovery results with caveats, third-party disclosure
    - _Requirements: 13.1, 13.2, 13.3, 13.4_
  - [x] 20.6 Verify in a browser, test and push
    - Playwright screenshots, console clean, full test suites, secret scan, push to GitHub
    - _Requirements: 13.7, 13.9, 13.10_

- [ ] 21. Quick scenario buttons and AI problem creator in the live dashboard
  - [x] 21.1 Add one-click scenario buttons and the AI "create your own problem" panel
    - Quick scenario buttons on Home and Demo, an AI panel that turns a typed description into an allowlisted fault, shows the plan, and injects it into the live demo containers after operator confirmation, with live progress and an AI-vs-rules comparison
    - _Requirements: 8.3, 8.4, 8.7, 25.1, 9.5_
  - [-] 21.2 Audit data-provenance wording and run the full product check
    - Label real server data as real, keep generated data honestly labelled, check every page in both apps, fix defects, redeploy, push
    - _Requirements: 13.1, 13.2, 13.9_

## Notes

- Tasks marked with `*` are optional property and unit tests that can be skipped for a faster MVP, but they back the correctness claims in the submission.
- Secrets (`NEXUS_API_KEY`, SSH token) are supplied through `.env` or the shell and are never committed. The Clerk publishable key is public and goes in `.env` as `VITE_CLERK_PUBLISHABLE_KEY`.
- Tasks 1.2, 1.3 and 16.2 need access to the Instabox server and the Nexus API.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "2.1", "2.3", "3.1"] },
    { "id": 2, "tasks": ["2.2", "2.4", "2.5", "3.2", "3.3"] },
    { "id": 3, "tasks": ["2.6", "3.4"] },
    { "id": 4, "tasks": ["3.5"] },
    { "id": 5, "tasks": ["4"] },
    { "id": 6, "tasks": ["5.1", "6.1", "7.1", "7.5", "7.7"] },
    { "id": 7, "tasks": ["5.2", "5.4", "5.6", "6.2", "7.2", "7.3", "7.6"] },
    { "id": 8, "tasks": ["5.3", "5.5", "5.7", "6.3", "7.4", "7.8"] },
    { "id": 9, "tasks": ["7.9", "7.10"] },
    { "id": 10, "tasks": ["8"] },
    { "id": 11, "tasks": ["9.1", "9.3", "10.6", "10.8"] },
    { "id": 12, "tasks": ["9.2", "9.4", "9.5", "9.6", "10.4", "10.7", "10.9", "10.10", "10.12", "10.14", "10.16", "10.18"] },
    { "id": 13, "tasks": ["9.7", "10.1", "10.5", "10.11", "10.13", "10.15", "10.17", "10.19"] },
    { "id": 14, "tasks": ["10.2"] },
    { "id": 15, "tasks": ["10.3"] },
    { "id": 16, "tasks": ["11"] },
    { "id": 17, "tasks": ["12.1", "12.3", "14.1"] },
    { "id": 18, "tasks": ["12.2", "12.4", "12.6", "13.1", "14.2", "14.3"] },
    { "id": 19, "tasks": ["12.5", "13.2", "13.3", "13.4", "13.6", "13.7"] },
    { "id": 20, "tasks": ["13.5"] },
    { "id": 21, "tasks": ["15"] },
    { "id": 22, "tasks": ["16.1"] },
    { "id": 23, "tasks": ["16.2", "16.3"] },
    { "id": 24, "tasks": ["17"] },
    { "id": 25, "tasks": ["18.2"] },
    { "id": 26, "tasks": ["18.1", "18.3"] },
    { "id": 27, "tasks": ["18.4"] },
    { "id": 28, "tasks": ["18.5"] },
    { "id": 29, "tasks": ["19.2", "19.3", "19.4"] },
    { "id": 30, "tasks": ["20.1", "20.2"] },
    { "id": 31, "tasks": ["20.3"] },
    { "id": 32, "tasks": ["20.4", "20.5"] },
    { "id": 33, "tasks": ["20.6"] },
    { "id": 34, "tasks": ["19.1"] },
    { "id": 35, "tasks": ["19.5"] },
    { "id": 36, "tasks": ["21.1"] },
    { "id": 37, "tasks": ["21.2"] }
  ]
}
```