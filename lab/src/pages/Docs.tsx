import { ExternalLink } from 'lucide-react'
import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { DASHBOARD_URL, REPO_URL } from '../components/Layout'
import { Term } from '../components/Term'
import { FAULT_LIBRARY } from '../engine/faults'
import { FAULT_TYPES } from '../engine/types'

function Architecture() {
  const Box = ({ x, y, w = 150, h = 46, t, s, cls = 'box' }: { x: number; y: number; w?: number; h?: number; t: string; s?: string; cls?: string }) => (
    <g>
      <rect className={cls} x={x} y={y} width={w} height={h} rx={10} />
      <text x={x + w / 2} y={y + (s ? 20 : 28)} textAnchor="middle">
        {t}
      </text>
      {s && (
        <text className="sub" x={x + w / 2} y={y + 36} textAnchor="middle">
          {s}
        </text>
      )}
    </g>
  )
  return (
    <svg className="arch" viewBox="0 0 760 330" role="img" aria-label="Architecture: in the browser the Lab engine feeds the detector, correlator, analyzer and planner; actions pass the safeguards and return to the Lab engine; the verifier checks the result. Optional AI calls go through a proxy that holds the key.">
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10z" />
        </marker>
      </defs>
      <rect x="6" y="6" width="748" height="226" rx="14" fill="none" stroke="var(--color-border)" strokeDasharray="6 4" />
      <text x="20" y="26" className="sub">
        Your browser (static site on GitHub Pages, no backend needed)
      </text>
      <Box x={20} y={50} t="Lab engine" s="Lab data: 4 services, faults, load" cls="hl" />
      <Box x={200} y={50} t="Detector" s="z-score, moving avg, rules" />
      <Box x={380} y={50} t="Correlator" s="groups alerts, root candidate" />
      <Box x={560} y={50} t="Analyzer" s="rule-based diagnosis" />
      <Box x={560} y={140} t="Planner" s="next allowed action" />
      <Box x={380} y={140} t="Safeguards" s="allowlist, approval, limits" cls="hl" />
      <Box x={200} y={140} t="Executor" s="acts on the Lab engine" />
      <Box x={20} y={140} t="Verifier" s="waits, then checks health" />
      <path d="M170 73H198" />
      <path d="M350 73H378" />
      <path d="M530 73H558" />
      <path d="M635 98V138" />
      <path d="M558 163H532" />
      <path d="M378 163H352" />
      <path d="M200 163H172" />
      <path d="M95 138V98" />
      <path d="M275 140V120H95V98" opacity="0" />
      <Box x={20} y={262} t="Run history" s="localStorage, JSON export" w={170} />
      <Box x={240} y={262} t="Charts and figures" s="Recharts, pre-rendered Matplotlib" w={190} />
      <Box x={480} y={262} t="AI proxy (optional)" s="holds the key, validates, rate limits" w={250} cls="ai" />
      <path d="M95 232V260" opacity="0" />
      <path d="M605 232V260" strokeDasharray="5 4" />
    </svg>
  )
}

export function DocsPage() {
  useEffect(() => {
    document.title = 'How it works · Sentinel Lab'
  }, [])
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>How Sentinel Lab works</h1>
          <p>What runs in your browser, which parts are copies of the real Sentinel, what the AI does and does not do, and where this model is weaker than the real thing.</p>
        </div>
        <Link className="btn primary" to="/playground">
          Open the Playground
        </Link>
      </div>
      <div className="doc-layout">
        <nav className="doc-toc" aria-label="On this page">
          {[
            ['idea', 'The idea'],
            ['provenance', 'Data provenance'],
            ['architecture', 'Architecture'],
            ['pipeline', 'Detect, diagnose, act, verify'],
            ['safeguards', 'Safeguards'],
            ['faults', 'Fault library'],
            ['ai', 'The AI parts'],
            ['limits', 'Honest limitations'],
            ['links', 'Links'],
          ].map(([id, label]) => (
            <a key={id} href={`#/docs?s=${id}`} onClick={(e) => (e.preventDefault(), document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }))}>
              {label}
            </a>
          ))}
        </nav>
        <article className="prose">
          <h2 id="idea" style={{ marginTop: 0 }}>
            The idea
          </h2>
          <p>
            Project Sentinel is an autonomous operations agent. It watches a set of services, notices when something goes wrong, works out the cause, takes a small set of safe actions to fix it, and then checks that the fix worked. When it cannot fix the problem, it stops and hands it to a person.
          </p>
          <p>
            The Lab lets anyone see that loop without a server. The services (<code>gateway</code>, <code>orders-api</code>, <code>postgres</code>, <code>redis</code>) are modelled as <Term id="simulated">Lab data (generated in your browser)</Term> with the same <Term id="dependency-graph">dependency graph</Term> as the real demo: the gateway needs orders-api, which needs postgres and redis. A failure in postgres therefore raises errors in orders-api and slows the gateway, just like in the real stack.
          </p>

          <h2 id="provenance">Data provenance</h2>
          <p>What is real and what is generated, so nothing is mistaken for something it is not.</p>
          <div className="table-wrap">
            <table className="data" data-testid="provenance-table">
              <thead>
                <tr>
                  <th>Data</th>
                  <th>Where it comes from</th>
                  <th>Real?</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Live server data</th>
                  <td style={{ whiteSpace: 'normal' }}>
                    The{' '}
                    <a href={DASHBOARD_URL} target="_blank" rel="noreferrer">
                      live dashboard
                    </a>{' '}
                    and the recovery proof in the repository. Real Docker containers (gateway, orders-api, postgres, redis) of a real containerised demo application on a server, with real stats and logs, real faults injected into them and measured recovery times. The Lab never shows this data.
                  </td>
                  <td>Real</td>
                </tr>
                <tr>
                  <th scope="row">Browser playground data</th>
                  <td style={{ whiteSpace: 'normal' }}>
                    Everything you see in this Lab, including the one-click row, your own problems and History. It is generated in your browser by the Lab engine, a model of the same four services. No server is contacted for it and no real container is touched.
                  </td>
                  <td>Not real: generated in your browser</td>
                </tr>
                <tr>
                  <th scope="row">Synthetic evaluation data</th>
                  <td style={{ whiteSpace: 'normal' }}>
                    The 96% versus 59% AI-versus-rules result. The incidents are synthetic scenarios written by the authors. The model calls that scored them were real.
                  </td>
                  <td>Synthetic scenarios</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="small muted">
            The <Link to="/figures">figures</Link> keep their own label one by one: real measurements, simulated (Lab engine) or mixed. That label is what keeps each chart honest.
          </p>

          <h2 id="architecture">Architecture</h2>          <Architecture />
          <p className="small muted">
            Everything in the top box is plain TypeScript in <code>lab/src/engine/</code>, tested with Vitest. The only network call is the optional AI proxy.
          </p>

          <h2 id="pipeline">Detect, diagnose, act, verify</h2>
          <ol>
            <li>
              <strong>Detect.</strong> The <Term id="detector">detector</Term> reads one reading per service and metric per second. It flags a reading that is very unusual compared with its own history (<Term id="z-score">z-score</Term>, three in a row), a sudden jump away from the <Term id="ewma">moving average</Term>, or a hard rule (errors above 5%, a container that is not running). It needs 30 readings of history first, and an alert clears after 5 normal readings.
            </li>
            <li>
              <strong>Correlate.</strong> The <Term id="correlator">correlator</Term> groups alerts of related services into one incident, scores its <Term id="severity">severity</Term> (0.5 x how far numbers moved + 0.3 x how many services + 0.2 x how critical they are) and names the deepest alerting service as the root candidate.
            </li>
            <li>
              <strong>Diagnose.</strong> The <Term id="analyzer">rule-based analyzer</Term> asks, in order: was there a release just before the errors? Is a database failing while the app reports errors? Is a container not running? Is CPU or memory saturated? Is it only slow?
            </li>
            <li>
              <strong>Act.</strong> The <Term id="planner">planner</Term> picks the gentlest action for the diagnosis and escalates in a fixed order if it does not work (for example restart, then scale). Every action goes through the safeguards.
            </li>
            <li>
              <strong>Verify.</strong> After a <Term id="stabilization">stabilization wait</Term> of 30 Lab seconds, the <Term id="verifier">verifier</Term> requires a passing health check and every alert of the incident to be cleared or back in range. After 3 failed attempts, or when no untried action is left, Sentinel <Term id="escalation">escalates</Term>.
            </li>
          </ol>

          <h2 id="safeguards">Safeguards</h2>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Safeguard</th>
                  <th>What it does</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">
                    <Term id="managed">Managed check</Term>
                  </th>
                  <td style={{ whiteSpace: 'normal' }}>Only services labelled sentinel.managed=true can be touched. Anything else is refused.</td>
                </tr>
                <tr>
                  <th scope="row">
                    <Term id="allowlist">Allowlist</Term>
                  </th>
                  <td style={{ whiteSpace: 'normal' }}>Only restart, scale, rollback and isolate exist. Nothing else can run, whoever asks.</td>
                </tr>
                <tr>
                  <th scope="row">
                    <Term id="approval">Approval</Term>
                  </th>
                  <td style={{ whiteSpace: 'normal' }}>Rollback and isolate wait for a yes. The card shows the <Term id="blast-radius">blast radius</Term>. No answer within 10 Lab minutes counts as a no.</td>
                </tr>
                <tr>
                  <th scope="row">
                    <Term id="rate-limit">Rate limit</Term>
                  </th>
                  <td style={{ whiteSpace: 'normal' }}>At most 5 actions in 5 minutes.</td>
                </tr>
                <tr>
                  <th scope="row">
                    <Term id="cool-down">Cool-down</Term>
                  </th>
                  <td style={{ whiteSpace: 'normal' }}>60 seconds before acting on the same service again.</td>
                </tr>
                <tr>
                  <th scope="row">
                    <Term id="dry-run">Dry-run</Term>
                  </th>
                  <td style={{ whiteSpace: 'normal' }}>Records the plan and changes nothing.</td>
                </tr>
              </tbody>
            </table>
          </div>

          <h2 id="faults">Fault library</h2>
          <p>The first six faults exist in the real demo. The last four are the "novel" ones from the evaluation. Each has an onset, a ramp (sudden or gradual) and log lines.</p>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Fault</th>
                  <th>What happens</th>
                  <th>Fixed by</th>
                  <th>In the real demo</th>
                </tr>
              </thead>
              <tbody>
                {FAULT_TYPES.map((t) => {
                  const d = FAULT_LIBRARY[t]
                  return (
                    <tr key={t}>
                      <th scope="row">{d.label}</th>
                      <td style={{ whiteSpace: 'normal', minWidth: 240 }}>{d.summary}</td>
                      <td style={{ whiteSpace: 'normal', minWidth: 130 }}>{Object.entries(d.remedies).map(([a, r]) => `${a}${r === 'mitigates' ? ' (softens)' : ''}`).join(', ')}</td>
                      <td>{d.mirrorsReal ? 'yes' : 'no, Lab only'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <p className="small muted">"Corrupted data volume" is the eleventh scenario. Nothing allowed fixes it, so Sentinel tries what it may and then escalates. That is the intended result.</p>

          <h2 id="ai">The AI parts</h2>
          <ul>
            <li>
              <strong>Create your own problem.</strong> Your description goes to a small proxy server. It asks an AI to write a scenario, checks the answer and sends it back. The Lab then checks it again: unknown services, faults or actions are rejected, numbers are clamped, markup and secrets are stripped. A scenario is only ever data for the Lab engine; nothing from the AI is executed.
            </li>
            <li>
              <strong>Ask AI to diagnose.</strong> The Lab sends a few metric snapshots and log lines (never the rules' own verdict). The AI answers with a root cause, a confidence, evidence ids (<code>s3</code> is a snapshot, <code>l1</code> a log line, click one to see it on the chart) and why it rejected other actions. You can execute its suggestion, and it still passes every safeguard.
            </li>
            <li>
              <strong>No key in the page.</strong> The proxy holds the key and the model choice. The page contains neither. The proxy rate limits each visitor, caps spending per day and redacts secrets.
            </li>
            <li>
              <strong>
                <Term id="ai-offline">Offline mode</Term>.
              </strong>{' '}
              If the proxy cannot be reached, is rate limited or sends something invalid, you see an "Offline mode" badge. A built-in keyword author writes the scenario and the rule-based analyzer explains the incident. Everything else keeps working.
            </li>
          </ul>

          <h2 id="limits">Honest limitations</h2>
          <ul>
            <li>
              <strong>It is a model.</strong> The numbers are generated, not measured. Real services are messier. Do not read Lab results as a benchmark of the real system.
            </li>
            <li>
              <strong>The rules look better here than in the real evaluation.</strong> The scenarios are the ones the rules were written for, and the Lab adds extra rules for disk, connection pool and cache. In the real held-out evaluation (synthetic incidents, 10 per family, 90 runs) the rules found the right root cause in 59% of runs and the AI in 96%. Those small samples carry wide uncertainty, and the authors wrote both the data and the prompt. See <a href={`${REPO_URL}/blob/main/docs/evaluation-report.md`} target="_blank" rel="noreferrer">the evaluation report</a>.
            </li>
            <li>
              <strong>Lab refinements to the ported logic.</strong> Request rate also needs a 20% swing to count; CPU and memory count as saturated when far above their own baseline; the deepest slow service wins a latency diagnosis; demand drops are never blamed as a root candidate; alerts within 15 seconds of an incident joining it even without a graph link.
            </li>
            <li>
              <strong>"Recovered" means verified, not proven.</strong> Sentinel checks health and metrics. The Lab also knows the truth, and the result card says when a service was only contained (cut off) and the fault is still there.
            </li>
            <li>
              <strong>AI answers can be wrong.</strong> They are checked for shape and safety, not for truth. The rule-based verdict is always shown next to them.
            </li>
            <li>
              <strong>Storage.</strong> History lives in this browser only (up to 25 runs). Clearing site data deletes it. Export first if you care.
            </li>
            <li>
              <strong>Time.</strong> At 1x, two Lab seconds pass per real second. 16x is 32.
            </li>
          </ul>

          <h2 id="links">Links</h2>
          <ul>
            <li>
              <a href={REPO_URL} target="_blank" rel="noreferrer">
                Source on GitHub <ExternalLink size={12} aria-hidden />
              </a>
            </li>
            <li>
              <a href={DASHBOARD_URL} target="_blank" rel="noreferrer">
                The live Sentinel dashboard <ExternalLink size={12} aria-hidden />
              </a>{' '}
              (the real system; the server may be asleep)
            </li>
            <li>
              <Link to="/figures">Matplotlib figures</Link> and <Link to="/history">your run history</Link>
            </li>
          </ul>
        </article>
      </div>
    </div>
  )
}
