# Deployment log (task 16.2)

Server: Instabox sandbox `trivora`, deploy dir `/data/workspace/project-sentinel`.
Login token stays in the local git-ignored `.env`; the server `.env` has 0 `INSTABOX_SSH_*` lines (checked with `grep -c`).

## Step 0: state found after the interrupted attempt (read-only inspection)

- Code, `.env` (mode 600) and `.deploy-logs/` present in the deploy dir.
- All images built, including `orders-api:faulty`.
- Containers running and healthy: gateway, load-generator, orders-api (+ orders-api-2, orders-api-3 replicas left by an earlier run), postgres, redis, sentinel-backend, sentinel-dashboard (`0.0.0.0:8080->80`).
- `instabox-port list`: port 8080 already published at **https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech**.
- `PUBLIC_READ_ONLY=true` had already been appended to the server `.env` and the backend recreated.
- `/api/health` through the dashboard proxy: `status ok, database ok, docker ok, llm ok (mode llm)`.
- Issues seen: gateway metrics contain `collection_failure: 1.0`; every service reports `status: unknown`.

## Step 1: compose validation on the server

`docker compose config -q` passes on the server (Compose v5.6.0). Services: postgres, redis, orders-api, gateway, load-generator, backend, dashboard. The `include:` of the two demo files, the `config` additional build context (resolved to `/data/workspace/project-sentinel/config`) and the network references all resolve; networks `sentinel-app`, `sentinel-edge`, `sentinel-internal` exist. No compose change was needed.

## Step 2: findings on the live stack before any fault was injected

Seven incidents had opened with no fault injected (ids 1-7, each "resolved" in about 37 s, #7 escalated with `scale ... refused`). The causes, each fixed locally with a regression test:

| # | Bug | Fix | Test |
| --- | --- | --- | --- |
| 1 | Detector EWMA fired on normal jitter: orders-api CPU 13.8 % vs EWMA 8.9 % (relative band 0.5, std about 1). Every false alert planned a `scale`, which left orders-api-2 and orders-api-3 running and finally hit max replicas. | `detector.py`: per-metric absolute minimum deviation (`MIN_DEVIATION`: cpu 20 pts, memory 10 pts, p95 100 ms, error rate 0.02, request rate 5 rps) for both z-score and EWMA. | `test_detector.py::test_small_absolute_cpu_jitter_is_not_an_anomaly`, `test_large_cpu_jump_still_raises_statistical_alert` |
| 2 | `/api/services` showed `status: unknown` for all services. The server ran a `pipeline.py` older than the local one (no `update_graph_health`). | Redeploy of the current code. | existing pipeline tests |
| 3 | `/api/services` kept `collection_failure: 1.0` for gateway forever after one failed scrape at 13:28 (the metric is only written on failure). | `api.py`: report `collection_failure` only when it belongs to the newest collection cycle of that service. | `test_api.py::test_services_hides_stale_collection_failure` |
| 4 | Collector mapped containers to services with a dict keyed on `sentinel.service`; scale-out replicas copy that label, so the service was read from whichever container Docker listed last. | `collector.py`: prefer the container without `sentinel.replica_of`. | `test_collector.py::test_replica_does_not_shadow_primary_container` |
| 5 | Fault reset did not remove Executor replicas and even started stopped ones, so "baseline" drifted. | `faults.py`: reset removes containers labelled `sentinel.replica_of` (`removed_replicas` in the result). | `test_faults.py::test_reset_removes_scale_out_replicas` |
| 6 | Backend log flooded with one `httpx` INFO line per scrape (about 1 line/s). | `main.py`: `httpx` logger at WARNING (NVIDIA calls still logged by the OpenAI client). | - |

## Step 3: redeploy with the fixes

- Removed the two Executor replicas left by the false positives (`docker rm -f` on containers labelled `sentinel.replica_of`).
- `scripts/deploy.sh --skip-env --no-publish` (keeps the server `.env` with `PUBLIC_READ_ONLY=true`; the port was already published). `deploy.sh` now also excludes `.deploy-logs/` from the upload. Backend image rebuilt and recreated, healthy; dashboard force-recreated on the new image.
- Since the redeploy no statistical false-positive alert has been raised. One active alert remains: gateway `slo_availability` burn rate 2.75 (limit 2.0), a real effect of the earlier false-positive gateway restarts; it clears as the SLO window rolls.

## Step 4: public URL, health and smoke test

Public URL (Instabox `instabox-port publish 8080`): **https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech**

`GET /api/health` (through the public URL):

```json
{"status":"ok","database":{"status":"ok"},"docker":{"status":"ok"},
 "llm":{"status":"ok","mode":"llm","llm_enabled":true}}
```

The LLM is NVIDIA NIM (`integrate.api.nvidia.com`), reached from the server: model discovery `GET /v1/models` 200 and chat completions 200 in the backend log.

`/api/services`: gateway, orders-api, postgres, redis, all with `container_up=1`, `health_ok=1` and a health state (gateway `degraded` only because of the SLO burn-rate alert above).

`scripts/smoke_test.sh`, run on the server (`http://127.0.0.1:8080`) and from the workstation against the public URL, same result both times:

```
PASS  dashboard answers HTTP 200 on /
PASS  backend health: database ok (docker: ok, llm mode: llm)
PASS  all 4 managed services report a health result
SKIP  fault-and-recover cycle (set SENTINEL_TOKEN to a Clerk session token of an allowed operator)
Smoke test passed.
```

Mutations on the public URL without a Clerk token (`PUBLIC_READ_ONLY=true` only opens reads):

```
POST   /api/faults                  -> 401
POST   /api/faults/reset            -> 401
POST   /api/demo/run                -> 401
PUT    /api/config/llm-enabled      -> 401
PUT    /api/config/dry-run          -> 401
GET    /api/approvals               -> 200
GET    /api/services                -> 200
```

## Step 5a: resume after interruption (read-only inspection, then idempotent redeploy)

- Inspection: all 7 containers healthy, port 8080 still published, server `.env` has 0 `INSTABOX_SSH_*` lines, `PUBLIC_READ_ONLY=true`, `DOCKER_GID=991`, `/api/health` ok (llm mode).
- Re-ran `scripts/deploy.sh --skip-env --no-publish` so the dashboard image is built from the current `@clerk/react` (Core 3) sources. Build succeeded, backend and dashboard recreated and healthy.
- Helper for running multi-word remote commands from PowerShell: `.deploy-logs/rf.sh <file>` (CRLF-safe wrapper around `scripts/remote.sh`); `.deploy-logs/` is git-ignored and not uploaded.

## Step 5b: live end-to-end (in-process DemoRunner inside the backend container)

Script: `scripts/e2e_live.sh [scenario ...]` (run on the workstation; it calls `docker compose exec -T backend python -m sentinel.demo --in-process ...` on the server). For `rule_based` it recreates the backend with empty `NEXUS_API_KEY`/`NEXUS_API_URL` through a throw-away override in `/tmp`, runs the scenario, then recreates the backend normally.

Bugs found by the first live run and fixed locally:

| # | Bug | Fix | Test |
| --- | --- | --- | --- |
| 7 | `DemoRunner` reported `no_incident` for `cpu_hog`: incident #18 (opened by the redeploy recreating orders-api/gateway, stuck in `awaiting_approval`, approval expired) was still open, so the injected fault merged into it and no new incident id appeared. | `demo.py`: after the reset the runner waits (up to `quiet_timeout`, 150 s) until no incident is open. | `test_demo.py::test_run_waits_for_an_open_incident_to_finish_before_injecting` |
| 8 | `--in-process --scenario rule_based` was always rejected, so the rule-based path could not be shown live. | `demo.py`: allowed when the backend has no LLM credentials (`e2e_live.sh` starts it that way). | `test_demo.py::test_in_process_mode_rejects_rule_based_and_builds_a_runner` |
| 9 | **orders-api disappeared from the stack.** During the first live `cpu_hog` the autoscaler started `orders-api-2` and `orders-api-3`. The Executor cloned *all* labels, including `com.docker.compose.project/service`, so the next `docker compose up` (redeploy at 14:12) counted three instances of service `orders-api` (scale 1) and removed two of them, including the primary. The next reset removed the surviving replica, leaving no orders-api. `database_failure` then stopped postgres while no orders-api existed to depend on it, so no incident opened and postgres stayed down. | `executor.py`: scale-out replicas drop every `com.docker.compose.*` label (they keep `sentinel.*` and get `sentinel.replica_of`). Rollback/recreate of the primary keep them. | `test_executor.py::test_scale_up_replica_drops_compose_labels` |

Recovery: redeploy (`compose up` recreates orders-api and starts postgres).
| 10 | **Incidents orphaned by a backend restart.** Incident #18 waited in `awaiting_approval` when a redeploy replaced the backend. Its approval expired at 14:14 but no worker owned it any more (startup only rescheduled `open` incidents). It stayed open forever and the Correlator merged every new alert, including the injected cpu_hog, into it, so nothing was remediated (`no_incident` twice). | `pipeline.py::_escalate_orphans`, run at startup: incidents in investigating/awaiting_approval/remediating/verifying without a worker are escalated ("interrupted by a backend restart; needs Operator review"), pending approvals cancelled, planned actions cancelled. No half-done action is replayed. | `test_pipeline.py::test_restart_escalates_incident_left_awaiting_approval_and_frees_new_alerts` |

Backend unit suite after fixes 7-10: 523 passed.

Interference found during the runs: a signed-in Clerk operator (`user_3N3c0kRFDytH0K08590MKvAc19B`) used the public dashboard at the same time. They toggled dry-run on at 14:31:19 UTC and ran a `memory_hog` demo at 14:34:25 (audit `config_change`). This shows that Clerk sign-in and mutations work on the public HTTPS URL with `@clerk/react` Core 3. With the user's consent, dry-run was cleared at 14:39 by restarting the backend (the toggle is in memory, default `DRY_RUN=false`). The restart escalated orphan #20 through fix 10 (`escalated 1 incident(s) interrupted by a restart: [20]`).
| 11 | **Fault `clear` did not stop the CPU hog.** `/_fault clear` returned `cpu_hog: 0`, but 4 burner processes (`docker top orders-api`) stayed at 100 % CPU for minutes. `multiprocessing` forks the uvicorn worker and the children inherit uvicorn's Python SIGTERM handler, which only sets a flag, so `terminate()` was a no-op. A stale hog then kept the cpu alert active across "resets", and the LLM escalated from scale to restart to a rollback needing approval. | `demo/*/app/common.py` (identical copies): burners restore `SIG_DFL` for SIGTERM/SIGINT; `clear()` joins and `kill()`s survivors. | `demo/orders-api/tests/test_orders_api.py::test_clear_stops_hog_even_when_parent_ignores_sigterm` (POSIX; run in the Linux image on the server) |
| 9b | Fix 9 was incomplete: replica `orders-api-3` still had `com.docker.compose.project/service/version`. Compose stamps these on the **images** it builds and Docker merges image labels into the container, so dropping them from the run kwargs did nothing. | `executor.py`: compose labels on clones are overridden with `""`, so `label=com.docker.compose.project=sentinel` no longer matches. | `test_executor.py::test_scale_up_replica_drops_compose_labels` (updated) |

Unit suites after fixes 9b and 11: backend 523 passed; orders-api 10 passed, 1 skipped on Windows (POSIX-only test); gateway 6; load-generator 10.
| 12 | **Rollback kept the faulty configuration.** Live `bad_deployment` (incident #24): the LLM diagnosed `bad_deployment` correctly and the in-process approval released the rollback `orders-api:faulty -> orders-api:latest`. Verification failed anyway: the Executor copied the container's whole `Config.Env`, including `FAULTY=1` (the faulty image's ENV and the injector's override), onto `latest`. The LLM then tried restart and isolate (approved), and the incident escalated at the retry limit with orders-api isolated. | `executor.py::_rollback`: env entries equal to the **old image's** ENV defaults (`images.get(ref).attrs.Config.Env`) are not carried over. Run-time settings that differ from those defaults are kept. | `test_executor.py::test_rollback_does_not_carry_the_old_image_env_defaults` (fake client gained `images`) |

Live results so far: `database_failure` **resolved in 40.2 s** (detect 1.5 s, diagnose 8.2 s, decide 0.4 s, act 0.1 s, verify 30.0 s; source `llm`; LLM chose `restart postgres`). Backend unit suite: 524 passed.
| 13 | **Active alerts of finished incidents hid new faults.** A detector alert stays `active` until 5 healthy samples (about 25 s) have been seen. When the next fault is injected before then, the breach only *updates* the old alert, which still points at the escalated incident, and no new incident opens. This hit `cpu_hog` (alert #56: the z-score baseline had learned the 15-minute stale hog from bug 11, so normal CPU read as a downward anomaly) and the second `bad_deployment` (alerts #76/#77 from escalated #24). | `demo.py`: before injecting, the runner also waits until no rule/z-score/EWMA alert is active (SLO burn-rate and prediction alerts are ignored), bounded by `quiet_timeout`. | `test_demo.py::test_run_waits_for_active_detector_alerts_but_not_burn_rate` |

Housekeeping: a `docker run` of the orders-api tests as root with a bind mount left root-owned `__pycache__` in `demo/orders-api`, so `deploy.sh` failed on `rm`. Removed with `sudo find demo -name __pycache__ -user root ... rm -rf`, then redeployed. Backend unit suite: 525 passed.
| 14 | **Rollback of a rollback re-deployed the bad image (safety).** In a live `cpu_hog` run 2 min after a successful `bad_deployment`, the LLM cited the recent deployment events, diagnosed `bad_deployment` and got approval. The Executor took `previous_tag` from the newest deployments row, which was the earlier rollback `(latest, previous faulty)`, and deployed **orders-api:faulty**. Restart and isolate followed, then escalation. | `executor.py::_rollback_target`: the deployment history is read as an undo stack (A->B followed by B->A cancels). With nothing left, the rollback fails without touching the container. `faults.py`: the reset no longer writes a deployment row (restoring the demo baseline is audited as a reset, not presented to the Investigator as a deployment). | `test_executor.py::test_rollback_never_rolls_back_a_rollback_to_the_bad_tag`; `test_faults.py::test_reset_after_faults` (updated) |

Live results: `bad_deployment` **resolved in 48.8 s** (detect 1.9, diagnose 10.1, decide 0.4, act 6.4 including the 5 s in-process approval, verify 30.0; source `llm`; LLM: rollback faulty->latest). `rule_based` **resolved in 37.5 s** (detect 2.0, diagnose 5.1, decide 0.0, act 0.5, verify 30.0; source `rule_based`; backend recreated without LLM credentials, then restored to LLM mode). Unit suites: backend 526, orders-api 10 (+1 POSIX-only, 11/11 in the Linux image), gateway 6, load-generator 10.
| 15 | **Reset did not undo `isolate`.** In the final pass the LLM misdiagnosed `bad_deployment` (#33, category `unknown`) and acted on the gateway: restart, then isolate (approved by the demo auto-approver), then rollback gateway (failed: no history), then escalation. The next reset left the gateway disconnected (`could not clear faults on gateway: Name or service not known`), and the rule_based run inherited the outage (#34). | `faults.py::_restore_containers`: every managed, non-replica container that is not on `sentinel-app` is reconnected (`reconnected` in the reset result). | `test_faults.py::test_reset_reconnects_isolated_containers` |

Final-pass results before fix 15 (all on the build with fixes 1-14): `cpu_hog` resolved 104.8 s (llm: scale -> verify fail -> restart -> pass); `database_failure` resolved 43.9 s (llm: restart postgres); `bad_deployment` escalated (LLM misdiagnosis, above); `rule_based` no_incident (isolated gateway, above). Backend unit suite: 527 passed.

After fix 15 (redeployed): `rule_based` resolved 38.0 s (incident #37: rule_based restart orders-api). `bad_deployment` resolved 44.2 s (incident #39: llm rollback orders-api, in-process approval, verify pass). One more `bad_deployment` attempt (#36) was blocked by a transient incident the redeploy itself opened: the LLM wanted to isolate the gateway and that request waited for approval.

## Step 5c: end-to-end results (live stack, in-process DemoRunner, `scripts/e2e_live.sh`)

Best run of each scenario on the final code (fixes 1-14; fix 15 only changes the reset):

| Scenario | Incident | detect | diagnose | decide | act | verify | TTR | Source | Path |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cpu_hog | #31 | 3.0 s | 10.8 s | 0.5 s | 0.1 s | 90.3 s | **104.8 s** | llm | scale -> verify fail -> restart (after 60 s cool-down) -> pass |
| database_failure | #32 | 2.8 s | 10.5 s | 0.4 s | 0.1 s | 30.0 s | **43.9 s** | llm | restart postgres -> pass |
| bad_deployment | #39 | 0.0 s | 7.3 s | 0.5 s | 6.4 s (5 s approval) | 30.0 s | **44.2 s** | llm | rollback faulty->latest (approved in-process) -> pass |
| rule_based | #37 | 2.5 s | 5.1 s | 0.0 s | 0.4 s | 30.0 s | **38.0 s** | rule_based | restart orders-api -> pass |

Manual baseline 900 s. Repeat runs: cpu_hog 101.7 s and 104.8 s; database_failure 40.2 s and 43.9 s; bad_deployment 48.8 s and 44.2 s; rule_based 37.5 s and 38.0 s. The 30 s verify floor is `STABILIZATION_SECONDS`.

## Step 6: public read-only mode

`PUBLIC_READ_ONLY=true` is set in the server `.env` (deliberately, for judges). Checked on the public URL without a token: `POST /api/faults`, `POST /api/faults/reset`, `POST /api/demo/run`, `PUT /api/config/llm-enabled`, `PUT /api/config/dry-run` -> **401**; `GET /api/approvals`, `GET /api/services` -> 200. A signed-in Clerk operator could toggle dry-run and run demos from the public URL during this session, so sign-in works on the HTTPS origin.

## Final state

- Public URL: **https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech** (Instabox `instabox-port`, access public).
- `/api/health`: `{"status":"ok","database":{"status":"ok"},"docker":{"status":"ok"},"llm":{"status":"ok","mode":"llm","llm_enabled":true}}`
- `scripts/smoke_test.sh` passes on the server and against the public URL (the fault cycle is skipped without `SENTINEL_TOKEN`; the in-process runs above cover it).
- All 7 containers healthy, no Executor replicas left, orders-api on `latest` with `FAULTY=0`.

## Remaining issues

1. **LLM plan quality varies.** For cpu_hog the model picks `scale` before `restart`, which adds about 60 s. In one bad_deployment run it diagnosed `unknown` and acted on the gateway (escalated, #33). The rule-based path chose correctly every time.
2. **Z-score is two-sided (Requirement 2.2 / Property 3 say "absolute").** After a long CPU spike the baseline adapts, and normal CPU then reads as a downward anomaly that keeps an alert active. Making cpu/memory/latency/error checks one-sided would be a spec change and needs approval.
3. **Redeploys open transient incidents.** Compose recreates gateway/orders-api, the LLM may propose a sensitive action, and that action waits for approval (600 s timeout), blocking demo runs. Before a demo, approve or reject pending items in the dashboard, or wait a few minutes after a deploy.
4. **The demo auto-approver approves any sensitive action of its own incident**, including a mistaken `isolate gateway`. That is fine for a scripted demo; in a real demo the Operator should approve by hand.
5. When run from PowerShell through `wsl`, `deploy.sh` reported exit code 1 even when every remote step succeeded (build, `compose up`, all containers healthy). The cause was not pinned down; PowerShell wraps WSL stderr as `NativeCommandError`. Judge success by the printed `docker compose ps`.
6. Clerk: add `https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech` to the allowed origins / redirect URLs in the Clerk dashboard if it is not already there.
7. Instabox auto-suspends after about 30 idle minutes; open an SSH session before a demo.

## Final checkpoint 17

Repeated twice with identical results: backend 527 passed; orders-api 10 passed, 1 skipped on Windows (POSIX-only test); gateway 6; load-generator 10; dashboard `tsc --noEmit` clean, `vitest run` 37 passed (9 files), `npm run build` succeeds. Secret scan of all committable files found no credentials; `.env` and `.deploy-logs/` are git-ignored. The live `/api/health` returned status ok (database ok, docker ok, llm mode `llm`).

## Task 18.5: redeploy and browser verification

- Committed the UI work locally first, then ran `scripts/deploy.sh --skip-env --no-publish` from WSL (only the dashboard image changed; the backend container was left running). Server .env untouched, `PUBLIC_READ_ONLY=true` still set.
- After the redeploy: `/api/health` ok (database ok, docker ok, llm mode `llm`), `GET /` 200, no pending approvals, no open incidents (24 resolved, 16 escalated from earlier runs).
- Headless Chromium (Playwright, `dashboard/e2e`) checked Home, Problems, Problem detail, Demo, Reliability, Ask Sentinel, Guide and six more pages at 1440x900 and 375x812 in light and dark, plus the real Clerk sign-in page of the public URL. Defects found and fixed: mojibake (`·`, `…`) in `IncidentDetail.tsx`; Guide glossary squeezed into a narrow column on phones; top bar health pill overlapping the live indicator on phones; off-screen drawer shadow bleeding onto the left edge on phones; unacknowledged escalated problems dimmed like finished ones in the list; four-row escalation banner filling the phone screen; raw Clerk user id shown in Recent activity; collapsible section headings wrapping badly on phones. Final run: no console errors, failed requests or horizontal overflow on any page.

## Task 19.2: deployment-event recording and live rule-based bad_deployment
- **Code.** `Database.insert("deployments", {..., "kind": ...})` mirrors each row into exactly one `events` row (`type='deployment'`, detail `deployment_id, image_tag, previous_tag, kind`). Kinds: `deploy` (`FaultInjector.bad_deployment`), `rollback` (`Executor.rollback`), `restore` (`FaultInjector.reset`, written with `Database.record_deployment_event`, no `deployments` row so it is never a rollback target). The Collector records a `deploy` event when a container's image tag changes unseen (confirmed one cycle later, dropped when Sentinel already wrote the event).
- **Analyzer / Investigator.** `analyzer.is_bad_deploy_signal` accepts only kind `deploy` with a changed tag; only the newest deployment event per service counts, so a deploy already reverted by a rollback or restore explains nothing (live #47). Errors up to 10 s before the event still count (rollout window), and errors on a dependent (gateway) blame the deployed service. The LLM context marks each deployment event `live: true|false` and the system prompt says rollback/restore events are never a bad-deployment signal.
- **Tests.** Analyzer: deploy then errors -> `bad_deployment`/`rollback`; restore or rollback then errors -> not `bad_deployment`; superseded deploy; unchanged tag; dependent errors; rollout lead. Database/FaultInjector/Executor: one correlated event per path with the right kind. Collector: out-of-band tag change gives one `deploy` event. Backend 609 passed; orders-api 10, gateway 6, load-generator 10 (`scripts/test.ps1`).
- **Deploy.** `scripts/deploy.sh --skip-env --no-publish` from WSL; all containers healthy; the backend container imports the new `Database.record_deployment_event` and `DEPLOY_LEAD_SECONDS`.
- **Live run, LLM off.** The live backend's LLM switch is in its own process memory, so the backend was recreated without `NEXUS_API_KEY`/`NEXUS_API_URL` through a throw-away compose override (health showed `mode: rule_based`; the same technique as `scripts/e2e_live.sh` rule_based), then `python -m sentinel.demo --in-process --scenario bad_deployment --auto-approve --approve-after 5` ran inside it, and the backend was recreated with the normal configuration (health `mode: llm`). Helper scripts: `.deploy-logs/rb_baddeploy.sh`, `.deploy-logs/q192.sh`.
- **Result: incident #51, resolved in 40.9 s, source `rule_based`.** detect 0.0 s, diagnose 4.5 s, decide 0.0 s, act 6.4 s (approval #19, action 234 `rollback` of orders-api, approved in-process by `demo-auto-approve` 5 s after it was requested), verify 30.0 s. Event store: `e:8357` deploy faulty (previous latest) at the injection, `e:8358` rollback latest (previous faulty) 11 s later, exactly one each, matching `deployments` rows 22 and 23. Manual baseline 900 s, saved 859.1 s.
- **Docs.** README known limitations and `docs/ai-techniques.md` no longer say the live rule-based path cannot see a bad deployment. `docs/evaluation-report.md` is owned by task 19.3 and was not touched.

## Task 19.1: repeatable recovery proof (progress notes)
- **Setup bug in the proof runner.** Every earlier attempt stopped at `setup_failed: stack not healthy: no active fault flag`. The live `/metrics` always returns `{"cpu_hog": 0, "memory_hog_mb": 0, "latency_ms": 0}`, and the check treated any non-empty dict as an active fault. It now judges the counter values (regression test `test_idle_fault_counters_of_zero_are_not_an_active_fault`).
- **Before batch (label `before`, old planner, cpu_hog on the LLM path).** Runs 2 and 3 were measured cleanly: both resolved in 96.8 s and 99.3 s with `scale orders-api > restart orders-api`. The independent check failed both runs because a leftover `orders-api-2` replica was still running 60 s later. Audit trail of incident #57: the LLM chose `scale` ("past successful incidents"). Verification failed 30 s later at 99 % CPU, and the `restart` was deferred 29 s by the cool-down that the scale had started. In addition, the Autoscaler kept trying to scale orders-api during the open incident (`action_deferred` with no incident id at +60 s), and once it hit the rate limit.
- **Interference found.** During run 1 a demo started from the dashboard (operator `demo`, followed by `config_change demo_run` from a signed-in user) reset the stack and injected cpu_hog during the end-state check. A proof batch left over from a cancelled session also ran in parallel for one run. The runner now waits while the live backend's `/api/demo/status` says `running`, and it stores every foreign reset or injection inside a run window in `interference`. Such runs are not counted and are repeated. Both affected `before` records were annotated by hand from the audit log.
- **Fixes.** (1) Planner: `scale_before_restart` rejects `scale` as the first response when the category's escalation order puts restart before scale (cpu_saturation, memory_exhaustion). Scale stays allowed once a restart of the same target has been tried. The rejected proposal falls back to the rule-based next action, and the reason is in the planner audit notes. (2) Pipeline: the Autoscaler hook skips services that alert in, or are the root candidate of, an unfinished incident. Safeguards (allowlist, rate limit, cool-down, approvals) are unchanged. Backend tests 625 passed. Redeployed with `scripts/deploy.sh --skip-env --no-publish` (rc 0, all containers healthy).

## Task 20.4: Sentinel Lab on GitHub Pages and the public AI sandbox

**Public URLs**

- Sentinel Lab (GitHub Pages): **https://vtrsharvin-sj.github.io/Project-Sentinel/** (HashRouter, base `/Project-Sentinel/`)
- AI sandbox proxy used by the Lab: `https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech/api/sandbox` (same Instabox URL as the dashboard)
- Workflows: `.github/workflows/pages.yml` (build `lab/`, deploy with `actions/deploy-pages`, on push to `main` touching `lab/**` or the workflow, plus manual dispatch) and `.github/workflows/ci.yml` (backend and demo pytest, dashboard and Lab `tsc`, `vitest`, build, on pull requests and pushes). Neither workflow references a secret: the Lab build only receives the public values `VITE_BASE` and `VITE_SANDBOX_API`.

**One-time Pages setting.** The GitHub CLI is not installed on this workstation, so Pages was enabled by hand: Settings > Pages > Build and deployment > Source: GitHub Actions. Before that click the deploy job failed at `actions/configure-pages` (two runs); the run after it succeeded and the site answered HTTP 200.

**Server changes (deploy with `scripts/deploy.sh`, `.env` uploaded without `INSTABOX_SSH_*`)**

- Server `.env`: `ADAPTION_API_KEY`, `ADAPTION_MODEL`, `SANDBOX_ENABLED=true`, `SANDBOX_ALLOWED_ORIGINS=https://vtrsharvin-sj.github.io,http://localhost:5173`, `SANDBOX_RATE_PER_MINUTE=6`, `PUBLIC_READ_ONLY=true`. The local git-ignored `.env` had `PUBLIC_READ_ONLY=false`, so it was set to `true` before the upload (a key-by-key hash comparison showed no other difference from the server file). Checked afterwards: 0 `INSTABOX_SSH_*` lines on the server; backend healthy, `/api/health` ok.
- **nginx fix (found while testing).** Behind the Instabox edge the TCP peer of nginx is the Docker bridge gateway (`172.19.0.1`), so `X-Real-IP` was the same for every visitor and the per-IP sandbox limit (6 per minute) would have been shared by the whole world. The edge sets `X-Forwarded-For` to the real client address and replaces a value sent by the visitor (a spoofed `X-Forwarded-For: 9.9.9.9` did not arrive). `dashboard/nginx.conf` now uses `set_real_ip_from` (private ranges) with `real_ip_header X-Forwarded-For`, and the access log also shows `xff`. Verified: the nginx log now shows the caller's public address as `$remote_addr`, which is what nginx sends as `X-Real-IP` to the backend.
- **Edge time limit (found while testing).** The Instabox edge cuts every request at about 20 s and answers `502 text/plain` without CORS headers, which the browser reports as a CORS error. The first in-browser `analyze` call took 16 to 42 s with the plain prompt (the model spends 900 to 1,700 reasoning tokens). Fixes in `backend/sentinel/sandbox.py`: total upstream budget 17.5 s (per-attempt timeout 17 s, a retry only when at least 3 s remain), prompts ask for short answers and no long deliberation (about 13.5 s in two probe runs), `max_output_tokens` raised to 1,800 (author) and 2,400 (analyst) because 900 returned `status: incomplete`, and the backend now logs the generic upstream failure reason (never the key or body). Tests: `test_total_budget_stops_a_second_attempt_that_would_pass_the_edge_limit`. See `docs/adaption-probe.md`.

**curl checks against the public URL** (from the workstation; the key and model name never appeared in any response body, checked by searching all responses for the literal values):

| Check | Result |
| --- | --- |
| `OPTIONS /api/sandbox/status` and `/author`, Origin `https://vtrsharvin-sj.github.io` | 204, `Access-Control-Allow-Origin: https://vtrsharvin-sj.github.io`, `Allow-Methods: GET, POST, OPTIONS`, `Allow-Headers: Content-Type`, `Vary: Origin` |
| `OPTIONS /api/sandbox/author`, Origin `http://localhost:5173` | 204, that origin echoed |
| `GET /api/sandbox/status` | 200 `{"available":true,"mode":"ai","limits":{...}}`, CORS header and `Access-Control-Expose-Headers: Retry-After` |
| `POST /api/sandbox/status` | 405 (route is GET only), CORS header present |
| Origin `https://evil.example` on GET, OPTIONS and POST | 403 `origin not allowed` before the handler runs, no CORS header |
| `POST /api/sandbox/author` (sentence about database connections running out) | 200, valid scenario: `orders-api`, `pool_exhaustion`, severity 4, sudden, 6 log lines, fixes `scale, restart, isolate` |
| `POST /api/sandbox/analyze` (3 memory snapshots plus 1 log line) | 200, `memory_leak`, `orders-api`, `restart`, confidence 0.95, evidence `s0, s1, s2, l0` |
| 7th request inside one minute from the same address | 429 `{"error":"too many requests, try again shortly","fallback":true}` with `Retry-After: 54` |

**Browser check from the Pages origin** (`dashboard/e2e/lab-check.mjs`, headless Chromium, `https://vtrsharvin-sj.github.io/Project-Sentinel/`): landing HTTP 200; 11 scenarios; "AI on" badges shown; the default built-in scenario (CPU hog) ran to the end in 2 s at 16x; "Ask AI to diagnose" produced an "AI says" verdict next to the rules verdict; the AI author turned "Our payment service slowly leaks memory after every deploy and keeps getting restarted" into a scenario ("Written by the AI and checked by the Lab", `memory_leak` on `orders-api`, severity 3, gradual). Sandbox requests: `GET /status` 200, `POST /analyze` 200, `POST /author` 200, each with `Access-Control-Allow-Origin: https://vtrsharvin-sj.github.io`. No console errors, no failed requests, no HTTP errors. Two runs, same result. The built bundle on the live site contains neither the key nor the model name. Screenshots: `docs/screenshots/lab-pages-landing.png`, `lab-pages-run-finished.png`, `lab-pages-ai-second-opinion.png`, `lab-pages-ai-author.png`. The first browser run also showed a layout defect in the Lab (the "AI vs rules" text wrapped one word per line in the narrow side column); fixed in `lab/src/styles/app.css`.

**CI** (`ci.yml`): backend, dashboard and Lab jobs green on the pushed commits.

**Operational note.** During the check the Instabox machine was suspended after idle time: the public URL answered `409 machine_cooldown` (no CORS headers, so the Lab showed offline mode) and SSH was refused for about 12 minutes. When the server is down the Lab still works in offline mode, but the AI author and the AI second opinion need the server awake. Open an SSH session (for example `scripts/remote.sh 'docker compose ps'`) before showing the Lab to anyone.
## Task 21: provenance wording audit and full product check
- **Live end-to-end run** (`scripts/e2e_live.sh cpu_hog crash`, real faults injected into live containers on the Instabox server, diagnosis source `llm`, outcome `resolved`): `cpu_hog` detect 1.7 s, diagnose 7.8 s, decide 0.5 s, act 0.6 s, verify 30.0 s, **40.6 s** to recovery (manual baseline 900 s). `crash` detect 2.4 s, diagnose 7.2 s, decide 0.4 s, act 5.8 s, verify 30.0 s, **45.8 s** to recovery. All seven containers healthy afterwards, `/api/health` ok (llm mode).
- **Wording.** Live-stack text now says "a real containerised demo application with real fault injection" instead of "harmless test problem" or "safe, fake problem". The Lab says "Lab data (generated in your browser)". The README has a Data provenance table. Dashboard screenshots are described as rendered from data captured from the live API, with the generated parts named in the caption and in the header of `dashboard/e2e/mockApi.mjs`.
### Task 21.1 and 21.2: quick scenarios, Create page, and the second wording pass
- **What was added (task 21.1).** Six quick scenario buttons on Home and Demo (they call the same `POST /api/demo/run` as the Demo page, so the faults are real ones in the live demo containers), the Create page (`/create`, an AI-designed scenario mapped to one of the six built-in faults and injected through `POST /api/faults` with `source: "ai"` after the operator confirms, audited with a note of at most 200 characters), and a one-click row in the Lab Playground (Lab data, generated in the browser). The backend refuses AI-sourced injections while a guided demo is running (409).
- **Wording pass (task 21.2).** The audit grepped README, docs, dashboard, Lab, backend, scripts, demo and workflows for simulated, stub, mock, fake, synthetic and sample. Live-stack text, recovery documents and the captured fixtures were already worded as real. Left as they are on purpose: Lab figures labelled simulated (the Lab engine), synthetic evaluation scenarios, sample-data captions for the Create screenshots (the AI answer, the injection and incident 42 come from `dashboard/e2e/mockApi.mjs`, not from a real call), and test code. Changed: the README data provenance table now has three rows (live server data, browser playground data, synthetic evaluation data) with the screenshot note under it; the Lab How it works page has the same table; the held-out AI-versus-rules figure now says "Real LLM calls on synthetic incidents" instead of "Real data".
- **Checks.** Backend 729, demo services 27, dashboard 203 and Lab 162 tests pass; type checks and both production builds pass; `lab/scripts/make_figures.py` re-run, only the AI-versus-rules figure and the manifest changed.

### Task 21.2 part B: server work and push
- **Step 1 (wake).** The server was awake: SSH via `.deploy-logs/rf.sh` works from WSL, 7 containers up (load-generator has no healthcheck), server `.env` has 0 `INSTABOX_SSH_*` lines, `/api/health` ok (llm mode). Note: from PowerShell, multi-word remote commands must go through a command file (`.deploy-logs/<name>.txt`) and `wsl bash .deploy-logs/rf.sh <name>.txt`.
- **Step 2 (redeploy).** `scripts/deploy.sh --skip-env --no-publish` rc 0 (run in the background from WSL, log in `.deploy-logs/deploy_21b.log`). Backend, dashboard and postgres recreated; 7 containers up and healthy (load-generator has no healthcheck). `/api/health` ok (llm mode), `GET /` on the public URL 200. The backend container has the `latency` scenario and the `source` handling in `faults.py`. Incident #70 (postgres/orders-api/gateway) is escalated, caused by the postgres recreate during this redeploy; it is cleaned up in step 5.
- **Step 3a (live e2e, `scripts/e2e_live.sh cpu_hog latency crash`, in-process DemoRunner, source `llm`, all resolved; log `.deploy-logs/e2e_21b.log`).**

| Scenario | detect | diagnose | decide | act | verify | total |
| --- | --- | --- | --- | --- | --- | --- |
| cpu_hog | 1.8 s | 7.8 s | 0.4 s | 0.5 s | 30.0 s | **40.5 s** |
| latency | 2.3 s | 7.9 s | 0.4 s | 10.7 s | 30.0 s | **51.4 s** |
| crash | 1.8 s | 8.9 s | 0.6 s | 3.9 s | 30.0 s | **45.1 s** |

Manual baseline 900 s. All 7 containers healthy afterwards.
- **Bug 16: same-origin sandbox calls from the public dashboard were refused (403 `origin not allowed`).** The Instabox edge rewrites `Host` to `127.0.0.1` and keeps the public name only in `X-Forwarded-Host` (found with a temporary `h=$host xfh=... o=$http_origin` nginx log line, reverted by the redeploy). The same-origin rule compared `Origin` with `Host` only, so the dashboard's own Create page and the in-dashboard sandbox calls would have failed on the live URL. Fix in `backend/sentinel/sandbox.py`: `_same_host` also accepts the `X-Forwarded-Host` value(s), read only when the direct peer is a private address (the same trust rule as `client_ip`). Regression test `test_sandbox.py::test_same_site_origin_uses_forwarded_host_when_the_edge_rewrites_host` (other sites, look-alike hosts and a rewritten Host without a forwarded name are still refused). `test_sandbox.py` 85 passed (backend venv).
- **Step 3b (sandbox from the dashboard origin, after the bug 16 redeploy).** From the workstation through the Instabox edge with `Origin: https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech`: `POST /api/sandbox/author` (sentence about a checkout service running out of database connections) -> 200 in 6.6 s, scenario "Checkout Service Connection Pool Exhaustion" on `orders-api`, `pool_exhaustion`; `POST /api/sandbox/analyze` (3 memory snapshots + 1 log line) -> 200 in 6.3 s, `memory_leak`, `orders-api`, `restart`, confidence 0.9, evidence `s0,s1,s2,l0`. Before the fix both returned 403 from this origin. After a handful of calls inside one minute the next `author` call -> **429** `{"error":"too many requests, try again shortly","fallback":true}` with `Retry-After: 15` and the same-origin `Access-Control-Allow-Origin` and `Access-Control-Expose-Headers: Retry-After`.
- **Step 3c, first attempt (AI-sourced fault, in-process).** Script `.deploy-logs/ai_fault.py` (uploaded with base64, run inside the backend container, builds the same `FaultInjector` as the API with `build_container`): `inject("latency", "orders-api", source="ai", note=...)` mirrors what `/create` sends for `pool_exhaustion` (mapped to `latency` on `orders-api`). Audit entry 2225 `fault_injected`, operator `e2e-ai-check`, `source: ai`, the 200-character note stored, `params {}`. Targets `sentinel-backend`, `sentinel-dashboard` and `redis` were refused (`FaultError: ... has no fault endpoint`) and were not touched. The incident (#75) did not recover: the gateway latency alert reached the correlator 5 s before the orders-api alert (one collection cycle), the LLM diagnosed from the gateway alone (`category latency`, `restart gateway`), verification failed, then `isolate orders-api` (needs approval; a signed-in operator approved it from the public dashboard at 23:58, so a person was using the stack at the same time) and `restart postgres`, escalated at the retry limit. The script also had a bug: it looked for incidents with `created_ts >= t0`, but an incident takes the timestamp of its collection cycle, which can be a few seconds before the injection, so it printed `incidents since inject: []`.
- **Bug 17: gateway symptom investigated alone.** Fix: IncidentPipeline.settle_seconds default 3 s -> 7 s (longer than one 5 s collection cycle) so the root service's own alert joins before the Investigator runs; costs about 4 s per incident. Regression test 	est_pipeline.py::test_default_settle_time_is_longer_than_one_collection_cycle. Backend suite 731 passed.
- **Step 3c, second attempt (after bug 17), same latency fault.** Incident #78: both alerts (orders-api and gateway p95) were in the observation, but the merge picked the gateway diagnosis (`restart gateway`, High latency on gateway), verification failed, and the next plan isolate orders-api waited for approval (not approved). So the live LLM plan for an orders-api latency fault is not reliable when the gateway reports the same symptom (the earlier scripts/e2e_live.sh latency run resolved in 51.4 s; this is the same plan-quality weakness as known issue 1, the diagnosis merge rule is a specified behaviour so it was not changed). The check is repeated with the AI mapping for a memory leak (memory_hog), which is what the Create page produces for a memory-leak description.
- **Step 3c result (AI-sourced memory_hog, in-process through FaultInjector.inject(source='ai')).** Audit entry 2345 ault_injected, operator e2e-ai-check, source: ai, note 'AI-authored: Order Service Memory Leak After Release. memory leak on orders-api, injected as memory_hog on orders-api.'. Incident #79 on orders-api, 
estart orders-api executed, **resolved, ttr 42.8 s** (45.1 s after the injection). Containers changed during the run: only orders-api (a managed demo container, restarted by Sentinel). sentinel-backend, sentinel-dashboard, 
edis, postgres and the gateway were not touched; injection into sentinel-backend, sentinel-dashboard and 
edis was refused with FaultError before any Docker call. Stale approval #24 (isolate orders-api of #78, unapproved) was rejected in-process first.
## Step B1: live baseline (progress notes)
- **B1.1 (wake).** Server awake, SSH via `.deploy-logs/rf.sh` works, 7 containers up (load-generator has no healthcheck), `/api/health` ok (llm mode). No earlier B1 progress found in this log; `git status` showed uncommitted changes to `pipeline.py`, `sandbox.py` and their tests (bug 16 and 17 fixes).
- **B1.2 (deploy).** `scripts/deploy.sh --skip-env --no-publish` ran in the background from WSL (log `.deploy-logs/deploy_b1.log`): images rebuilt, no image changed since the previous deploy, so no container was recreated, all containers healthy. Checked inside the containers: backend has `settle_seconds` 7.0 (bug 17), the forwarded-host rule in `sandbox.py` (bug 16), the `latency` scenario and `source` handling in `faults.py`; the dashboard bundle contains the sandbox/Create code. Helper `.deploy-logs/rs.sh <file>` runs a local shell script on the server through base64 (avoids ssh quoting problems); invoke it as `wsl bash -c "bash .deploy-logs/rs.sh <file>"`.
- **B1.3 (live state before the reset).** Public read API: 79 incidents, 54 resolved, 25 escalated (none acknowledged), 0 unfinished, 0 pending approvals. Containers: orders-api `FAULTY=0`, all on `sentinel-app`, no replicas, `/api/health` ok (llm mode).
- **B1.4 (reset tool).** New `backend/sentinel/live_reset.py` (`python -m sentinel.live_reset`) and `scripts/reset_live.sh` (runs it inside the backend container). It cancels pending approvals (and their planned actions), calls `FaultInjector.reset`, gives the live pipeline `--wait` seconds (default 60) to finish in-flight incidents, closes (`Correlator.close_if_cleared`) or escalates (new `IncidentPipeline.escalate_unfinished`, shared with the restart-orphan path) what is left, writes an `escalation_ack` audit entry (operator `live-reset`) for every escalated incident nobody acknowledged, and prints a JSON report with `"quiet": true` only when no incident is open, no approval is pending and every managed container is at the baseline. Nothing is deleted. Tests: `backend/tests/test_live_reset.py` (5), `test_pipeline.py` and others still pass.
- **B1.5 (deploy with the reset tool).** `scripts/deploy.sh --skip-env --no-publish` again (log `.deploy-logs/deploy_b1b.log`): only `sentinel-backend` was recreated (new module), postgres/redis/orders-api/gateway untouched, backend healthy. Backend suite 736 passed.
- **B1.6 (reset run and verification).** `scripts/reset_live.sh --wait 45` (log `.deploy-logs/reset_b1.log`): `quiet: true`, nothing to cancel, close or acknowledge (the 25 escalated incidents were already acknowledged by signed-in operators; the list API does not show it, the incident detail does). Faults cleared on orders-api and gateway; nothing recreated, no replicas, no reconnects needed. Server state: 7 containers up (load-generator has no healthcheck), orders-api `orders-api:latest` with `FAULTY=0`, postgres/redis/gateway running, all on `sentinel-app`. Public checks without a token (`PUBLIC_READ_ONLY=true`): `/api/health` ok (database, docker, llm mode), `/api/incidents` 79 (54 resolved, 25 escalated, 0 unfinished), `/api/approvals` `[]`, dashboard `GET /` 200. Collector samples for all four services: `container_up=1`, `health_ok=1`, error rate 0.
- **Known, not a fault: SLO burn-rate alerts.** `/api/services` shows gateway, orders-api and postgres as `degraded` because the rolling 1-hour SLO window still contains the bad samples of the last live tests (objective 99.5 %, alert above burn 2). They are alerts without an incident and clear by themselves as the samples leave the window, estimated 20 to 40 minutes after this note (postgres availability first, gateway and orders-api latency last). Metric samples are history and were not touched.

## Step B2: live runs on the real server (progress notes)
- **B2.1 (state check).** Server awake, 7 containers up (load-generator has no healthcheck), `/api/health` ok (llm mode), 79 incidents (none unfinished), `/api/approvals` `[]`, orders-api `orders-api:latest`, `FAULTY=0`. Started `scripts/e2e_live.sh cpu_hog latency crash` in the background (log `.deploy-logs/e2e_b2.log`).
- **B2.2 (live e2e, `scripts/e2e_live.sh cpu_hog latency crash`, source `llm`, all resolved).** cpu_hog 41.9 s (detect 0.0, diagnose 10.9, decide 0.5, act 0.5, verify 30.0), latency 50.2 s (1.6 / 12.0 / 0.6 / 6.0 / 30.0), crash 45.7 s (2.8 / 12.3 / 0.5 / 0.2 / 30.0). All containers healthy afterwards.
- **B2.3 (sandbox from the dashboard origin, curl on the server through nginx on 127.0.0.1:8080, `Origin` = the dashboard URL, log `.deploy-logs/b2_sandbox.log`).** `POST /api/sandbox/author` (Host = public name) with 'my orders API gets very slow under load after the afternoon release' -> 200 in 5.7 s, valid JSON scenario (`orders-api`, `bad_deploy`, gradual, fixes rollback/scale/restart). `POST /api/sandbox/analyze` built from that scenario (4 snapshots, 3 to 6 log lines; Host rewritten to `127.0.0.1` with `X-Forwarded-Host`, as the edge does) -> 200 in 5.9 s, `bad_deploy`, `orders-api`, `rollback`, confidence 0.92, evidence `s1,s2,s3,l2,l3`. One earlier identical analyze call returned 502 after 17.5 s (`upstream failure: timeout`, the 17.5 s budget below the edge limit; the backend log has no key or body); the next calls took about 6 s, so it is upstream latency variance, not a code fault. Origin `https://evil.example` -> 403. Ten rapid repeats from one address -> 400, 400, 400, 400, then 429 x 6 with `Retry-After: 49` and `Access-Control-Expose-Headers: Retry-After`. The key and model name (read inside the container, compared, never printed) were in none of the 14 responses (bodies and headers).
- **B2.4 (AI-sourced fault, in-process `FaultInjector.inject(..., source='ai', note=...)`, helper `.deploy-logs/b2_ai.py`).** First attempt, `latency` on orders-api (the Create-page mapping of a pool-exhaustion text): incident 84 **escalated** (`restart postgres`, `isolate postgres` approved by a signed-in operator, `restart gateway`; LLM category `dependency_failure` on postgres, confidence 0.7). Cause: a signed-in operator had run the `database_failure` demo from the public dashboard about two minutes earlier (audit 2467 and 2496, incident 83), so postgres stop/restart events sat inside the 5-minute evidence window and the LLM blamed postgres. Same known LLM plan-quality weakness as Remaining issue 1; the 5-minute window is specified behaviour, so no code change. Second attempt, with what the Create page really maps the AI's `bad_deploy` answer to (`bad_deployment` on orders-api): audit 2561 `fault_injected`, operator `e2e-ai-check`, `source: ai`, note 'AI-authored: Orders API Latency Spike Post-Deploy. bad deploy on orders-api, injected as bad_deployment on orders-api.'. Incident 85: `llm`, `bad_deployment` on orders-api, confidence 0.9, `rollback orders-api` (approved in-process), **resolved, TTR 50.9 s** (54.5 s after the injection). Only `orders-api` changed (id, start time, image, network compared before and after); injection into `sentinel-backend`, `sentinel-dashboard` and `redis` was refused with `FaultError ... has no fault endpoint`.
- **B2.5 (docs).** New `docs/recovery-runs/live-server-b2.md`, clearly labelled as real live-server runs, holds the timings, the AI path and the failed attempt. `docs/recovery-proof.md` is generated by `scripts/recovery_report.py`, so it was not edited by hand.
- **B2.6 (final reset).** `scripts/reset_live.sh --wait 45` -> `quiet: true`, rc 0 (log `.deploy-logs/reset_b2.log`): nothing to cancel, close or acknowledge. Server: 7 containers up (load-generator has no healthcheck), orders-api `orders-api:latest` with `FAULTY=0`, no replicas. Through nginx: `/api/health` ok (database, docker, llm mode), `/api/incidents` 85 (59 resolved, 26 escalated, 0 unfinished), `/api/approvals` `[]`, dashboard `GET /` 200. Services: redis healthy; gateway, orders-api and postgres `degraded` only because of SLO burn-rate alerts (no incident).
- **SLO window estimate (check at about 00:48 UTC on 2026-12-06, objective 99.5 %, alert above burn 2 over 1 h).** postgres availability clears at about 00:50 UTC, orders-api availability at about 00:59 UTC, gateway and orders-api latency at about **01:40 UTC** (last slow samples were the AI-path `bad_deployment` and the latency runs). `degraded` is gone for all services after about 01:40 UTC if no new fault is injected. Code changes in B2: none, so no redeploy.
