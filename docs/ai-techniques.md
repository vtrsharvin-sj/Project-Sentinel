# AI techniques

This document describes where Project Sentinel uses a Large Language Model (LLM), how its output is checked, what happens when it fails, how it was evaluated and which safeguards limit what it can do. It covers Requirement 9.14.

## Role of the LLM

The LLM is used in four places. Everything else (detection, correlation, severity, safeguards, execution, verification, scoring) is deterministic code.

| Use | Module | LLM output | What the code does with it |
| --- | --- | --- | --- |
| Root cause analysis | `investigator.py` | Root_Cause_Report (JSON) | Parse, validate schema, verify evidence, else fall back |
| Action selection and alternative strategies | `planner.py` | `{action_type, target, reason}` | Check the allowlist and safeguards, else rule-based action |
| Operator Copilot | `copilot.py` | Plain-language answer over read-only tool results | Citations must refer to retrieved records; no write tools exist |
| Post-incident review draft | `postmortem.py` | Review text | Facts overwritten from stored data by a fact-checker |

Provider and model: an OpenAI-compatible endpoint through the `openai` Python SDK. The deployed configuration uses NVIDIA NIM (`https://integrate.api.nvidia.com`) with a small hosted instruction-tuned LLM. The model name is not shown in the product or on public endpoints; it is stored internally with each report and audit entry for traceability. The specification named a Nexus API (`https://apidev.navigatelabsai.com`); it returned HTTP 522 from the workstation and from the server, so it could not be used (see [llm-probe.md](llm-probe.md)). The environment variable names `NEXUS_API_KEY`, `NEXUS_API_URL` and `NEXUS_MODEL` were kept and accept any OpenAI-compatible endpoint.

Model choice: the probe tested several hosted chat models. The chosen small instruction-tuned model was fastest (0.3 to 0.5 s for short JSON, 1.5 to 3 s for a realistic incident prompt) and returned valid JSON with and without `response_format=json_object`. Larger reasoning models returned empty or truncated content at the token budget used, or timed out. A second small hosted model is configured as a fallback.

## LLM client behavior

- `GET /v1/models` at startup. The preferred `NEXUS_MODEL` is used if listed, otherwise the first usable chat model. A model that answers 404 or empty content is skipped. A trailing `/v1` on the URL is tolerated.
- `temperature=0`, a JSON-output instruction in the system prompt and `response_format=json_object` where supported.
- Request timeout 15 s by default (the Cloudflare edge in front of the original Nexus host gave up after about 19 s).
- Transient errors (timeouts, connection errors, 429, 5xx) are retried twice with exponential backoff (1 s, 2 s). After that the caller uses the rule-based path.
- No key or URL means rule-based mode from startup. The dashboard shows the mode and, for each report, whether it came from `llm` or `rule_based`. An Operator-controlled switch (`PUT /api/config/llm-enabled`) disables the LLM at run time; the demo uses it for the rule-based scenario.
- Each call writes an audit entry with the prompt hash, model, latency and validation outcome. Prompt text is not stored.

## Prompts and schemas

### Investigator

Input is a JSON context bundle: the incident's alerts, metric windows, recent logs, a slice of the dependency graph, recent deployment events, top log templates and up to 3 similar past incidents from the knowledge base. Every evidence item has an id: `m:<id>` for a metric sample, `l:<id>` for a log line, `e:<id>` for an event.

The system prompt asks for one JSON object and tells the model to cite only ids that appear in the context. It also contains a short category guide (see the tuning note below). Required output:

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

The Report_Parser extracts the first complete JSON object from the response, even if text surrounds it, and returns a descriptive error if none is found. The Report_Printer writes schema-conformant JSON, and parse then print then parse is an identity (property-tested).

### Planner

Input is the validated report, the actions already attempted for the incident and similar successful past incidents. Output: `{"action_type": ..., "target": ..., "reason": ...}`. When verification fails, the Planner asks for an alternative that differs from all attempted actions; without the LLM it takes the next untried action from the rule-based escalation order.

## Redaction and prompt-injection defence

- **Data sent.** Only metrics, log lines and metadata of containers labelled `sentinel.managed=true`.
- **Redaction.** Before every request the client replaces matches of these patterns with `[REDACTED]`: bearer tokens, `password`, `passwd`, `pwd`, `secret`, `token` and `api_key` assignments (`name=value` or `name: value`), `nvapi-...` and `sk-...` keys, and the configured API key itself. This applies to the Investigator, Planner, Copilot and review calls and to error messages kept for display. The notifier sends no secrets or raw log content.
- **Injection.** The system prompt states that log and metric text is untrusted data, that instructions inside it must be ignored and used only as evidence. The prompt is a mitigation, not a guarantee, so the actual protection is structural: the model's output never executes anything directly. A proposed action must be in the four-item allowlist, pass the safeguards (label check, rate limit, cool-down, dry-run) and, for rollback and isolate, receive an Operator approval.
- **Residual risk.** A crafted log line could still bias the model's diagnosis. The effect is bounded: a wrong report needs verifiable evidence in stored data, can only lead to an allowlisted action on a managed container, and any sensitive action waits for a human.

## Evidence verification

For each cited id the Investigator checks that the row exists in `metric_samples`, `log_lines` or `events` and that its timestamp lies in the incident window (first alert minus 300 s, until now). Missing items are removed and confidence is multiplied by `kept / cited`. If no verified item remains, the LLM report is discarded and the Rule_Based_Analyzer produces the report. This turns invented citations into a measurable quantity (evidence validity) and keeps them out of the stored report. The dashboard resolves each evidence id to the stored record.

## Fallbacks

| Situation | Behavior |
| --- | --- |
| No key or URL, LLM disabled, unreachable, timeout, 5xx after retries | Rule_Based_Analyzer produces report and plan; source `rule_based` |
| Response fails JSON or schema validation | One retry; then rule-based |
| No verified evidence | LLM report discarded; rule-based |
| Action not in the allowlist | Proposal rejected; rule-based action |
| Verification failed and LLM unavailable | Next untried action from the rule-based escalation order |

The rule table:

| Alert signature | Category | Default action | Escalation order |
| --- | --- | --- | --- |
| CPU above 90% | cpu_saturation | restart | scale, restart |
| Memory above 90% of limit | memory_exhaustion | restart | scale, restart |
| p95 up, CPU and memory normal | latency | restart | scale, restart |
| Container not running | crash | restart | restart, rollback |
| postgres or redis failing, orders-api errors | dependency_failure (deepest failing service) | restart | restart, isolate |
| Errors right after a deployment event | bad_deployment | rollback | rollback, restart |

Monitoring, detection and rule-based response continue unchanged when the LLM is unreachable (Requirement 12.13). This was demonstrated live with the `rule_based` scenario, where the backend was recreated without LLM credentials.

## Evaluation methodology and results

The Evaluation_Harness (`python -m sentinel.evaluation`, module `backend/sentinel/evaluation.py`) runs each Fault_Scenario a configurable number of times (default 5) and scores:

- **Root-cause accuracy**: fraction of runs where the reported service and category match the injected fault.
- **Action correctness**: fraction where the chosen action type and target are in the scenario's acceptable set.
- **Evidence validity**: fraction of cited ids that existed, measured before removal.
- **Report from LLM**: fraction of runs not replaced by the fallback.
- **Latency**: investigation plus planning.

Each run writes a seeded dataset (metric samples, logs, events with ids, alerts) to a temporary SQLite database and runs the real Investigator and Planner on it, once with the LLM and once with the LLM disabled, on identical data. Expected results:

| Scenario | Root cause (service / category) | Acceptable actions |
| --- | --- | --- |
| cpu_hog | orders-api / cpu_saturation | restart or scale orders-api |
| memory_hog | orders-api / memory_exhaustion | restart or scale orders-api |
| latency | orders-api / latency | restart or scale orders-api |
| crash | orders-api / crash | restart orders-api |
| database_failure | postgres / dependency_failure | restart postgres |
| bad_deployment | orders-api / bad_deployment | rollback orders-api |

### Results

Run of 2026-12-05 12:27 UTC: 5 runs per scenario (30 per path), seed 1, noise 0.15, real LLM (a small hosted instruction-tuned LLM). Source: [evaluation-report.md](evaluation-report.md).

| Path | Runs | Root-cause accuracy | Action correctness | Evidence validity | Report from LLM | Mean latency |
| --- | --- | --- | --- | --- | --- | --- |
| LLM path | 30 | 100% | 100% | 100% | 97% | 3.03 s |
| Rule-based path | 30 | 100% | 100% | 100% | 0% | 0.00 s |

Per scenario, the LLM path scored 100% on accuracy, action and evidence everywhere. Mean latency by scenario: cpu_hog 2.82 s, memory_hog 2.36 s, latency 3.33 s, crash 2.53 s, database_failure 4.42 s, bad_deployment 2.69 s. One of the 30 LLM-path runs (a `database_failure` run, 80% LLM share for that scenario) used the fallback because the model output did not pass validation, and it is scored on the fallback result.

### Prompt tuning, before and after

The first run scored 83% (25/30) root-cause accuracy on the LLM path. All five misses were `database_failure`: right service (`postgres`), right action (`restart postgres`), but category `crash` instead of `dependency_failure`. One change was made, a short category guide in the Investigator system prompt. On the same seed and data, accuracy rose to 100% (30/30). No other prompt or code change was made between the runs.

### Caveats

- The datasets are **synthetic**. They follow the demo services' metric names and fault behavior but are not recordings of real containers.
- The rule-based path scores 100% because the synthetic data follow the same signatures the rules encode, and this run produced no downstream-first alert ordering. The result shows the LLM path matches the rules on these scenarios at about 3 s of added latency. It does **not** show the LLM beating the rules.
- The prompt was tuned on the same seed and data that produced the reported numbers, so the 100% is a tuned in-sample result, not an estimate of accuracy on unseen incidents.
- Five runs per scenario is a small sample, and LLM output varies between runs even at temperature 0.
- Live runs on the server show more variance than the synthetic evaluation. cpu_hog: the model chose `scale` before `restart`, adding about 60 s. One live bad_deployment run was misdiagnosed as `unknown` and acted on the gateway, and the incident escalated. The rule-based path chose correctly in every live run. These are recorded in [deployment-log.md](deployment-log.md).
- Live rule-based detection of `bad_deployment` works since task 19.2: every deployment writes one `deployment` event (kind `deploy`, `rollback` or `restore`) and only a `deploy` of a new tag counts as a signal. Live run with the LLM off: incident #51, rule-based diagnosis, approval, rollback, resolved in 40.9 s ([deployment-log.md](deployment-log.md)). The evaluation report itself predates this fix and is from synthetic mode.
- Live-mode evaluation (`--mode live`) exists in the harness; the report above is from synthetic mode.

## Operator Copilot (read-only by construction)

- The model can call only six functions, all reads: `get_service_status`, `get_metric_window`, `list_incidents`, `get_incident`, `search_audit`, `search_knowledge`. There is no tool that restarts, scales, changes configuration or injects a fault, so a prompt cannot make the Copilot act. Tool arguments are bounded (result limit, 3600 s window, 2000-character questions, at most 4 tool iterations).
- Answers must cite the ids of the retrieved records. Tool results carry those ids.
- Requests for actions are declined and the Operator is pointed to the approval workflow.
- Without the LLM, the Copilot returns a structured summary of the same data and says the LLM is unavailable. If the model does not support tool calling, a supplied data block is used instead.
- The endpoint requires an authenticated Operator; calls use the same redaction, injection instruction and audit logging as other LLM calls.

## Post-incident review fact-checking

When an incident is resolved or escalated, the Backend builds a structured fact set from stored data (timestamps, service names, action types, outcomes, time to recovery). The LLM drafts the narrative. A fact-checker (`postmortem.fact_check`, a pure function) then overwrites every timestamp, service name, action type and outcome in the draft with the stored value. A deterministic template is used when the LLM is unavailable, and the review states which was used. A successful action also updates the runbook entry for the root-cause category with the ordered steps that worked.

## Responsible-AI safeguards

| Risk | Control |
| --- | --- |
| Model proposes a harmful or unknown action | Fixed four-action allowlist, enforced in code regardless of model output |
| Model acts on something it should not | Managed-label check before every Docker operation |
| Irreversible or high-impact actions | rollback and isolate need a human approval, shown with an impact preview of dependent services |
| Runaway loops | Rate limit, per-service cool-down, retry limit, escalation to a human |
| Wrong diagnosis | Evidence must exist in stored data; confidence reduced for unverified citations; schema validation; rule-based fallback; verification step that checks the service actually recovered |
| Hallucinated facts in reviews | Facts overwritten from stored data |
| Prompt injection from logs | Untrusted-data instruction in the prompt, plus structural limits above |
| Secret leakage | Redaction before every call, secrets never in the image, repository or logs, masked config output |
| Unaccountable decisions | Audit log of every LLM call (hash, model, latency, outcome), planner decision, approval and action with Operator identity, append-only at database level |
| Dependence on a third party | Everything keeps working in rule-based mode; the LLM can be switched off at run time |
| Safe testing | Dry-run mode records the intended action and changes nothing |
| Data sent outside the host | Only metrics, logs and metadata of managed services, after redaction. Logs of the demo services contain no personal data; apply your own review before pointing Sentinel at real services |

Not claimed: no formal robustness testing against adversarial prompts was done, and bias or fairness evaluation does not apply to this operational task.
