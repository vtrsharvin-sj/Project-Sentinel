# Recovery proof: Sentinel heals real containers, repeatedly

Generated 2026-12-05 19:43 UTC by `scripts/recovery_report.py` from `docs/recovery-runs/runs.jsonl` (11 raw records, batch labels: before, final). Reported batch: **final**.

A run counts as a success only when Sentinel closed the incident as `resolved` **and** an independent check (Docker state and health, baseline image, no fault flag, CPU and memory of orders-api, five real HTTP requests through the gateway) found the stack healthy at the end. Manual response baseline: 900 s.

**Overall: 5/5 runs recovered and verified healthy (100 %).**

## LLM path (hosted large language model), automatic approval only for bad_deployment

| Scenario | Runs | Resolved | Healthy at end (independent) | Success rate | Median TTR (s) | p90 (s) | Min (s) | Max (s) | vs 900 s manual (median) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cpu_hog | 5 | 5/5 | 5/5 | **5/5 (100 %)** | 37.7 | 40.9 | 37.7 | 40.9 | 96 % faster |

Median seconds per stage (successful runs):

| Scenario | detect | diagnose | decide | act | verify | record | total TTR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cpu_hog | 0.0 | 6.4 | 0.4 | 0.9 | 30.0 | 0.0 | 37.7 |

## What Sentinel did

| Scenario | Path | Action sequences (count) | Source of the diagnosis |
| --- | --- | --- | --- |
| cpu_hog | llm | restart orders-api x5 | llm x5 |

## Failures, escalations and slow runs in this batch

None: every run resolved, was independently healthy and took at most 120 s.

## Before and after the fixes (`before` vs `final`)

| Scenario | Path | Before: success | Before: median TTR (s) | After: success | After: median TTR (s) |
| --- | --- | ---: | ---: | ---: | ---: |
| cpu_hog | llm | 0/2 | - | 5/5 | 37.7 |

Failures, escalations and slow runs in the `before` batch:

| Run | Incident | Outcome | Independent check | TTR (s) | Actions | Escalation reason / error |
| --- | ---: | --- | --- | ---: | --- | --- |
| cpu_hog/llm #2 | 56 | resolved | NOT healthy: no scale-out replicas left | 96.8 | scale orders-api > restart orders-api | no scale-out replicas left |
| cpu_hog/llm #3 | 57 | resolved | NOT healthy: no scale-out replicas left | 99.3 | scale orders-api > restart orders-api | no scale-out replicas left |

Records of batch `before` not counted above (setup failed or another demo ran at the same time; the batch script repeats such runs):

| Run | Why it is not counted |
| --- | --- |
| cpu_hog/llm #1 | stack not quiet: stack not healthy: no active fault flag |
| cpu_hog/llm #1 | stack not quiet: stack not healthy: no active fault flag |
| cpu_hog/llm #1 | interference: reset by proof-runner |
| cpu_hog/llm #1 | interference: reset by demo, cpu_hog by demo |

