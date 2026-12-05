#!/usr/bin/env python3
"""Generate docs/recovery-proof.md from docs/recovery-runs/runs.jsonl (task 19.1).

    python scripts/recovery_report.py [--label final] [--before before]

The statistics sections are computed from the raw records. The hand-written sections
(methodology, caveats, root causes and fixes) live in docs/recovery-runs/findings.md and are
appended unchanged. Only the standard library is used.
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path
from typing import Any, Optional, Sequence

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "docs" / "recovery-runs" / "runs.jsonl"
FINDINGS = ROOT / "docs" / "recovery-runs" / "findings.md"
OUT = ROOT / "docs" / "recovery-proof.md"
BASELINE = 900.0
SCENARIOS = ("cpu_hog", "memory_hog", "latency", "crash", "database_failure", "bad_deployment")
SLOW_SECONDS = 120.0


def load(path: Path = DATA) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if not path.exists():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            rows.append(json.loads(line))
    return rows


def is_success(r: dict[str, Any]) -> bool:
    """Resolved by Sentinel AND verifiably healthy by the independent check."""
    return r.get("outcome") == "resolved" and bool(r.get("independent_healthy"))


def stats(values: Sequence[float]) -> Optional[dict[str, float]]:
    vals = sorted(float(v) for v in values if v is not None)
    if not vals:
        return None
    rank = max(1, -(-90 * len(vals) // 100))
    return {"median": statistics.median(vals), "p90": vals[rank - 1], "min": vals[0], "max": vals[-1],
            "mean": statistics.fmean(vals)}


def f1(v: Optional[float]) -> str:
    return "-" if v is None else f"{v:.1f}"


def pct(n: int, d: int) -> str:
    return "-" if d == 0 else f"{100.0 * n / d:.0f} %"


def valid(r: dict[str, Any]) -> bool:
    """A run that measured Sentinel: the setup succeeded and nobody else injected or reset meanwhile."""
    return r.get("outcome") != "setup_failed" and not r.get("interference")


def select(rows: Sequence[dict[str, Any]], label: str, scenario: str, path: str) -> list[dict[str, Any]]:
    return [r for r in rows if r.get("label") == label and r.get("scenario") == scenario
            and r.get("path") == path and valid(r)]


def excluded_table(rows: Sequence[dict[str, Any]], label: str) -> list[str]:
    out = ["| Run | Why it is not counted |", "| --- | --- |"]
    n = 0
    for r in rows:
        if r.get("label") != label or valid(r):
            continue
        n += 1
        why = (r.get("error") if r.get("outcome") == "setup_failed"
               else "interference: " + ", ".join(r.get("interference") or []))
        out.append(f"| {r['scenario']}/{r['path']} #{r['run']} | {str(why)[:200]} |")
    return out if n else []


CSV_FIELDS = ("label", "scenario", "path", "run", "started_at", "incident_id", "outcome", "source",
              "detect_s", "diagnose_s", "decide_s", "act_s", "verify_s", "record_s", "ttr_s", "wall_s",
              "setup_s", "settle_s", "action", "independent_healthy", "independent_failed",
              "escalation_reason", "interference", "error")


def write_csv(rows: Sequence[dict[str, Any]], path: Path) -> None:
    import csv
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(CSV_FIELDS)
        for r in rows:
            w.writerow(["; ".join(map(str, r.get(k) or [])) if isinstance(r.get(k), list) else r.get(k)
                        for k in CSV_FIELDS])


def summary_table(rows: Sequence[dict[str, Any]], label: str, path: str) -> list[str]:
    out = ["| Scenario | Runs | Resolved | Healthy at end (independent) | Success rate | Median TTR (s) | p90 (s) | Min (s) | Max (s) | vs 900 s manual (median) |",
           "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
    for sc in SCENARIOS:
        rs = select(rows, label, sc, path)
        if not rs:
            continue
        ok = [r for r in rs if is_success(r)]
        res = [r for r in rs if r.get("outcome") == "resolved"]
        healthy = [r for r in rs if r.get("independent_healthy")]
        st = stats([r["ttr_s"] for r in ok])
        faster = "-" if st is None else f"{100.0 * (BASELINE - st['median']) / BASELINE:.0f} % faster"
        out.append(f"| {sc} | {len(rs)} | {len(res)}/{len(rs)} | {len(healthy)}/{len(rs)} | "
                   f"**{len(ok)}/{len(rs)} ({pct(len(ok), len(rs))})** | "
                   f"{f1(st and st['median'])} | {f1(st and st['p90'])} | {f1(st and st['min'])} | "
                   f"{f1(st and st['max'])} | {faster} |")
    return out


def stage_table(rows: Sequence[dict[str, Any]], label: str, path: str) -> list[str]:
    out = ["| Scenario | detect | diagnose | decide | act | verify | record | total TTR |",
           "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
    for sc in SCENARIOS:
        ok = [r for r in select(rows, label, sc, path) if is_success(r)]
        if not ok:
            continue
        cells = []
        for k in ("detect_s", "diagnose_s", "decide_s", "act_s", "verify_s", "record_s", "ttr_s"):
            st = stats([r[k] for r in ok if r.get(k) is not None])
            cells.append(f1(st and st["median"]))
        out.append(f"| {sc} | " + " | ".join(cells) + " |")
    return out


def compare_table(rows: Sequence[dict[str, Any]], label: str) -> list[str]:
    out = ["| Scenario | LLM runs ok | LLM median TTR (s) | Rule-based runs ok | Rule-based median TTR (s) | Difference (s) |",
           "| --- | ---: | ---: | ---: | ---: | ---: |"]
    for sc in SCENARIOS:
        llm, rule = select(rows, label, sc, "llm"), select(rows, label, sc, "rule")
        if not llm or not rule:
            continue
        lo, ro = [r for r in llm if is_success(r)], [r for r in rule if is_success(r)]
        ls, rs = stats([r["ttr_s"] for r in lo]), stats([r["ttr_s"] for r in ro])
        diff = None if not ls or not rs else ls["median"] - rs["median"]
        out.append(f"| {sc} | {len(lo)}/{len(llm)} | {f1(ls and ls['median'])} | {len(ro)}/{len(rule)} | "
                   f"{f1(rs and rs['median'])} | {'-' if diff is None else f'{diff:+.1f}'} |")
    return out


def action_mix(rows: Sequence[dict[str, Any]], label: str) -> list[str]:
    out = ["| Scenario | Path | Action sequences (count) | Source of the diagnosis |", "| --- | --- | --- | --- |"]
    for sc in SCENARIOS:
        for path in ("llm", "rule"):
            rs = select(rows, label, sc, path)
            if not rs:
                continue
            seqs: dict[str, int] = {}
            srcs: dict[str, int] = {}
            for r in rs:
                seqs[r.get("action") or "(none)"] = seqs.get(r.get("action") or "(none)", 0) + 1
                srcs[r.get("source") or "-"] = srcs.get(r.get("source") or "-", 0) + 1
            out.append(f"| {sc} | {path} | " + "; ".join(f"{k} x{v}" for k, v in sorted(seqs.items())) + " | "
                       + ", ".join(f"{k} x{v}" for k, v in sorted(srcs.items())) + " |")
    return out


def exceptions(rows: Sequence[dict[str, Any]], label: str) -> list[str]:
    out = ["| Run | Incident | Outcome | Independent check | TTR (s) | Actions | Escalation reason / error |",
           "| --- | ---: | --- | --- | ---: | --- | --- |"]
    n = 0
    for r in rows:
        if r.get("label") != label or not valid(r):
            continue
        slow = r.get("outcome") == "resolved" and (r.get("ttr_s") or 0) > SLOW_SECONDS
        if is_success(r) and not slow:
            continue
        n += 1
        why = r.get("escalation_reason") or r.get("error") or ("; ".join(r.get("independent_failed") or []) or "")
        if slow:
            why = (why + " " if why else "") + f"(slow: over {SLOW_SECONDS:.0f} s)"
        check = "healthy" if r.get("independent_healthy") else "NOT healthy: " + "; ".join(r.get("independent_failed") or [])[:120]
        out.append(f"| {r['scenario']}/{r['path']} #{r['run']} | {r.get('incident_id') or '-'} | {r.get('outcome')} | {check} | "
                   f"{f1(r.get('ttr_s'))} | {r.get('action') or '-'} | {str(why)[:220]} |")
    return out if n else []


def counts(rows: Sequence[dict[str, Any]], label: str) -> tuple[int, int]:
    rs = [r for r in rows if r.get("label") == label and valid(r)]
    return len([r for r in rs if is_success(r)]), len(rs)


def before_after(rows: Sequence[dict[str, Any]], before: str, after: str) -> list[str]:
    out = ["| Scenario | Path | Before: success | Before: median TTR (s) | After: success | After: median TTR (s) |",
           "| --- | --- | ---: | ---: | ---: | ---: |"]
    n = 0
    for sc in SCENARIOS:
        for path in ("llm", "rule"):
            b, a = select(rows, before, sc, path), select(rows, after, sc, path)
            if not b or not a:
                continue
            n += 1
            bs, as_ = stats([r["ttr_s"] for r in b if is_success(r)]), stats([r["ttr_s"] for r in a if is_success(r)])
            out.append(f"| {sc} | {path} | {len([r for r in b if is_success(r)])}/{len(b)} | {f1(bs and bs['median'])} | "
                       f"{len([r for r in a if is_success(r)])}/{len(a)} | {f1(as_ and as_['median'])} |")
    return out if n else []


def build(rows: Sequence[dict[str, Any]], label: str, before: Optional[str]) -> str:
    ok, total = counts(rows, label)
    labels = sorted({r.get("label") for r in rows})
    lines = ["# Recovery proof: Sentinel heals real containers, repeatedly", "",
             f"Generated {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())} by `scripts/recovery_report.py` from "
             f"`docs/recovery-runs/runs.jsonl` ({len(rows)} raw records, batch labels: {', '.join(map(str, labels))}). "
             f"Reported batch: **{label}**.", "",
             "A run counts as a success only when Sentinel closed the incident as `resolved` **and** an independent "
             "check (Docker state and health, baseline image, no fault flag, CPU and memory of orders-api, five real "
             "HTTP requests through the gateway) found the stack healthy at the end. "
             f"Manual response baseline: {BASELINE:.0f} s.", "",
             f"**Overall: {ok}/{total} runs recovered and verified healthy ({pct(ok, total)}).**", ""]
    lines += ["## LLM path (hosted large language model), automatic approval only for bad_deployment", ""]
    lines += summary_table(rows, label, "llm") + ["", "Median seconds per stage (successful runs):", ""]
    lines += stage_table(rows, label, "llm") + [""]
    if any(select(rows, label, sc, "rule") for sc in SCENARIOS):
        lines += ["## Rule-based path (LLM disabled)", ""] + summary_table(rows, label, "rule")
        lines += ["", "Median seconds per stage (successful runs):", ""] + stage_table(rows, label, "rule") + [""]
        lines += ["## Rule-based versus LLM", ""] + compare_table(rows, label) + [""]
    lines += ["## What Sentinel did", ""] + action_mix(rows, label) + [""]
    exc = exceptions(rows, label)
    lines += ["## Failures, escalations and slow runs in this batch", ""]
    lines += (exc + [""]) if exc else ["None: every run resolved, was independently healthy and took at most "
                                          f"{SLOW_SECONDS:.0f} s.", ""]
    if before:
        ba = before_after(rows, before, label)
        if ba:
            lines += [f"## Before and after the fixes (`{before}` vs `{label}`)", ""] + ba + [""]
            bexc = exceptions(rows, before)
            if bexc:
                lines += [f"Failures, escalations and slow runs in the `{before}` batch:", ""] + bexc + [""]
    for lab in [label] + ([before] if before else []):
        ex = excluded_table(rows, lab)
        if ex:
            lines += [f"Records of batch `{lab}` not counted above (setup failed or another demo ran "
                      "at the same time; the batch script repeats such runs):", ""] + ex + [""]
    if FINDINGS.exists():
        lines += [FINDINGS.read_text(encoding="utf-8").strip(), ""]
    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="final")
    ap.add_argument("--before", default="before")
    ap.add_argument("--data", default=str(DATA))
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args(argv)
    rows = load(Path(args.data))
    before = args.before if any(r.get("label") == args.before for r in rows) and args.before != args.label else None
    text = build(rows, args.label, before)
    Path(args.out).write_text(text + "\n", encoding="utf-8")
    write_csv(rows, Path(args.data).with_suffix(".csv"))
    ok, total = counts(rows, args.label)
    print(f"wrote {args.out}: {ok}/{total} successful runs in batch '{args.label}'")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
