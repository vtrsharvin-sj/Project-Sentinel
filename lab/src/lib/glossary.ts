/** One plain-English sentence for every term the Lab uses. Shown by <Term id="..."> tooltips. */
export interface GlossaryEntry {
  term: string
  definition: string
}

export const GLOSSARY = {
  'root-cause': { term: 'Root cause', definition: 'The thing that actually started the problem. Other services may look broken only because they depend on it.' },
  mttd: { term: 'Time to detect', definition: 'How many seconds passed between the fault starting and Sentinel noticing it.' },
  ttr: { term: 'Time to recover', definition: 'How many seconds passed between the fault starting and Sentinel confirming that everything works again.' },
  downtime: { term: 'Downtime', definition: 'Seconds in which users of the gateway saw errors or very slow answers.' },
  'z-score': { term: 'Z-score', definition: 'How unusual a reading is compared with its own history. Above about 3 means "very unusual".' },
  ewma: { term: 'Moving average', definition: 'A running average that follows recent values. A sudden jump away from it is a warning sign.' },
  detector: { term: 'Detector', definition: 'The part of Sentinel that watches the numbers and raises an alert when they look wrong.' },
  correlator: { term: 'Correlator', definition: 'Groups alerts that belong together and uses the dependency map to find which service started it.' },
  analyzer: { term: 'Rule-based analyzer', definition: 'A fixed set of checks (was there a release? is a database down?) that names the likely cause.' },
  planner: { term: 'Planner', definition: 'Chooses the next allowed action for the diagnosed cause, trying gentler actions first.' },
  verifier: { term: 'Verifier', definition: 'After an action, waits a little and checks that the service is healthy and the alerts went away.' },
  severity: { term: 'Severity', definition: 'A score from 0 to 100 for how bad an incident is: how far numbers moved, how many services, how important they are.' },
  'dependency-graph': { term: 'Dependency graph', definition: 'The map of who needs whom: the gateway needs orders-api, which needs postgres and redis.' },
  restart: { term: 'Restart', definition: 'Stop and start a service again. Clears temporary problems, but not a bug in the code.' },
  scale: { term: 'Scale', definition: 'Run more copies of a service so each copy gets less load.' },
  rollback: { term: 'Rollback', definition: 'Go back to the previous working version after a bad release. Needs approval.' },
  isolate: { term: 'Isolate', definition: 'Cut a misbehaving service off from the others so the problem cannot spread. Needs approval.' },
  approval: { term: 'Approval', definition: 'A human says yes before a risky action runs. Sentinel never rolls back or isolates on its own.' },
  'blast-radius': { term: 'Blast radius', definition: 'Which other services, and how many seconds of service, an action could affect.' },
  'dry-run': { term: 'Dry-run', definition: 'Practice mode. Sentinel writes down what it would do but changes nothing.' },
  'cool-down': { term: 'Cool-down', definition: 'Sentinel waits 60 seconds before acting on the same service again, so it cannot thrash it.' },
  'rate-limit': { term: 'Rate limit', definition: 'At most 5 actions in 5 minutes, so a bug in the detection cannot cause a storm of changes.' },
  allowlist: { term: 'Allowlist', definition: 'The short list of actions Sentinel may take: restart, scale, rollback, isolate. Anything else is refused.' },
  managed: { term: 'Managed service', definition: 'Only services labelled sentinel.managed=true may be changed. Everything else is off limits.' },
  stabilization: { term: 'Stabilization wait', definition: 'A pause after an action so the numbers can settle before Sentinel checks whether it worked.' },
  escalation: { term: 'Escalation', definition: 'Sentinel stops and hands the problem to a person because its safe actions did not work.' },
  seed: { term: 'Seed', definition: 'A number that fixes the random noise. The same seed always gives exactly the same run.' },
  p95: { term: 'p95 latency', definition: 'The time within which 95 out of 100 requests finish. It shows what slow requests feel like.' },
  heatmap: { term: 'Anomaly heat map', definition: 'Each cell shows how far one metric of one service is from its normal value. Darker means further.' },
  simulated: { term: 'Lab data', definition: 'Lab data is generated in your browser by the Lab engine, a model of the four demo services. It is not measured from a real server, and no real servers are touched.' },
  'ai-offline': { term: 'Offline mode', definition: 'The AI service is not reachable, so the built-in keyword author and rule-based analyzer are used instead.' },
} as const satisfies Record<string, GlossaryEntry>

export type GlossaryId = keyof typeof GLOSSARY
