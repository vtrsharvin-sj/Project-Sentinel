import { ArrowRight, BarChart3, Bot, Eye, ExternalLink, FlaskConical, History, Play, ShieldCheck, Sparkles, Wrench, Zap } from 'lucide-react'
import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { DASHBOARD_URL, REPO_URL } from '../components/Layout'
import { Term } from '../components/Term'
import { SCENARIOS } from '../engine/scenarios'
import { FAULT_LIBRARY } from '../engine/faults'

function HeroVisual() {
  // A static picture of the story: healthy, fault, detection, action, recovery.
  return (
    <div className="hero-visual" aria-hidden>
      <svg viewBox="0 0 440 220" width="100%" role="presentation">
        <defs>
          <linearGradient id="hv-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--color-critical)" stopOpacity=".22" />
            <stop offset="1" stopColor="var(--color-critical)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <rect x="150" y="14" width="136" height="168" fill="url(#hv-fill)" rx="6" />
        <path d="M10 150 C 40 146 60 152 90 148 S 130 150 150 146 L 160 48 C 180 40 200 46 230 42 L 260 50 L 286 138 C 300 150 330 146 350 150 S 400 148 430 150" fill="none" stroke="var(--color-primary)" strokeWidth="3" strokeLinejoin="round" />
        {[
          { x: 150, c: '#dc2626', t: 'fault' },
          { x: 176, c: '#d97706', t: 'detected' },
          { x: 232, c: '#2563eb', t: 'fix' },
          { x: 286, c: '#16a34a', t: 'verified' },
        ].map((m) => (
          <g key={m.t}>
            <line x1={m.x} y1="18" x2={m.x} y2="182" stroke={m.c} strokeDasharray="4 3" strokeWidth="1.6" />
            <text x={m.t === 'fault' ? m.x - 4 : m.x + 4} y="30" textAnchor={m.t === 'fault' ? 'end' : 'start'} fontSize="11" fontWeight="700" fill={m.c}>
              {m.t}
            </text>
          </g>
        ))}
        <text x="14" y="206" fontSize="11" fill="var(--color-text-muted)">
          errors per second, Lab data
        </text>
      </svg>
      <div className="row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
        <span className="badge crit">Break</span>
        <span className="badge warn">Notice</span>
        <span className="badge info">Fix</span>
        <span className="badge ok">Verify</span>
      </div>
    </div>
  )
}

export function LandingPage() {
  useEffect(() => {
    document.title = 'Sentinel Lab: break it, watch it heal'
  }, [])
  const quick = ['cpu_hog', 'bad_deploy', 'dependency_down', 'cache_eviction'].map((id) => SCENARIOS.find((s) => s.id === id)!)
  return (
    <>
      <section className="hero" aria-labelledby="hero-h">
        <div className="hero-inner">
          <div>
            <span className="badge info">
              <FlaskConical size={13} aria-hidden /> Free playground, runs in your browser
            </span>
            <h1 id="hero-h" style={{ marginTop: 14 }}>
              Break it. <span className="gradient-text">Watch it heal.</span>
            </h1>
            <p className="lead">
              Sentinel Lab is an interactive in-browser playground: break a modelled system, then watch Project Sentinel notice the problem, work out the cause, fix it with safe actions and prove the fix worked. Every graph and every decision is yours to inspect.
            </p>
            <div className="hero-actions">
              <Link to="/playground" className="btn primary lg">
                <Play size={18} aria-hidden /> Try it now
              </Link>
              <Link to="/docs" className="btn lg">
                How it works <ArrowRight size={18} aria-hidden />
              </Link>
            </div>
            <p className="hero-note">
              <ShieldCheck size={16} aria-hidden /> No sign-up. No real servers are touched: all data is <Term id="simulated">Lab data (generated in your browser)</Term>.
            </p>
          </div>
          <HeroVisual />
        </div>
      </section>

      <section className="section" aria-labelledby="how-h">
        <div className="section-title">
          <h2 id="how-h">How it works in three steps</h2>
          <p>You do not need to know anything about operations. Each step tells you the next click.</p>
        </div>
        <ol className="steps" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          <li className="card step">
            <span className="num" aria-hidden>
              1
            </span>
            <Zap className="ico" size={28} aria-hidden />
            <h3>Break something</h3>
            <p className="muted">Pick one of ten ready-made problems, or describe your own in plain English and let the AI turn it into a Lab scenario.</p>
          </li>
          <li className="card step">
            <span className="num" aria-hidden>
              2
            </span>
            <Eye className="ico" size={28} aria-hidden />
            <h3>Watch Sentinel work</h3>
            <p className="muted">
              It <Term id="detector">detects</Term> the change, <Term id="root-cause">diagnoses</Term> the cause, acts through safeguards, and <Term id="verifier">verifies</Term> that the fix worked. You approve risky steps.
            </p>
          </li>
          <li className="card step">
            <span className="num" aria-hidden>
              3
            </span>
            <BarChart3 className="ico" size={28} aria-hidden />
            <h3>Inspect and compare</h3>
            <p className="muted">Open charts, the dependency graph and the anomaly heat map. Every run is saved, so you can compare runs and export them.</p>
          </li>
        </ol>
        <div className="row" style={{ justifyContent: 'center', marginTop: 'var(--space-5)' }}>
          {quick.map((s) => (
            <Link key={s.id} className="chip" to={`/playground?scenario=${s.id}`}>
              <Play size={12} aria-hidden /> {FAULT_LIBRARY[s.fault.type].label}
            </Link>
          ))}
        </div>
      </section>

      <section className="section" aria-labelledby="feat-h" style={{ paddingTop: 0 }}>
        <div className="section-title">
          <h2 id="feat-h">What is inside</h2>
        </div>
        <div className="features">
          {[
            { icon: Wrench, title: 'The real decision logic', text: 'The detector, correlator, rule-based analyzer, planner, safeguards and verifier are ports of the real Sentinel code, running in TypeScript.' },
            { icon: Sparkles, title: 'Create your own problem', text: 'Describe a failure in words. The AI writes the scenario, the Lab checks it strictly, and a keyword-based author takes over when the AI is offline.' },
            { icon: Bot, title: 'AI vs rules', text: 'Ask the AI to diagnose a live incident. See its root cause, evidence you can click on the chart, and where it disagrees with the rules.' },
            { icon: BarChart3, title: 'Graphs and Matplotlib', text: 'Live charts, a dependency graph, a heat map, run comparison and pre-rendered Matplotlib figures. Export any run as a Python script.' },
            { icon: ShieldCheck, title: 'Safe by design', text: 'Allowlisted actions, approval for rollback and isolate, rate limit, cool-down and dry-run. Sentinel escalates to a person when it cannot fix a problem.' },
            { icon: History, title: 'History you own', text: 'Every run is stored in your browser. Compare runs, delete them, export and import them as JSON.' },
            { icon: FlaskConical, title: 'Reproducible', text: 'A seed fixes the noise. The same scenario and seed always produce the same run.' },
            { icon: Eye, title: 'Honest about limits', text: 'The Lab is a model, not a benchmark. The docs say what is Lab data and what the real system measured.' },
          ].map(({ icon: Icon, title, text }) => (
            <div key={title} className="card feature">
              <div className="ico">
                <Icon size={20} aria-hidden />
              </div>
              <h3>{title}</h3>
              <p className="muted small">{text}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="section" style={{ paddingTop: 0 }}>
        <div className="card" style={{ textAlign: 'center' }}>
          <h2>See the real thing</h2>
          <p className="muted" style={{ maxWidth: '60ch', margin: '8px auto 16px' }}>
            Project Sentinel also runs for real: it watches Docker containers on a server, recovers them and records everything on a dashboard.
          </p>
          <div className="row" style={{ justifyContent: 'center' }}>
            <a className="btn" href={DASHBOARD_URL} target="_blank" rel="noreferrer">
              Live dashboard <ExternalLink size={14} aria-hidden />
            </a>
            <a className="btn" href={REPO_URL} target="_blank" rel="noreferrer">
              Source on GitHub <ExternalLink size={14} aria-hidden />
            </a>
          </div>
        </div>
      </section>
    </>
  )
}
