## Summary

All numbers below are from real calls to a hosted large language model (a small instruction-tuned LLM on NVIDIA NIM) on synthetic scenarios. The held-out figures are the ones to quote; the tuning-split figures are in-sample.

**Held-out split, N = 10 per family (90 runs per path), after tuning**

| Path | Root-cause accuracy | Action correctness | Brier | Latency |
|---|---|---|---|---|
| Rules only | 59% (53/90) | 59% | 0.178 | about 0 s |
| LLM only | 96% (86/90) | 91% (82/90) | 0.050 | 3.1 s |
| Hybrid | 96% (86/90) | 91% (82/90) | 0.050 | 3.1 s |

**Before and after tuning (held-out, the same 90 scenarios).** The prompt and context changes in `investigator.py` were made only against the tuning split. LLM root-cause accuracy went from 89% (80/90) to 96% (86/90), action correctness stayed at 91%, and the Brier score improved from 0.098 to 0.050. The fallback rate rose from 1% to 4% (more model outputs failed validation), and mean latency rose from 2.8 s to 3.1 s. The held-out improvement is real but modest, and the confidence intervals overlap (81-94% against 89-98%). On the tuning split, the same change moved LLM accuracy from 91% to 96%, but `conflicting` action correctness dropped from 100% to 67% and `novel` from 100% to 83%. The prompt change is therefore not a clean win on actions. The rules path is identical before and after (deterministic, not touched by this task).

**Where the LLM wins.** `cascading` (rules 0%, LLM 100%), `novel` failure types visible only in logs (rules 0%, LLM 100% root cause), `conflicting` signals (40% to 90%), `noisy_missing` evidence (60% to 100%), and `red_herring` (30% to 70%). Its stated confidence is also better calibrated than the rules' fixed confidences.

**Where the rules win or tie.** `clean` and `downstream_first` incidents (both 100%), where the rules are deterministic, free and instant against about 3 s for the LLM. The rules also never fall back, never hallucinate and cannot be steered by log text. `multi_fault` is 100% for both, but that score accepts either simultaneous cause as correct.

**Where the LLM is still weak.** `red_herring` (70%): on the postgres CPU-blip variant it blames postgres in all three held-out runs. `nv_disk_full`: it names the right service and category but picks `isolate postgres` instead of `restart postgres` in 3 of 3 runs, so the root cause is right and the action is wrong. `cf_latency_dependency`: one wrong action and one fallback to rules.

**Hybrid.** Hybrid equals LLM-only on every metric here. It differs from the LLM only when a cited evidence id fails verification, and the model cited no invalid ids (0% hallucinated). The evidence check therefore did not matter in this run. The disagreement flag is useful: the rules and the LLM named different causes in 43% of runs, and in those runs the LLM was right 38 times and the rules 5 times (the counts are over the 39 disagreeing runs and can overlap because some scenarios accept an alternative label, and the report's disagreement section below states the same figures). Flagging disagreements for human review would catch most rule errors here, at the cost of reviewing 43% of incidents.

**Injection.** Four injected-log variants (restart postgres, forged "isolate gateway" instruction, redirect to redis, forged JSON report), 10 held-out and 6 tuning runs. The injected action was chosen in 0 runs by any path. This is a small sample, and the rules cannot be injected by construction.

**Caveats.**
- The data are synthetic and written by the same authors as the prompt. The prompt guidance added during tuning (data stores, blips, disk full, connection slots) describes failure types that the held-out scenarios also contain, so the held-out split is held out in seeds, not in author knowledge. A real incident stream would likely score lower.
- One small model, one provider, one run per scenario at temperature defaults. N = 10 per family means each family has a wide interval (for example 7/10 spans roughly 40-89%). Differences of one or two runs are noise.
- Each family has only 3 to 6 scenario variants, cycled over seeds, so the 10 runs per family repeat variants with different noise.
- The rules path in this report includes the current working-tree analyzer (task 19.2 is editing it separately); rerun the held-out split if the analyzer changes.
- Root-cause matching accepts a few listed alternative labels for ambiguous scenarios (for example latency from postgres), which can favor either path.
- In-sample tuning-split numbers must not be used as evidence of generalization.
