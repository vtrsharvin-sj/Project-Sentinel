#!/usr/bin/env python3
"""Generate the Matplotlib figures shown on the Sentinel Lab "Figures" page.

Deterministic: fixed seed, fixed input files, no timestamps inside the images.

Inputs (all optional, the script says what it used):
  lab/scripts/data/sim_runs.json     runs of the Lab engine (npm run figures:data). Without it a clearly
                                     labelled fallback generator is used instead.
  docs/eval-runs/heldout-after.json  real held-out evaluation (rules vs AI vs hybrid), docs/evaluation-report.md
  docs/recovery-runs/runs.jsonl      real recovery runs on the Instabox server (docs/recovery-proof.md)

Output: lab/public/figures/*.png, *.svg and manifest.json (captions and data provenance).

Usage:  pip install matplotlib numpy
        python lab/scripts/make_figures.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

HERE = Path(__file__).resolve().parent
LAB = HERE.parent
ROOT = LAB.parent
OUT = LAB / "public" / "figures"
SIM_FILE = HERE / "data" / "sim_runs.json"
EVAL_FILE = ROOT / "docs" / "eval-runs" / "heldout-after.json"
RECOVERY_FILE = ROOT / "docs" / "recovery-runs" / "runs.jsonl"
SEED = 20260101
RNG = np.random.default_rng(SEED)

C_WITH = "#15803d"
C_WITHOUT = "#b91c1c"
C_AI = "#6d28d9"
C_RULES = "#475569"
C_HYBRID = "#0e7490"
C_REAL = "#d97706"
C_SIM = "#2459e6"
GRID = "#e2e8f0"

plt.rcParams.update(
    {
        "figure.facecolor": "white",
        "axes.facecolor": "white",
        "axes.edgecolor": "#94a3b8",
        "axes.labelcolor": "#0f172a",
        "text.color": "#0f172a",
        "xtick.color": "#334155",
        "ytick.color": "#334155",
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.grid": True,
        "grid.color": GRID,
        "grid.linewidth": 0.8,
        "font.size": 10,
        "axes.titlesize": 12,
        "axes.titleweight": "bold",
        "legend.frameon": False,
        "svg.hashsalt": "sentinel-lab",
        "svg.fonttype": "none",
    }
)

LABELS = {
    "cpu_hog": "CPU hog",
    "memory_leak": "Memory leak",
    "latency": "Latency spike",
    "crash": "Crash",
    "dependency_down": "Database down",
    "bad_deploy": "Bad deployment",
    "disk_full": "Disk full",
    "pool_exhaustion": "Pool exhausted",
    "dns_timeout": "DNS timeouts",
    "cache_eviction": "Cache eviction",
    "corrupted_volume": "Corrupted volume",
}
REAL_FAULTS = {"cpu_hog", "memory_leak", "latency", "crash", "dependency_down", "bad_deploy"}
GRADUAL = {"memory_leak", "disk_full", "pool_exhaustion", "cache_eviction"}
# the metric that tells the story of each fault, on the service where it was injected
KEY_METRIC = {
    "cpu_hog": ("cpu_percent", "CPU (%)"),
    "memory_leak": ("memory_percent", "Memory (%)"),
    "latency": ("p95_latency_ms", "p95 latency (ms)"),
    "crash": ("container_up", "Container running (1 = up)"),
    "dependency_down": ("container_up", "Container running (1 = up)"),
    "bad_deploy": ("error_rate", "Error rate"),
    "disk_full": ("disk_percent", "Disk used (%)"),
    "pool_exhaustion": ("pool_used_percent", "Connection pool used (%)"),
    "dns_timeout": ("p95_latency_ms", "p95 latency (ms)"),
    "cache_eviction": ("cache_hit_ratio", "Cache hit ratio"),
}

MANIFEST: list[dict] = []


# ---------------------------------------------------------------------------------------- inputs
def load_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def load_recovery() -> list[dict]:
    rows: list[dict] = []
    try:
        for line in RECOVERY_FILE.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rows.append(json.loads(line))
    except (OSError, ValueError):
        return []
    return rows


def fallback_sim() -> dict:
    """Used only when sim_runs.json is missing: plausible shapes, NOT produced by the Lab engine."""
    base = {
        "cpu_hog": 40, "memory_leak": 52, "latency": 39, "crash": 39, "dependency_down": 39,
        "bad_deploy": 42, "disk_full": 71, "pool_exhaustion": 72, "dns_timeout": 39, "cache_eviction": 48,
    }
    scenarios = {}
    for sid, mean in base.items():
        runs = []
        for seed in range(1, 31):
            ttr = float(RNG.normal(mean, 2.2))
            mttd = float(max(0.0, RNG.normal(14 if sid in GRADUAL else 1.5, 1.2)))
            runs.append({"seed": seed, "outcome": "recovered", "mttd": mttd, "ttr": ttr, "downtime": int(max(0, RNG.normal(8, 3))), "attempts": 0})
        scenarios[sid] = {"name": LABELS[sid], "expectation": "recovers", "service": "orders-api", "fault": sid, "runs": runs}
    return {"scenarios": scenarios, "traces": {}, "seeds": list(range(1, 31)), "fallback": True}


# ---------------------------------------------------------------------------------------- helpers
def save(fig, fid: str, title: str, caption: str, provenance: str, source: str, group: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    fig.savefig(OUT / f"{fid}.png", dpi=120, bbox_inches="tight", metadata={"Software": None})
    fig.savefig(OUT / f"{fid}.svg", bbox_inches="tight", metadata={"Date": None})
    plt.close(fig)
    MANIFEST.append(
        {
            "id": fid,
            "title": title,
            "caption": caption,
            "provenance": provenance,
            "source": source,
            "png": f"figures/{fid}.png",
            "svg": f"figures/{fid}.svg",
            "group": group,
        }
    )
    print(f"  {fid}")


def footer(fig, text: str, y: float = -0.02) -> None:
    fig.text(0.01, y, text, fontsize=8, color="#475569", ha="left", va="top")


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return 0.0, 0.0
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * np.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return max(0.0, c - h), min(1.0, c + h)


# ---------------------------------------------------------------------------------------- figures
def fig_recovery_time(sim: dict, recovery: list[dict]) -> None:
    rows = []
    for sid, sc in sim["scenarios"].items():
        ttrs = [r["ttr"] for r in sc["runs"] if r["outcome"] == "recovered" and r["ttr"] is not None]
        rows.append((sid, ttrs, len(sc["runs"])))
    fixable = [r for r in rows if r[1]]
    fixable.sort(key=lambda r: np.median(r[1]))
    stuck = [r for r in rows if not r[1]]
    fig, ax = plt.subplots(figsize=(10, 5.4))
    for i, (sid, ttrs, _) in enumerate(fixable):
        ax.boxplot(ttrs, positions=[i], vert=False, widths=0.5, showfliers=False, patch_artist=True,
                   boxprops=dict(facecolor="#dbeafe", edgecolor=C_SIM), medianprops=dict(color=C_SIM, linewidth=2),
                   whiskerprops=dict(color=C_SIM), capprops=dict(color=C_SIM))
        jitter = RNG.uniform(-0.17, 0.17, len(ttrs))
        ax.scatter(ttrs, i + jitter, s=9, color=C_SIM, alpha=0.55, zorder=3)
    real = [r["ttr_s"] for r in recovery if r.get("label") == "final" and r.get("outcome") == "resolved" and r.get("ttr_s")]
    if real:
        idx = next((i for i, (sid, _, _) in enumerate(fixable) if sid == "cpu_hog"), None)
        if idx is not None:
            ax.scatter(real, [idx] * len(real), marker="D", s=46, color=C_REAL, edgecolor="white", zorder=4,
                       label=f"real runs on the Instabox server ({len(real)}, CPU hog)")
    ax.set_yticks(range(len(fixable)))
    ax.set_yticklabels([LABELS.get(r[0], r[0]) for r in fixable])
    ax.set_xlabel("Time to recover, seconds from fault start to verified recovery")
    ax.set_title("How long Sentinel takes to recover, by fault")
    ax.grid(axis="y", visible=False)
    if real:
        ax.legend(loc="lower right")
    note = ""
    if stuck:
        note = "  Not shown: " + ", ".join(f"{LABELS.get(s, s)} (escalates in {n}/{n} runs)" for s, _, n in stuck) + "."
    n_runs = len(sim["scenarios"][fixable[0][0]]["runs"])
    footer(fig, f"Simulated: Lab engine, {n_runs} seeds per scenario (dots), box = quartiles.{note}" + ("  Diamonds are real measurements (docs/recovery-runs)." if real else ""))
    fb = " Fallback generator, NOT the Lab engine." if sim.get("fallback") else ""
    save(
        fig, "recovery_time_by_scenario", "Recovery time per fault",
        "Each dot is one simulated run; boxes show the quartiles. Faults that need a stabilisation wait plus a gradual build-up (disk, pool, memory) take longer to confirm. "
        "Orange diamonds, when present, are real recovery runs of the CPU hog on the live server. The simulator is tuned to the same safeguards, not fitted to those runs." + fb,
        "mixed" if real else "simulated",
        "Lab engine, 30 seeds per scenario (lab/scripts/data/sim_runs.json)" + ("; real runs from docs/recovery-runs/runs.jsonl" if real else ""),
        "Lab simulator results",
    )


def fig_detection_latency(sim: dict, recovery: list[dict]) -> None:
    sudden, gradual = [], []
    for sid, sc in sim["scenarios"].items():
        for r in sc["runs"]:
            if r.get("mttd") is None:
                continue
            (gradual if sid in GRADUAL else sudden).append(r["mttd"])
    top = int(max(sudden + gradual + [10])) + 3
    bins = np.arange(0, top + 2, 2)
    fig, ax = plt.subplots(figsize=(9, 4.6))
    ax.hist([sudden, gradual], bins=bins, stacked=True, color=[C_SIM, "#93c5fd"], label=["sudden onset (crash, CPU, deploy, ...)", "gradual build-up (memory, disk, pool, cache)"], edgecolor="white")
    real = [r["detect_s"] for r in recovery if r.get("detect_s") is not None and r.get("outcome") == "resolved"]
    if real:
        ax.plot(real, [-0.4] * len(real), "|", color=C_REAL, markersize=14, markeredgewidth=2, clip_on=False, label=f"real runs ({len(real)})")
    ax.set_xlabel("Detection latency, seconds from fault start to the first alert")
    ax.set_ylabel("Number of simulated runs")
    ax.set_title("How quickly the detector notices a problem")
    ax.legend(loc="upper right")
    footer(fig, "Simulated: Lab engine, all scenarios x 30 seeds. Rule alerts fire at once; statistical alerts wait for 3 breaches. Orange ticks: real detect_s values.")
    save(
        fig, "detection_latency", "Detection latency histogram",
        "Sudden faults are caught within a few seconds, mostly by hard rules or the moving-average jump. Gradual faults are caught when the metric has moved far enough from its baseline, which takes 10 to 35 simulated seconds. "
        "The real runs are few (the real collector samples every 5 s) and are shown only as tick marks." + (" Fallback generator, NOT the Lab engine." if sim.get("fallback") else ""),
        "mixed" if real else "simulated",
        "Lab engine, 30 seeds per scenario" + ("; real detect_s from docs/recovery-runs/runs.jsonl" if real else ""),
        "Lab simulator results",
    )


def fig_downtime(sim: dict) -> None:
    rows = []
    for sid, sc in sim["scenarios"].items():
        d = [r["downtime"] for r in sc["runs"]]
        rows.append((sid, np.percentile(d, [25, 50, 75]), sc["expectation"]))
    rows.sort(key=lambda r: r[1][1])
    fig, ax = plt.subplots(figsize=(10, 5.2))
    for i, (sid, q, exp) in enumerate(rows):
        color = C_WITHOUT if exp == "escalates" else C_SIM
        ax.barh(i, q[1], color=color, alpha=0.85)
        ax.plot([q[0], q[2]], [i, i], color="#0f172a", linewidth=1.6)
        ax.text(q[2] + 1, i, f"{q[1]:.0f} s", va="center", fontsize=9)
    ax.set_yticks(range(len(rows)))
    ax.set_yticklabels([LABELS.get(r[0], r[0]) for r in rows])
    ax.set_xlabel("Seconds users saw errors or very slow answers (median, whiskers = quartiles)")
    ax.set_title("User-facing downtime per scenario")
    ax.grid(axis="y", visible=False)
    footer(fig, "Simulated: Lab engine, 30 seeds per scenario. Red: Sentinel cannot fix it and escalates, so users keep seeing errors. Some faults never reach users (cache eviction).")
    save(
        fig, "downtime_by_scenario", "User-facing downtime",
        "Downtime counts the seconds the gateway returned errors or answered slower than 500 ms. A restart costs a few seconds by itself; the corrupted-volume scenario shows what no fix looks like.",
        "simulated", "Lab engine, 30 seeds per scenario", "Lab simulator results",
    )


def fig_ai_vs_rules() -> None:
    data = load_json(EVAL_FILE)
    if not data:
        print("  (skipped ai_vs_rules_accuracy: docs/eval-runs/heldout-after.json not found)")
        return

    def root_ok(x: dict) -> bool:
        got = (x["reported_service"], x["reported_category"])
        if got == (x["expected_service"], x["expected_category"]):
            return True
        return any(got == (a[0], a[1]) for a in (x.get("alt_causes") or []))

    def action_ok(x: dict) -> bool:
        return [x["action_type"], x["action_target"]] in [list(a) for a in x["acceptable_actions"]]

    results = data["results"]
    paths = {"rule_based": "Rules only", "llm": "AI only", "hybrid": "Hybrid"}
    colors = {"rule_based": C_RULES, "llm": C_AI, "hybrid": C_HYBRID}
    families = sorted({x["family"] for x in results}, key=lambda f: [x["family"] for x in results].index(f))
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(14, 5.8), gridspec_kw={"width_ratios": [2.1, 1]})
    w = 0.38
    for j, p in enumerate(["rule_based", "llm"]):
        vals, errs = [], []
        for f in families:
            rs = [x for x in results if x["path"] == p and x["family"] == f]
            k = sum(root_ok(x) for x in rs)
            vals.append(100 * k / len(rs))
        xs = np.arange(len(families)) + (j - 0.5) * w
        ax1.bar(xs, vals, w, color=colors[p], label=paths[p])
    ax1.set_xticks(range(len(families)))
    ax1.set_xticklabels([f.replace("_", "\n") for f in families], fontsize=8)
    ax1.set_ylim(0, 108)
    ax1.set_ylabel("Right root cause (%)")
    ax1.set_title("Root-cause accuracy by incident family")
    ax1.legend(loc="upper center", bbox_to_anchor=(0.5, -0.16), ncol=2)
    ax1.grid(axis="x", visible=False)

    names = ["Root cause", "Action"]
    xs = np.arange(2)
    for j, p in enumerate(["rule_based", "llm", "hybrid"]):
        rs = [x for x in results if x["path"] == p]
        ks = [sum(root_ok(x) for x in rs), sum(action_ok(x) for x in rs)]
        vals = [100 * k / len(rs) for k in ks]
        los = [100 * wilson(k, len(rs))[0] for k in ks]
        his = [100 * wilson(k, len(rs))[1] for k in ks]
        pos = xs + (j - 1) * 0.26
        ax2.bar(pos, vals, 0.26, color=colors[p], label=paths[p], yerr=[np.array(vals) - los, np.array(his) - np.array(vals)], error_kw=dict(ecolor="#0f172a", elinewidth=1, capsize=3))
        for px, v, k in zip(pos, vals, ks):
            ax2.text(px, 4, f"{k}/{len(rs)}", ha="center", va="bottom", fontsize=8, color="white", rotation=90)
    ax2.set_xticks(xs)
    ax2.set_xticklabels(names)
    ax2.set_ylim(0, 108)
    ax2.set_title("All 90 held-out runs")
    ax2.legend(loc="upper center", bbox_to_anchor=(0.5, -0.1), ncol=3, fontsize=8)
    ax2.grid(axis="x", visible=False)
    footer(fig, "Real LLM calls on synthetic incidents: docs/eval-runs/heldout-after.json (see docs/evaluation-report.md). Held-out seeds 9101-9110, 10 runs per family. Whiskers: 95% Wilson interval.", y=-0.1)
    save(
        fig, "ai_vs_rules_accuracy", "AI versus rules, held-out evaluation",
        "In the held-out evaluation (real calls to a hosted model, scored on synthetic incidents) the rule-based analyzer found the right root cause in 53 of 90 runs and the AI in 86 of 90. The gap comes from cascading, novel and conflicting incidents; "
        "for clean incidents the rules are as good, instantly and for free. The incidents are synthetic and written by the same authors as the prompt, so read the numbers as indicative, not as a benchmark.",
        "real", "docs/eval-runs/heldout-after.json, scored as in docs/evaluation-report.md", "Real measurements from the Sentinel project",
    )


def fig_real_recovery(recovery: list[dict]) -> None:
    ok = [r for r in recovery if r.get("outcome") == "resolved" and r.get("ttr_s")]
    if not ok:
        print("  (skipped real_recovery_runs: no resolved runs in docs/recovery-runs/runs.jsonl)")
        return
    groups: dict[str, list[float]] = {}
    for r in ok:
        groups.setdefault(r.get("label", "run"), []).append(float(r["ttr_s"]))
    labels = list(groups)
    fig, ax = plt.subplots(figsize=(7.5, 4.6))
    for i, lab in enumerate(labels):
        vals = groups[lab]
        ax.bar(i, np.mean(vals), 0.55, color=C_REAL, alpha=0.8)
        ax.scatter([i] * len(vals), vals, color="#0f172a", s=22, zorder=3)
        ax.text(i, np.mean(vals) + 2, f"mean {np.mean(vals):.0f} s\nn={len(vals)}", ha="center", fontsize=9)
    ax.set_xticks(range(len(labels)))
    ax.set_xticklabels([f"{l}" for l in labels])
    ax.set_ylabel("Time to recover (s)")
    ax.set_title("Real recovery runs: CPU hog on the live server")
    ax.set_ylim(0, max(max(v) for v in groups.values()) * 1.35)
    ax.grid(axis="x", visible=False)
    footer(fig, "Real data: docs/recovery-runs/runs.jsonl (resolved runs only). 'before' and 'final' are labels of two measurement rounds, see docs/recovery-proof.md.")
    save(
        fig, "real_recovery_runs", "Real recovery runs",
        "Resolved CPU-hog runs measured on the live Instabox server, in two rounds. Only a handful of runs per round exist and only one fault was measured, so this is a spot check, not a distribution.",
        "real", "docs/recovery-runs/runs.jsonl", "Real measurements from the Sentinel project",
    )


MARKERS = (("onsetT", "fault starts", "#dc2626"), ("detectedT", "detected", "#d97706"), ("actedT", "action", "#2563eb"), ("recoveredT", "recovered", "#16a34a"))


def marker_lines(ax, times: dict) -> None:
    for key, _name, color in MARKERS:
        x = times.get(key)
        if x is not None:
            ax.axvline(x, color=color, linestyle="--", linewidth=1.1)

def fig_trace(sid: str, tr: dict) -> None:
    metric, label = KEY_METRIC[sid]
    svc = tr["service"]
    w, wo = tr["with_sentinel"], tr["without_sentinel"]
    if metric not in w.get(svc, {}):
        metric, label = "p95_latency_ms", "p95 latency (ms)"
    n = tr["length"]
    t = np.arange(n)
    start = 25
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(10, 6.4), sharex=True, gridspec_kw={"height_ratios": [1, 1]})
    ax1.plot(t, wo[svc][metric], color=C_WITHOUT, linestyle="--", linewidth=1.6, label="without Sentinel (nobody acts)")
    ax1.plot(t, w[svc][metric], color=C_WITH, linewidth=1.8, label="with Sentinel")
    ax1.set_ylabel(f"{svc}\n{label}")
    ax1.set_xlim(start, n - 1)
    handles, names = ax1.get_legend_handles_labels()
    for key, name, color in MARKERS:
        if tr["times"].get(key) is not None:
            handles.append(plt.Line2D([], [], color=color, linestyle="--"))
            names.append(name)
    ax1.legend(handles, names, loc="upper left", bbox_to_anchor=(1.01, 1.0), fontsize=8.5)
    ax2.plot(t, wo["gateway"]["error_rate"], color=C_WITHOUT, linestyle="--", linewidth=1.6)
    ax2.plot(t, w["gateway"]["error_rate"], color=C_WITH, linewidth=1.8)
    ax2.set_ylabel("gateway\nerror rate (what users see)")
    ax2.set_xlabel("simulated seconds")
    for a, b in tr["downtime"]:
        ax2.axvspan(a, b + 1, color="#dc2626", alpha=0.10, linewidth=0)
    for ax, lab in ((ax1, True), (ax2, False)):
        marker_lines(ax, tr["times"])
    ttr = None if tr["times"].get("recoveredT") is None else tr["times"]["recoveredT"] - tr["times"]["onsetT"]
    real = " (also injected in the real demo)" if sid in REAL_FAULTS else " (Lab-only fault)"
    fig.suptitle(f"{LABELS[sid]} on {svc}{real}", fontweight="bold", y=0.995)
    footer(fig, f"Simulated: Lab engine, seed {tr['seed']}, same noise with and without Sentinel. Shaded: seconds users saw failures with Sentinel acting. Time to recover: {ttr} s.")
    save(
        fig, f"trace_{sid}", f"Before and after: {LABELS[sid]}",
        f"The same simulated fault with the same noise, once left alone (red dashed) and once with Sentinel acting (green). Dashed vertical lines mark the fault start, detection, action and verified recovery. "
        f"Time to recover in this run: {ttr} s.",
        "simulated", f"Lab engine, scenario {sid}, seed {tr['seed']}", "Before and after, one figure per fault",
    )


def fig_overview(sim: dict) -> None:
    traces = sim.get("traces") or {}
    ids = [s for s in LABELS if s in traces]
    if not ids:
        print("  (skipped before_after_overview: no traces in sim_runs.json)")
        return
    cols = 5
    rows = int(np.ceil(len(ids) / cols))
    fig, axes = plt.subplots(rows, cols, figsize=(15, 2.7 * rows), sharey=True)
    axes = np.atleast_2d(axes)
    for ax in axes.ravel():
        ax.set_visible(False)
    for ax, sid in zip(axes.ravel(), ids):
        tr = traces[sid]
        ax.set_visible(True)
        t = np.arange(tr["length"])
        ax.plot(t, tr["without_sentinel"]["gateway"]["error_rate"], color=C_WITHOUT, linestyle="--", linewidth=1.3)
        ax.plot(t, tr["with_sentinel"]["gateway"]["error_rate"], color=C_WITH, linewidth=1.5)
        ax.axvline(tr["times"]["onsetT"], color="#dc2626", linestyle=":", linewidth=1)
        ax.set_title(LABELS[sid], fontsize=10)
        ax.set_xlim(25, tr["length"] - 1)
        ax.tick_params(labelsize=8)
    axes[0, 0].set_ylabel("gateway error rate")
    handles = [plt.Line2D([], [], color=C_WITHOUT, linestyle="--"), plt.Line2D([], [], color=C_WITH)]
    fig.legend(handles, ["without Sentinel", "with Sentinel"], loc="lower center", ncol=2, bbox_to_anchor=(0.5, -0.02))
    fig.suptitle("What users see with and without Sentinel, all ten faults", fontweight="bold")
    fig.tight_layout()
    footer(fig, "Simulated: Lab engine, seed 7 for every fault. Dotted vertical line: the moment the fault starts.")
    save(
        fig, "before_after_overview", "Before and after, all faults",
        "Gateway error rate for all ten faults, left alone (red dashed) and with Sentinel acting (green). Faults that never reach users (CPU hog, memory leak, cache eviction) only show as a slowdown, see the per-fault figures.",
        "simulated", "Lab engine, seed 7", "Before and after, one figure per fault",
    )


# ---------------------------------------------------------------------------------------- main
def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    sim = load_json(SIM_FILE)
    if not sim:
        print("note: lab/scripts/data/sim_runs.json not found (run `npm run figures:data` in lab/). Using a labelled fallback generator.")
        sim = fallback_sim()
    recovery = load_recovery()
    print(f"inputs: simulator={'fallback' if sim.get('fallback') else 'Lab engine'}, real recovery rows={len(recovery)}, eval file={'yes' if EVAL_FILE.exists() else 'no'}")
    print("figures:")
    fig_ai_vs_rules()
    fig_real_recovery(recovery)
    fig_recovery_time(sim, recovery)
    fig_detection_latency(sim, recovery)
    fig_downtime(sim)
    fig_overview(sim)
    for sid in LABELS:
        tr = (sim.get("traces") or {}).get(sid)
        if tr:
            fig_trace(sid, tr)
    order = {"Real measurements from the Sentinel project": 0, "Lab simulator results": 1, "Before and after, one figure per fault": 2}
    MANIFEST.sort(key=lambda m: order.get(m["group"], 9))
    (OUT / "manifest.json").write_text(json.dumps({"generated": "deterministic build (seed 20260101)", "figures": MANIFEST}, indent=1), encoding="utf-8")
    print(f"wrote {len(MANIFEST)} figures and manifest.json to {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
