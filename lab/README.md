# Sentinel Lab

An interactive in-browser playground for Project Sentinel (Vite, React, TypeScript, Recharts). No backend and no Clerk are needed. Public site: https://vtrsharvin-sj.github.io/Project-Sentinel/

```
npm install
npm run dev          # http://localhost:5173/Project-Sentinel/
npm test             # Vitest: engine, AI client, history, components
npm run build        # tsc + vite build into dist/
VITE_BASE=/ npm run build   # root deployment
npm run figures      # re-run the engine, then python scripts/make_figures.py (needs matplotlib, numpy)
```

- **One-click row.** The Playground opens with the same six one-click problems as the dashboard's quick scenarios (overload a service, leak memory, slow responses, crash a service, take the database down, release a bad update). One click selects the Lab scenario and starts the run. The data is Lab data, generated in your browser.
- **Data provenance** (the same table is on the Lab's How it works page and in the main README).
  - *Live server data* is real: real Docker containers of a real containerised demo application, real faults and measured recovery times. It is on the [dashboard](https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech) and in `docs/recovery-proof.md`. The Lab never shows it.
  - *Browser playground data* is everything in this Lab: **Lab data (generated in your browser)** by the Lab engine, a model of four demo services. No server is contacted for it and no real container is touched.
  - *Synthetic evaluation data* is the 96% vs 59% AI-versus-rules result: synthetic scenarios written by the authors, scored with real model calls.
  - Each Matplotlib figure keeps its own label: real, simulated or mixed.
- `src/engine/`: pure TypeScript (Lab engine, faults, detector, correlator, analyzer, planner, safeguards, verifier, agent, schema validation, offline author, history, Matplotlib export). No DOM, no I/O.
- `src/ai/client.ts`: calls `POST /api/sandbox/author` and `/api/sandbox/analyze` of the sandbox proxy (`backend/sentinel/sandbox.py`). Every answer is validated again and every call has an offline fallback.
- `scripts/make_figures.py`: writes `public/figures/` (PNG, SVG, manifest.json) from the Lab engine runs and the real data in `docs/`.
- Routing uses `HashRouter`, so every route works on GitHub Pages without rewrites.
- Settings: see `.env.example` (public values only).
