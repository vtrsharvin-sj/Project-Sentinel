# Documentation index

Back to the [project README](../README.md). Documents are grouped by what you want to know.

## Understand the system

| Document | What it covers |
| --- | --- |
| [architecture.md](architecture.md) | Components, data flow, dependency graph, data model, incident lifecycle, safeguard order, container layout, security design |
| [ai-techniques.md](ai-techniques.md) | Where the LLM is used, prompts and schemas, redaction, prompt-injection defence, evidence verification, fallbacks, Copilot, review fact-checking, responsible-AI controls |
| [cloud-notes.md](cloud-notes.md) | Cloud architecture, scalability, reliability, cost and free-tier use, SQLite limits and migration path, Instabox constraints |

## See the proof

| Document | What it covers |
| --- | --- |
| [recovery-proof.md](recovery-proof.md) | Generated report of repeated live recoveries, verified by an independent health check. Raw data in [recovery-runs/](recovery-runs) |
| [evaluation-report.md](evaluation-report.md) | Generated evaluation of rules vs AI vs hybrid on tuning and held-out synthetic scenarios, with calibration, injection and miss tables. Raw runs in [eval-runs/](eval-runs), summary in [eval-runs/summary.md](eval-runs/summary.md) |
| [deployment-log.md](deployment-log.md) | Chronological record of the live deployment: bugs found on the real stack, fixes, tests, live results, the Lab and sandbox deployment |

## Run and demonstrate it

| Document | What it covers |
| --- | --- |
| [demo-walkthrough.md](demo-walkthrough.md) | Pre-demo checklist, three ways to run the demo, expected results and timings, a 2-minute pitch script, judge Q&A |

## Engineering notes

| Document | What it covers |
| --- | --- |
| [server-discovery.md](server-discovery.md) | Read-only discovery of the Instabox server, done before any change |
| [llm-probe.md](llm-probe.md) | Probe of the hosted LLM endpoint and the reasoning behind the model choice |
| [adaption-probe.md](adaption-probe.md) | Internal note on the Adaption API behind the public Lab sandbox. It is the only document that names the sandbox model |

## Assets

| Folder | Content |
| --- | --- |
| [assets/](assets) | README banner and logo (SVG) and cropped screenshots used in the README |
| [screenshots/](screenshots) | Dashboard screens (desktop and phone, light and dark) and Sentinel Lab screens |

## Related

- [lab/README.md](../lab/README.md): Sentinel Lab, the interactive in-browser playground (its data is generated in your browser)
- [.env.example](../.env.example): every configuration variable
- [.github/workflows](../.github/workflows): CI and GitHub Pages deployment
- [.kiro/specs/project-sentinel](../.kiro/specs/project-sentinel): requirements, design and task list the system was built from
