# Sentinel Lab

A static, browser-only playground for Project Sentinel (Vite, React, TypeScript, Recharts). No backend and no Clerk are needed. Public site: https://vtrsharvin-sj.github.io/Project-Sentinel/

```
npm install
npm run dev          # http://localhost:5173/Project-Sentinel/
npm test             # Vitest: engine, AI client, history, components
npm run build        # tsc + vite build into dist/
VITE_BASE=/ npm run build   # root deployment
npm run figures      # re-run the engine, then python scripts/make_figures.py (needs matplotlib, numpy)
```

- `src/engine/`: pure TypeScript (simulator, faults, detector, correlator, analyzer, planner, safeguards, verifier, agent, schema validation, offline author, history, Matplotlib export). No DOM, no I/O.
- `src/ai/client.ts`: calls `POST /api/sandbox/author` and `/api/sandbox/analyze` of the sandbox proxy (`backend/sentinel/sandbox.py`). Every answer is validated again and every call has an offline fallback.
- `scripts/make_figures.py`: writes `public/figures/` (PNG, SVG, manifest.json) from the Lab engine runs and the real data in `docs/`.
- Routing uses `HashRouter`, so every route works on GitHub Pages without rewrites.
- Settings: see `.env.example` (public values only).
