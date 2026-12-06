# Live-server runs (Step B2, 2026-12-06)

**These are real runs on real containers**, not simulator output: the Instabox server (`trivora`) running the production compose stack (postgres, redis, orders-api, gateway, load-generator, backend, dashboard). Each fault was injected into the live demo containers through the Docker socket, and the live Sentinel backend detected, diagnosed, remediated and verified it. Raw logs are in the git-ignored `.deploy-logs/` (`e2e_b2.log`, `b2_sandbox.log`, `b2_aifault.log`, `b2_aifault2.log`). The Lab, the dashboard screenshots and `runs.jsonl` / `runs.csv` are separate data sets; nothing here comes from them.

How they were run: `scripts/e2e_live.sh cpu_hog latency crash`, which runs `python -m sentinel.demo --in-process` inside the backend container (no authentication bypass on the public endpoint; nothing is exposed). Manual response baseline: 900 s. Verify is 30 s because `STABILIZATION_SECONDS` is 30.

## Scenario timings (seconds, one run each, diagnosis source `llm`, outcome `resolved`)

| Scenario | detect | diagnose | decide | act | verify | **total to recovery** | Actions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| cpu_hog | 0.0 | 10.9 | 0.5 | 0.5 | 30.0 | **41.9** | restart orders-api (incident 80) |
| latency | 1.6 | 12.0 | 0.6 | 6.0 | 30.0 | **50.2** | restart orders-api (incident 81) |
| crash | 2.8 | 12.3 | 0.5 | 0.2 | 30.0 | **45.7** | restart orders-api (incident 82) |

All three were 94 to 95 % faster than the 900 s manual baseline. The diagnosis came from the hosted LLM in every run (not the rule-based fallback). Earlier live runs of the same scenarios (`docs/deployment-log.md`, Task 21.2 part B) gave 40.5, 51.4 and 45.1 s.

## AI-authored fault path (the dashboard `/create` page)

1. **Author.** From the dashboard origin (curl on the server through nginx, `Origin` and `Host` set to the public dashboard URL) `POST /api/sandbox/author` with 'my orders API gets very slow under load after the afternoon release' returned 200 in 5.7 s with a valid scenario: `orders-api`, `bad_deploy`, gradual, fixes rollback/scale/restart.
2. **Analyze.** `POST /api/sandbox/analyze` with data built from that scenario (4 snapshots, up to 6 log lines; `Host` rewritten to `127.0.0.1` with `X-Forwarded-Host`, as the Instabox edge does) returned 200 in 5.9 s: `bad_deploy`, `orders-api`, `rollback`, confidence 0.92. One earlier identical call hit the 17.5 s upstream budget and returned 502 (generic error); the retry succeeded.
3. **No leaks, rate limit.** The API key and the model name were not in any of 14 responses (bodies and headers). Ten rapid repeats from one address gave 400 x 4, then 429 x 6 with `Retry-After`. A foreign `Origin` gave 403.
4. **Injection.** The Create page maps `bad_deploy` to the real `bad_deployment` fault on `orders-api`. One `FaultInjector.inject('bad_deployment', 'orders-api', source='ai', note=...)` ran in the backend container. Audit entry 2561 (`fault_injected`): operator `e2e-ai-check`, `source: ai`, note 'AI-authored: Orders API Latency Spike Post-Deploy. bad deploy on orders-api, injected as bad_deployment on orders-api.' (no secrets, under 200 characters).
5. **Recovery.** Incident 85: diagnosis `llm` `bad_deployment` on `orders-api`, confidence 0.9, action `rollback orders-api` (approved in-process, as the guided demo does), **resolved, TTR 50.9 s** (54.5 s after the injection).
6. **Only managed demo containers touched.** Containers whose id, start time, state, image or network changed during the run: `orders-api` only. Injection into `sentinel-backend`, `sentinel-dashboard` and `redis` was refused with `FaultError ... has no fault endpoint` before any Docker call.

### A failed attempt, kept for honesty

A first AI-path run injected `latency` on `orders-api` (the mapping of a pool-exhaustion description). Incident 84 **escalated** after three actions (`restart postgres`, `isolate postgres`, `restart gateway`). The LLM diagnosed `dependency_failure` on postgres (confidence 0.7) from events of an unrelated incident (83): a signed-in operator had run the `database_failure` demo from the public dashboard about two minutes earlier, inside the 5-minute evidence window. This is the known LLM plan-quality weakness (`docs/deployment-log.md`, Remaining issues 1), not a defect in the AI path itself. The audit trail shows the `isolate` was approved by that operator, then the retry limit was reached. It is counted as a failed run, not removed.
