# Evaluation report

Generated 2026-12-05 12:27 UTC by `python -m sentinel.evaluation`.

| Setting | Value |
|---|---|
| mode | synthetic |
| runs_per_scenario | 5 |
| seed | 1 |
| noise | 0.15 |
| llm | real LLMClient (NIM) |
| model | nvidia/nemotron-3.5-bolt-e4b |

## Overall

| Path | Runs | Root-cause accuracy | Action correctness | Evidence validity | Report from LLM | Mean latency |
|---|---|---|---|---|---|---|
| LLM path | 30 | 100% | 100% | 100% | 97% | 3.03 s |
| Rule-based path | 30 | 100% | 100% | 100% | 0% | 0.00 s |

## Per scenario

### LLM path

| Scenario | Runs | Root-cause accuracy | Action correctness | Evidence validity | Report from LLM | Mean latency |
|---|---|---|---|---|---|---|
| cpu_hog | 5 | 100% | 100% | 100% | 100% | 2.82 s |
| memory_hog | 5 | 100% | 100% | 100% | 100% | 2.36 s |
| latency | 5 | 100% | 100% | 100% | 100% | 3.33 s |
| crash | 5 | 100% | 100% | 100% | 100% | 2.53 s |
| database_failure | 5 | 100% | 100% | 100% | 80% | 4.42 s |
| bad_deployment | 5 | 100% | 100% | 100% | 100% | 2.69 s |

### Rule-based path

| Scenario | Runs | Root-cause accuracy | Action correctness | Evidence validity | Report from LLM | Mean latency |
|---|---|---|---|---|---|---|
| cpu_hog | 5 | 100% | 100% | 100% | 0% | 0.00 s |
| memory_hog | 5 | 100% | 100% | 100% | 0% | 0.00 s |
| latency | 5 | 100% | 100% | 100% | 0% | 0.00 s |
| crash | 5 | 100% | 100% | 100% | 0% | 0.00 s |
| database_failure | 5 | 100% | 100% | 100% | 0% | 0.00 s |
| bad_deployment | 5 | 100% | 100% | 100% | 0% | 0.00 s |

## Expected results

| Scenario | Root cause (service / category) | Acceptable actions |
|---|---|---|
| cpu_hog | orders-api / cpu_saturation | restart orders-api, scale orders-api |
| memory_hog | orders-api / memory_exhaustion | restart orders-api, scale orders-api |
| latency | orders-api / latency | restart orders-api, scale orders-api |
| crash | orders-api / crash | restart orders-api |
| database_failure | postgres / dependency_failure | restart postgres |
| bad_deployment | orders-api / bad_deployment | rollback orders-api |

## Interpretation

- Overall root-cause accuracy is 100% on the LLM path and 100% on the rule-based path. Action correctness is 100% and 100%.
- Mean latency is 3.03 s with the LLM against 1 ms for the rules, so the LLM costs seconds that the deterministic path does not.
- 3% of LLM-path runs fell back to the rule-based report (LLM unreachable, invalid output, or no verifiable evidence), so those runs are scored on the fallback result.
- Evidence validity is measured on the ids the model cited before verification. Reports that reach the planner only keep verified ids, so unsupported citations lower the rate and the report confidence rather than the accuracy.

## Method and limits

- Each run writes a seeded incident dataset (metric samples, logs, events with ids, alerts) to a temporary SQLite database and runs the real `Investigator` and `Planner` on it, once with the LLM and once with the LLM disabled. Both paths see identical data.
- The datasets are synthetic. They follow the demo services' metric names and fault behavior, but they are not recordings of real containers. Live timings come from `--mode live` on the server.
- Action correctness requires both the action type and its target to be in the scenario's acceptable set. Latency covers investigation plus planning.

<!-- history:start -->
## Investigator prompt tuning

**Before (first run, seed 1, N=5, `nvidia/nemotron-3.5-bolt-e4b`).** LLM path root-cause accuracy 83% (25/30), rule-based 100%. Every miss was `database_failure`: the model named the right service (`postgres`) and chose the right action (`restart postgres`) but labelled the category `crash` instead of `dependency_failure` in 5/5 runs. All other scenarios scored 100%. Mean LLM latency 2.70 s.

**Change.** `investigator.py` `SYSTEM` prompt: added a short category guide (dependency_failure with the failing dependency as `affected_service` when a down service has dependents reporting errors; crash only when nothing it depends on is failing; bad_deployment when errors follow a deployment event). No other prompt or code change.
**After (same seed and data).** LLM path root-cause accuracy 100% (30/30), `database_failure` 0% to 100%, other scenarios unchanged. Action correctness 100%, evidence validity 100%, mean latency 3.03 s. One of the 30 LLM-path runs (29/30 = 97%) used the rule-based fallback because the model output did not pass validation, so that run is scored on the fallback result.

**Caveat.** The rule-based path scores 100% because the synthetic datasets follow the same signatures the rules encode, and this run produced no downstream-first alert ordering. The comparison therefore shows the LLM path matches the rules on these scenarios at about 3 s of added latency. It does not show the LLM beating the rules. The `bad_deployment` rule-based result also depends on a `deployment` event in the store. The synthetic data supply one, but nothing in the backend currently writes `deployment` events (the Fault_Injector writes the `deployments` table only), so the live rule-based path cannot yet detect a bad deployment until that is mirrored into `events`.
<!-- history:end -->
