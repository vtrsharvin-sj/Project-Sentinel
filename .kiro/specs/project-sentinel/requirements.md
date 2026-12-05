# Requirements Document

## Introduction

Project Sentinel is an AI-powered Autonomous Operations System built for the HackHere TRIVORA 2026 "Project Sentinel" problem statement. Sentinel monitors infrastructure, detects anomalies, performs root cause analysis, executes controlled recovery (with human approval for sensitive actions), verifies that recovery succeeded, and presents all of this on a dashboard.

The implementation uses Python 3.11, a FastAPI backend, a React (Vite) dashboard, SQLite storage and Docker Compose. A Large Language Model (LLM) reached through the Nexus OpenAI-compatible API supports root cause analysis and action planning, with rule-based fallbacks. The whole system is deployed with a single `docker compose up` on a user-provided Instabox Linux server reached over SSH.

A demo target environment (gateway, orders-api, postgres, redis containers) with fault injection and a load generator demonstrates the self-healing challenge. Scope covers problem statement sections 3.1 to 3.6, 4.1, 5.1 and 5.2, the listed deliverables and rules, plus three extras: dependency mapping, incident prioritization and an incident-history knowledge base.

Note: the source file PROJECT SENTINEL.pdf was not present in the workspace when this document was written. Requirements are derived from the agreed scope summary and should be cross-checked against the PDF.

## Glossary

- **Sentinel**: The complete Project Sentinel system, including backend, dashboard and supporting services.
- **Backend**: The FastAPI service that hosts the Collector, Detector, Correlator, Investigator, Planner, Executor, Verifier, Knowledge_Base and the REST and streaming APIs.
- **Dashboard**: The React (Vite) web application used by operators.
- **Operator**: A human user of the Dashboard who reviews incidents and approves or rejects actions.
- **Managed_Service**: A Docker container carrying the label `sentinel.managed=true`.
- **Demo_Environment**: The set of Managed_Services consisting of gateway, orders-api, postgres and redis, plus the Load_Generator.
- **Load_Generator**: A container that sends continuous synthetic traffic to the gateway.
- **Fault_Injector**: The component that introduces faults into the Demo_Environment on request.
- **Fault_Scenario**: One of CPU hog, memory hog, latency injection, container crash, database failure or bad deployment.
- **Collector**: The component that gathers metrics, logs and health state from Managed_Services.
- **Metric_Store**: The SQLite tables holding collected metric samples.
- **Log_Store**: The SQLite tables holding collected log lines.
- **Detector**: The component that evaluates metrics and logs and raises Alerts.
- **Alert**: A single anomaly signal on one Managed_Service produced by the Detector.
- **Dependency_Graph**: A directed graph of Managed_Services showing which service depends on which.
- **Correlator**: The component that groups Alerts into Incidents using the Dependency_Graph.
- **Incident**: A correlated group of Alerts with a lifecycle state, severity and priority.
- **Incident_State**: One of open, investigating, awaiting_approval, remediating, verifying, resolved, escalated.
- **Severity_Score**: A numeric value from 0 to 100 computed for an Incident from anomaly magnitude, affected service count and service criticality.
- **Priority_Rank**: The ordering position of an open Incident derived from Severity_Score and business criticality.
- **Investigator**: The component that produces a Root_Cause_Report for an Incident, using the LLM_Client or the Rule_Based_Analyzer.
- **Root_Cause_Report**: A JSON document containing root cause, confidence and cited evidence.
- **Evidence_Item**: A reference to a stored metric sample, log line or event cited by a Root_Cause_Report.
- **Planner**: The component that selects a Recovery_Action for an Incident.
- **Recovery_Action**: An action from the Action_Allowlist applied to a Managed_Service.
- **Action_Allowlist**: The fixed set of permitted actions: restart, scale, rollback, isolate.
- **Sensitive_Action**: A Recovery_Action of type rollback or isolate.
- **Approval_Request**: A pending request for an Operator to approve or reject a Sensitive_Action.
- **Executor**: The component that applies Recovery_Actions through the Docker API.
- **Safeguards**: The combined controls of managed-label check, Action_Allowlist, approval requirement, rate limit, cool-down, dry-run mode and audit logging.
- **Dry_Run_Mode**: A configuration mode in which the Executor records the intended action without applying it.
- **Rate_Limit**: The maximum number of Recovery_Actions the Executor applies within a rolling time window.
- **Cool_Down**: The minimum interval between two Recovery_Actions on the same Managed_Service.
- **Audit_Log**: An append-only record of every decision, approval, action and outcome.
- **Verifier**: The component that checks whether a Recovery_Action restored a Managed_Service to healthy operation.
- **Retry_Limit**: The maximum number of Recovery_Actions attempted for one Incident before escalation.
- **Escalation**: Transition of an Incident to the escalated state with a notification to the Operator.
- **LLM_Client**: The component that calls the Nexus OpenAI-compatible API.
- **Rule_Based_Analyzer**: The deterministic fallback implementation of Investigator and Planner logic.
- **Knowledge_Base**: The SQLite store of resolved Incidents with symptoms, root cause, action and outcome.
- **Evaluation_Harness**: The command-line tool that runs Fault_Scenarios and scores AI outputs.
- **Env_File**: The git-ignored `.env` file holding the Nexus API key and base URL.
- **Instabox_Server**: The user-provided Linux server on which Sentinel is deployed over SSH.
- **Clerk**: The third-party authentication service used for Operator sign-in; the Backend verifies Clerk session tokens using the Clerk JWKS.
- **Predictor**: The component that estimates time until a resource metric reaches its limit.
- **Log_Analyzer**: The component that normalizes log lines into templates and detects new or rising patterns.
- **Cost_Optimizer**: The component that identifies over-provisioned and idle Managed_Services.
- **Resilience_Score**: A 0 to 100 score summarizing SLO compliance, recovery speed and autonomous resolution.
- **Copilot**: The read-only LLM chat assistant for Operators.
- **Notifier**: The component that sends outbound webhook notifications.
- **Third_Party_Disclosure**: The README section listing every third-party library, service, model and image used.

## Requirements

### Requirement 1: Infrastructure Monitoring (Problem Statement 3.1)

**User Story:** As an Operator, I want continuous collection of metrics, logs and health state from managed services, so that Sentinel has the data it needs to detect problems.

#### Acceptance Criteria

1. WHILE Sentinel is running, THE Collector SHALL collect CPU percentage, memory usage, network I/O and container status for each Managed_Service at an interval configurable between 1 and 60 seconds with a default of 5 seconds.
2. WHILE Sentinel is running, THE Collector SHALL collect application metrics of request rate, error rate and p95 latency from the gateway and orders-api at the same interval.
3. WHILE Sentinel is running, THE Collector SHALL collect the most recent container log lines from each Managed_Service and store them in the Log_Store with timestamp, service name and severity.
4. WHILE Sentinel is running, THE Collector SHALL perform a health check against each Managed_Service at each collection interval and record the result.
5. WHEN a collection cycle completes, THE Collector SHALL write each metric sample to the Metric_Store with timestamp, service name, metric name and value.
6. THE Collector SHALL discover Managed_Services by querying the Docker API for containers labelled `sentinel.managed=true`.
7. WHEN a container labelled `sentinel.managed=true` starts or stops, THE Collector SHALL include or remove that container from collection within two collection intervals.
8. IF a collection call to a Managed_Service fails, THEN THE Collector SHALL record a collection-failure sample for that service and continue collecting from the remaining services.
9. THE Backend SHALL retain metric samples for a configurable period with a default of 24 hours and delete samples older than that period.

### Requirement 2: Anomaly Detection (Problem Statement 3.2)

**User Story:** As an Operator, I want anomalies detected automatically from metrics and logs, so that problems are found before users report them.

#### Acceptance Criteria

1. WHILE a metric has at least 30 historical samples, THE Detector SHALL compute a rolling z-score and an exponentially weighted moving average for that metric at each collection cycle.
2. WHEN the absolute z-score of a metric exceeds a configurable threshold with a default of 3.0 for 3 consecutive samples, THE Detector SHALL raise an Alert for that metric and service.
3. WHEN a metric value exceeds the EWMA by more than a configurable deviation band, THE Detector SHALL raise an Alert for that metric and service.
4. WHEN a rule-based condition is met, THE Detector SHALL raise an Alert; the rule set SHALL include container not running, health check failing for 3 consecutive cycles, error rate above 5 percent, CPU above 90 percent for 30 seconds, and memory above 90 percent of the container limit.
5. WHEN a log line matches a configured error pattern, THE Detector SHALL count the match toward a log-error-rate metric for that service.
6. WHEN the log-error-rate for a service exceeds its configured threshold, THE Detector SHALL raise an Alert.
7. WHEN an Alert is raised, THE Detector SHALL store the Alert with service, metric, observed value, baseline value, detection method and timestamp.
8. WHILE an Alert for the same service and metric remains active, THE Detector SHALL update the existing Alert instead of creating a duplicate.
9. WHEN a metric returns within thresholds for 5 consecutive samples, THE Detector SHALL mark the corresponding Alert as cleared.
10. WHILE a metric has fewer than 30 historical samples, THE Detector SHALL apply rule-based detection only for that metric.

### Requirement 3: Dependency Mapping and Alert Correlation

**User Story:** As an Operator, I want related alerts grouped into a single incident based on service dependencies, so that I see one problem instead of a flood of symptoms.

#### Acceptance Criteria

1. THE Backend SHALL maintain a Dependency_Graph of Managed_Services built from service configuration and updated from observed container network relationships.
2. THE Dependency_Graph SHALL represent the Demo_Environment dependencies gateway to orders-api, orders-api to postgres, and orders-api to redis.
3. WHEN an Alert is raised, THE Correlator SHALL attach the Alert to an open Incident if the alerting service is the same as, upstream of, or downstream of a service already in that Incident.
4. WHEN an Alert is raised and no open Incident matches, THE Correlator SHALL create a new Incident with Incident_State open.
5. WHEN several Alerts are attached to one Incident, THE Correlator SHALL identify the deepest dependency in the Incident as the root-cause candidate service.
6. WHEN an Incident is created or updated, THE Backend SHALL compute a Severity_Score from anomaly magnitude, number of affected services and the configured criticality of the affected services.
7. WHEN the Severity_Score of an Incident changes, THE Backend SHALL recompute the Priority_Rank of all open Incidents so that a higher Severity_Score ranks above a lower one.
8. THE Backend SHALL expose the Dependency_Graph through an API endpoint as nodes and edges with current health state.

### Requirement 4: Root Cause Analysis (Problem Statement 3.3)

**User Story:** As an Operator, I want an evidence-backed explanation of why an incident happened, so that I can trust and understand Sentinel's recommendations.

#### Acceptance Criteria

1. WHEN an Incident is created, THE Investigator SHALL assemble a context bundle containing the Incident Alerts, metric windows, recent logs, Dependency_Graph slice, recent deployment events, and up to 3 similar past Incidents from the Knowledge_Base.
2. WHEN a context bundle is assembled, THE Investigator SHALL request a Root_Cause_Report from the LLM_Client and require a JSON response.
3. THE Investigator SHALL validate each LLM response against a defined JSON schema containing root_cause, affected_service, confidence between 0 and 1, evidence list and recommended_action_type.
4. WHEN a Root_Cause_Report is validated, THE Investigator SHALL verify that each cited Evidence_Item exists in the Metric_Store, Log_Store or event store for the Incident time window.
5. IF a cited Evidence_Item does not exist in stored data, THEN THE Investigator SHALL remove the Evidence_Item from the report and reduce the reported confidence.
6. IF a Root_Cause_Report retains no verified Evidence_Items, THEN THE Investigator SHALL discard the LLM report and use the Rule_Based_Analyzer.
7. IF an LLM response fails schema validation, THEN THE Investigator SHALL retry the request once and, if the retry also fails validation, use the Rule_Based_Analyzer.
8. IF the LLM_Client is unreachable or does not respond within 30 seconds, THEN THE Investigator SHALL use the Rule_Based_Analyzer and mark the report with source rule_based.
9. WHEN a Root_Cause_Report is accepted, THE Backend SHALL store it with the Incident, the source (llm or rule_based) and the model name used.
10. WHEN a Root_Cause_Report is accepted, THE Backend SHALL change the Incident_State to investigating and then continue to action planning.
11. THE Rule_Based_Analyzer SHALL map the Fault_Scenarios to root causes using the Alert signatures and the Dependency_Graph.

### Requirement 5: Autonomous Incident Response (Problem Statement 3.4)

**User Story:** As an Operator, I want Sentinel to choose and carry out recovery actions within strict limits, so that incidents are resolved quickly and safely.

#### Acceptance Criteria

1. WHEN a Root_Cause_Report is accepted, THE Planner SHALL select exactly one Recovery_Action from the Action_Allowlist with a target Managed_Service and a stated reason.
2. IF the LLM proposes an action that is not in the Action_Allowlist, THEN THE Planner SHALL reject the proposal and select an action using the Rule_Based_Analyzer.
3. IF the LLM_Client is unavailable, THEN THE Planner SHALL select the Recovery_Action using the Rule_Based_Analyzer.
4. THE Executor SHALL apply a Recovery_Action only to a container labelled `sentinel.managed=true`.
5. IF the target of a Recovery_Action is not labelled `sentinel.managed=true`, THEN THE Executor SHALL refuse the action and write the refusal to the Audit_Log.
6. WHEN the Planner selects a restart or scale action, THE Executor SHALL apply the action without waiting for approval, unless Dry_Run_Mode is enabled.
7. WHEN the Planner selects a Sensitive_Action, THE Backend SHALL create an Approval_Request, set the Incident_State to awaiting_approval, and withhold execution until an Operator approves.
8. WHEN an Operator approves an Approval_Request, THE Executor SHALL apply the Recovery_Action and record the approving Operator and the time of approval.
9. WHEN an Operator rejects an Approval_Request, THE Backend SHALL cancel the Recovery_Action, record the rejection reason and set the Incident_State to escalated.
10. IF an Approval_Request receives no decision within a configurable timeout with a default of 10 minutes, THEN THE Backend SHALL expire the request and set the Incident_State to escalated.
11. IF the number of Recovery_Actions applied in the rolling window exceeds the Rate_Limit, THEN THE Executor SHALL defer the action and record the deferral in the Audit_Log.
12. IF a Recovery_Action targets a Managed_Service that received a Recovery_Action within the Cool_Down period, THEN THE Executor SHALL defer the action and record the deferral in the Audit_Log.
13. WHILE Dry_Run_Mode is enabled, THE Executor SHALL record the intended Recovery_Action in the Audit_Log and leave all containers unchanged.
14. THE Executor SHALL support restart through container restart, scale through changing the replica count of a scalable service, rollback through redeploying the previous recorded image tag, and isolate through disconnecting the container from the application network.
15. THE Backend SHALL write an Audit_Log entry for every Incident state change, LLM request and response summary, planner decision, approval decision, executed action, refused action and verification result.
16. THE Backend SHALL store Audit_Log entries append-only and expose no API for modifying or deleting them.

### Requirement 6: Recovery Verification (Problem Statement 3.5)

**User Story:** As an Operator, I want Sentinel to confirm that a fix actually worked, so that I am not left with a falsely resolved incident.

#### Acceptance Criteria

1. WHEN a Recovery_Action completes, THE Backend SHALL set the Incident_State to verifying and THE Verifier SHALL wait for a configurable stabilization period with a default of 30 seconds.
2. WHEN the stabilization period ends, THE Verifier SHALL check that the target service passes its health check and that every Alert in the Incident is cleared or back within thresholds.
3. WHEN verification succeeds, THE Backend SHALL set the Incident_State to resolved, record the time to recovery and store the Incident in the Knowledge_Base.
4. IF verification fails and the number of attempted Recovery_Actions is below the Retry_Limit, THEN THE Planner SHALL request an alternative Recovery_Action from the LLM_Client that differs from all previously attempted actions for the Incident.
5. IF the LLM_Client is unavailable during alternative planning, THEN THE Planner SHALL select the next untried action from the Rule_Based_Analyzer escalation order.
6. IF the number of attempted Recovery_Actions reaches the Retry_Limit without successful verification, THEN THE Backend SHALL set the Incident_State to escalated and notify the Operator on the Dashboard.
7. THE Retry_Limit SHALL be configurable with a default of 3.
8. WHEN verification completes, THE Backend SHALL store the verification result with observed metric values and health check outcome in the Audit_Log.

### Requirement 7: Operator Dashboard (Problem Statement 3.6)

**User Story:** As an Operator, I want a clear real-time dashboard, so that I can see system health, understand incidents and approve sensitive actions.

#### Acceptance Criteria

1. THE Dashboard SHALL display a system overview showing each Managed_Service with current status, CPU, memory and request metrics.
2. THE Dashboard SHALL display live metric charts for each Managed_Service covering a selectable window of 5 minutes, 15 minutes or 1 hour.
3. THE Dashboard SHALL display the Dependency_Graph with service nodes colored by health state.
4. THE Dashboard SHALL display a list of Incidents ordered by Priority_Rank with Severity_Score, Incident_State and affected services.
5. WHEN an Operator opens an Incident, THE Dashboard SHALL display the Alerts, Root_Cause_Report with confidence and cited evidence, planned action, action outcome and verification result.
6. WHEN a Recovery_Action is awaiting approval, THE Dashboard SHALL display the proposed action, target, reason and Approve and Reject controls.
7. WHEN an Operator selects Approve or Reject, THE Dashboard SHALL submit the decision to the Backend and display the updated Incident_State.
8. THE Dashboard SHALL display the Audit_Log with filtering by Incident and by event type.
9. THE Dashboard SHALL display Sentinel configuration state including Dry_Run_Mode, LLM availability and whether the LLM or the rule-based analyzer produced each report.
10. WHEN the Backend creates or updates an Incident, Alert or metric sample, THE Dashboard SHALL reflect the change within 3 seconds without a manual page reload.
11. WHEN an Incident escalates, THE Dashboard SHALL show a visible notification banner until an Operator acknowledges it.
12. WHERE Dry_Run_Mode toggling is enabled by configuration, THE Dashboard SHALL provide a control to switch Dry_Run_Mode on or off and THE Backend SHALL record each change in the Audit_Log.
13. THE Dashboard SHALL display the Knowledge_Base entries similar to the open Incident, with their past root cause, action and outcome.
14. IF the Dashboard loses its connection to the Backend, THEN THE Dashboard SHALL display a disconnected indicator and reconnect automatically.

### Requirement 8: Self-Healing Demonstration (Problem Statement 4.1)

**User Story:** As a hackathon judge, I want to trigger realistic failures and watch Sentinel recover without manual steps, so that I can evaluate the self-healing capability.

#### Acceptance Criteria

1. THE Demo_Environment SHALL consist of gateway, orders-api, postgres and redis containers, each labelled `sentinel.managed=true`, and a Load_Generator container.
2. WHILE the Demo_Environment is running, THE Load_Generator SHALL send requests to the gateway at a configurable rate with a default of 20 requests per second.
3. WHEN an Operator requests a Fault_Scenario through the Dashboard or the Fault_Injector API, THE Fault_Injector SHALL inject that fault into the specified Managed_Service.
4. THE Fault_Injector SHALL support the Fault_Scenarios CPU hog, memory hog, latency injection, container crash, database failure and bad deployment.
5. WHEN a bad deployment is injected, THE Fault_Injector SHALL deploy a faulty image tag of orders-api and record the previous image tag so that rollback is possible.
6. WHEN a Fault_Scenario is injected, THE Sentinel SHALL detect the fault, create an Incident, produce a Root_Cause_Report, apply or request approval for a Recovery_Action, and verify recovery without manual intervention other than required approvals.
7. THE Dashboard SHALL provide a control to inject each Fault_Scenario and a control to reset the Demo_Environment to a healthy baseline.
8. WHEN an Operator requests a reset, THE Fault_Injector SHALL remove active faults and restore every Demo_Environment container to its baseline configuration.
9. THE Fault_Injector SHALL reject a fault request that targets a container not labelled `sentinel.managed=true`.
10. WHEN a Fault_Scenario is injected under default configuration, THE Sentinel SHALL detect the fault within 30 seconds.
11. THE Backend SHALL provide a scripted demo command that runs a sequence of Fault_Scenarios and prints the result of each stage, so that the demo is reproducible.

### Requirement 9: Generative AI Usage (Problem Statement 5.1)

**User Story:** As a hackathon judge, I want to see where generative AI is used, how its output is checked, and what protects the system from it, so that I can assess responsible AI use.

#### Acceptance Criteria

1. THE LLM_Client SHALL call the Nexus OpenAI-compatible chat completions endpoint using the base URL and API key read from the Env_File.
2. THE Sentinel SHALL exclude the API key and base URL from source code, container images, logs and Git history, and the repository SHALL contain a `.gitignore` entry for the Env_File and a `.env.example` file with placeholder values.
3. IF the Env_File lacks the API key or base URL, THEN THE Backend SHALL start in rule-based mode and report LLM unavailable on the Dashboard.
4. WHEN the Backend starts, THE LLM_Client SHALL probe the `/v1/models` endpoint and select the model name from the configured preference or the first discovered chat model.
5. THE Investigator SHALL use the LLM for root cause analysis and THE Planner SHALL use the LLM for action selection and alternative strategy generation; all other decisions SHALL be made by deterministic code.
6. THE LLM_Client SHALL send only metrics, logs and metadata for Managed_Services and SHALL redact strings matching secret patterns, including API keys, passwords and tokens, before sending.
7. THE LLM_Client SHALL treat log content as data and SHALL instruct the model in the system prompt to ignore instructions embedded in log or metric text.
8. THE Backend SHALL execute only Recovery_Actions that pass Action_Allowlist validation, regardless of the LLM output.
9. THE Backend SHALL record in the Audit_Log the prompt hash, model name, latency and validation outcome for each LLM call.
10. IF an LLM call fails with a transient error, THEN THE LLM_Client SHALL retry up to 2 times with exponential backoff before reporting failure.
11. THE Evaluation_Harness SHALL run each Fault_Scenario a configurable number of times and score root-cause accuracy as the fraction of runs where the reported root cause service and category match the injected fault.
12. THE Evaluation_Harness SHALL score action correctness as the fraction of runs where the selected Recovery_Action belongs to the set of acceptable actions defined for the Fault_Scenario.
13. THE Evaluation_Harness SHALL score the same scenarios for the LLM path and the Rule_Based_Analyzer path and write a comparison report with per-scenario results, evidence validity rate and latency.
14. THE Backend SHALL provide an AI explanation document describing the role of the LLM, the prompts and schemas, evaluation results and safeguards.

### Requirement 10: Incident History Knowledge Base

**User Story:** As an Operator, I want Sentinel to learn from past incidents, so that repeated problems are diagnosed and fixed faster.

#### Acceptance Criteria

1. WHEN an Incident reaches the resolved state, THE Backend SHALL store in the Knowledge_Base the symptoms, root cause, action taken, outcome and time to recovery.
2. WHEN an Incident reaches the escalated state, THE Backend SHALL store the Incident in the Knowledge_Base with outcome unresolved.
3. WHEN the Investigator assembles a context bundle, THE Knowledge_Base SHALL return the most similar past Incidents ranked by similarity of affected service, alert signature and root cause category.
4. WHERE a similar past Incident with a successful outcome exists, THE Planner SHALL include its action and outcome in the planning context.
5. THE Backend SHALL expose Knowledge_Base entries through an API endpoint with filtering by service and root cause category.

### Requirement 11: Authorization and Approval Controls

**User Story:** As a system owner, I want destructive actions to need explicit authorization, so that autonomous operation cannot cause uncontrolled damage.

#### Acceptance Criteria

1. THE Dashboard SHALL authenticate Operators through Clerk using the publishable key `VITE_CLERK_PUBLISHABLE_KEY`, and SHALL show sign-in before any other view.
2. THE Backend SHALL require a valid Clerk session token (a JWT in the Authorization header) for every API endpoint that approves actions, changes configuration or injects faults, and SHALL verify the token signature, expiry and issuer against the Clerk JWKS for the configured Clerk issuer domain.
3. IF a request to an authenticated endpoint lacks a valid Clerk session token, THEN THE Backend SHALL reject the request with HTTP status 401.
4. WHERE the Env_File defines an allowed-operators list (Clerk user ids or email addresses), THE Backend SHALL reject tokens of users not on the list with HTTP status 403.
5. THE Backend SHALL derive the Operator identity for Audit_Log entries from the verified Clerk token claims and SHALL store no passwords.
6. WHERE read-only access is enabled by configuration, THE Backend SHALL serve read-only endpoints without authentication.
7. THE Backend SHALL treat rollback and isolate as Sensitive_Actions that require an approved Approval_Request.
8. IF an Operator attempts to approve an Approval_Request that is expired, cancelled or already decided, THEN THE Backend SHALL reject the approval and leave the Incident_State unchanged.
9. THE Backend SHALL mount the Docker socket only into the Collector and Executor service and SHALL apply the managed-label check before every container operation.
10. THE Audit_Log SHALL record the Operator identity for each approval, rejection, configuration change and fault injection.

### Requirement 12: Cloud Deployment (Problem Statement 5.2)

**User Story:** As a hackathon judge, I want Sentinel running on a cloud server and reproducible from the repository, so that I can use it and verify the setup.

#### Acceptance Criteria

1. THE repository SHALL provide a Docker Compose configuration that starts the Backend, Dashboard, Demo_Environment and Load_Generator with the single command `docker compose up`.
2. WHEN `docker compose up` is run on a host with Docker and a valid Env_File, THE Sentinel SHALL reach a state where the Dashboard is reachable and every Managed_Service reports a health result within 3 minutes.
3. THE Sentinel SHALL persist SQLite data and the Audit_Log on a Docker volume so that data survives container restarts.
4. THE deployment procedure SHALL begin with a read-only discovery of the Instabox_Server operating system, CPU and memory resources, Docker and Compose versions, open and free ports, and sudo availability, before any change is made.
5. THE deployment procedure SHALL perform deployment to the Instabox_Server over SSH using credentials supplied by the user and SHALL NOT store those credentials in the repository.
6. THE Sentinel SHALL define a Docker health check for each Sentinel and Demo_Environment container.
7. WHEN a Sentinel container exits unexpectedly, THE Docker restart policy SHALL restart the container.
8. IF the Backend starts while the database file is missing, THEN THE Backend SHALL create the schema automatically.
9. THE Dashboard SHALL be reachable on a single published port of the Instabox_Server, with the Backend API proxied behind the same origin.
10. WHERE a host firewall or port restriction applies, THE deployment procedure SHALL select from the ports found free during discovery.
11. THE cloud notes document SHALL describe the architecture, scaling approach, estimated cost, and failure handling of the deployment.
12. THE cloud notes document SHALL state the scalability limits of the SQLite and single-host design and describe the migration path to a managed database and multi-host orchestration.
13. IF the LLM_Client cannot reach the Nexus API, THEN THE Sentinel SHALL continue monitoring, detection and rule-based response without interruption.
14. THE Backend SHALL expose a health endpoint reporting the status of the database, Docker API access and LLM availability.

### Requirement 13: Repository, Documentation and Disclosure

**User Story:** As a hackathon judge, I want complete documentation and a clean repository, so that I can evaluate, reproduce and trust the submission.

#### Acceptance Criteria

1. THE repository SHALL contain a README with prerequisites, setup steps, configuration reference, run instructions and troubleshooting.
2. THE README SHALL contain a Third_Party_Disclosure listing each third-party library, container image, service and AI model with its purpose and license.
3. THE repository SHALL contain an architecture document with component diagram, data flow, data model, incident lifecycle and safeguard design.
4. THE repository SHALL contain an AI techniques document covering the topics listed in Requirement 9 criterion 14.
5. THE repository SHALL contain a demo walkthrough document with step-by-step instructions, expected results and timings for each Fault_Scenario.
6. THE repository SHALL contain a cloud notes document covering the topics listed in Requirement 12 criteria 11 and 12.
7. THE repository SHALL exclude the Env_File, SSH credentials and API keys from version control.
8. THE repository SHALL provide a `.env.example` file listing every required and optional environment variable with a description.
9. THE repository SHALL include automated tests for the Detector, Correlator, Investigator validation, Planner allowlist, Executor safeguards and Verifier.
10. THE repository SHALL provide a single command, documented in the README, that runs the automated test suite.

### Requirement 14: Serialization of Reports and Configuration

**User Story:** As a developer, I want structured data to be reliably parsed and written, so that LLM outputs, configuration and stored records are always valid.

#### Acceptance Criteria

1. WHEN the Investigator receives an LLM response, THE Report_Parser SHALL parse the response into a Root_Cause_Report object or return a descriptive validation error.
2. THE Report_Printer SHALL format a Root_Cause_Report object as schema-conformant JSON.
3. FOR ALL valid Root_Cause_Report objects, parsing the printed JSON SHALL produce an object equivalent to the original (round-trip property).
4. WHEN the Backend loads configuration from the Env_File and defaults, THE Config_Parser SHALL parse values into a typed Settings object or return an error naming the invalid variable.
5. THE Config_Printer SHALL format a Settings object with secret values masked, and THE Dashboard SHALL display only the masked form.
6. FOR ALL valid Settings objects, parsing the printed unmasked configuration SHALL produce an equivalent Settings object (round-trip property).
7. IF the LLM response contains text outside a JSON object, THEN THE Report_Parser SHALL extract the first complete JSON object before validation.
8. IF no valid JSON object is found in an LLM response, THEN THE Report_Parser SHALL return a descriptive validation error.

### Requirement 15: Predictive Failure Detection (Problem Statement 4)

**User Story:** As an Operator, I want Sentinel to warn me before a resource limit is reached, so that I can prevent failures instead of reacting to them.

#### Acceptance Criteria

1. WHILE a resource metric (CPU, memory, disk or connection count) has at least 60 historical samples, THE Predictor SHALL fit a linear trend over a configurable recent window and estimate the time until the metric reaches its limit.
2. WHEN the estimated time to limit is below a configurable horizon with a default of 10 minutes and the trend slope is positive, THE Predictor SHALL raise a predictive Alert with the estimated time to limit.
3. WHEN a predictive Alert is raised, THE Correlator SHALL create or update an Incident of type predicted with a lower Severity_Score than the equivalent active-failure Incident.
4. WHEN a predicted Incident is created, THE Planner SHALL select a preventive Recovery_Action from the Action_Allowlist using the same safeguards as other actions.
5. IF the trend slope is zero or negative, THEN THE Predictor SHALL raise no predictive Alert for that metric.
6. THE Dashboard SHALL label predictive Alerts and show the estimated time to limit.

### Requirement 16: Intelligent Log Analysis

**User Story:** As an Operator, I want Sentinel to find meaningful patterns in large volumes of logs, so that new problems are visible even without a predefined error pattern.

#### Acceptance Criteria

1. THE Log_Analyzer SHALL normalize each log line into a template by replacing numbers, identifiers, IP addresses and timestamps with placeholders.
2. THE Log_Analyzer SHALL count occurrences of each template per service per time window.
3. WHEN a template first appears in a service or its occurrence rate exceeds its baseline by the configured z-score threshold, THE Log_Analyzer SHALL raise a log-pattern Alert containing the template and an example line.
4. THE Log_Analyzer SHALL provide the top log templates by count and by growth rate for an Incident time window to the Investigator context bundle.
5. THE Dashboard SHALL display the top log patterns for a selected service and time window.

### Requirement 17: Multi-Agent Operations

**User Story:** As a hackathon judge, I want specialized agents with clear responsibilities, so that I can see how investigation and recovery are coordinated.

#### Acceptance Criteria

1. THE Backend SHALL implement the agents Monitor_Agent (Collector, Detector, Predictor, Log_Analyzer), Investigator_Agent, Diagnosis_Agent, Remediation_Agent (Planner and Executor) and Verification_Agent (Verifier), each with a defined input and output message type.
2. WHEN the Investigator_Agent finds that an Incident involves more than one service, THE Backend SHALL run one Diagnosis_Agent per affected service concurrently and merge the results into one Root_Cause_Report.
3. WHEN two Diagnosis_Agent results disagree on the root cause, THE Backend SHALL select the result that cites the greater number of verified Evidence_Items and record the discarded result in the Audit_Log.
4. THE Backend SHALL record each agent message in the Audit_Log with sender, recipient, message type and Incident reference.
5. THE Dashboard SHALL display the agent activity timeline for an Incident.

### Requirement 18: Demand-Based Scaling and Cost Optimization

**User Story:** As an Operator, I want Sentinel to scale services with demand and point out wasted resources, so that reliability and cost are both managed.

#### Acceptance Criteria

1. WHEN the request rate or CPU of a scalable Managed_Service stays above a configured scale-up threshold for a configured period, THE Backend SHALL create a scale-up recommendation and, unless Dry_Run_Mode is enabled, apply it through the same Safeguards as other actions.
2. WHEN the request rate and CPU of a scaled-out Managed_Service stay below a configured scale-down threshold for a configured period, THE Backend SHALL scale it back toward the baseline replica count.
3. THE Backend SHALL NOT scale a service above the configured maximum or below the configured minimum replica count.
4. THE Cost_Optimizer SHALL compare average and peak CPU and memory use over a configurable period with each Managed_Service resource limit and flag services where peak use stays below a configured fraction of the limit as over-provisioned.
5. THE Cost_Optimizer SHALL flag Managed_Services with no requests and near-zero CPU for a configured period as idle.
6. THE Cost_Optimizer SHALL produce a recommendation list with service, observed usage, proposed resource limit and estimated percentage saving, and SHALL apply no recommendation automatically.
7. THE Dashboard SHALL display the cost optimization recommendations and the resource utilization of each Managed_Service.

### Requirement 19: Incident Timeline and Recovery Reports

**User Story:** As an Operator, I want a complete timeline and an exportable report for each incident, so that I can review and share what happened.

#### Acceptance Criteria

1. THE Backend SHALL build a timeline for each Incident from its Audit_Log entries, Alerts, Root_Cause_Report, actions, approvals and verification results, ordered by timestamp.
2. THE Dashboard SHALL display the timeline for an Incident.
3. WHEN an Operator requests a report for an Incident, THE Backend SHALL generate a report containing the summary, timeline, root cause with evidence, actions with outcomes, time to detect, time to recovery and verification result.
4. THE Backend SHALL provide the report in Markdown and JSON formats.
5. WHEN a report is requested for an Incident that is not yet resolved or escalated, THE Backend SHALL mark the report as in progress.
6. THE Backend SHALL provide an aggregate recovery summary with Incident counts by state, mean time to detect and mean time to recovery.
7. FOR ALL Incidents, the exported JSON report SHALL parse back into an equivalent report object (round-trip property).

### Requirement 20: SLOs, Error Budgets and Resilience Score

**User Story:** As an Operator, I want service-level objectives and a single resilience score, so that I can see reliability in business terms.

#### Acceptance Criteria

1. THE Backend SHALL support a configurable availability SLO and a p95 latency SLO per Managed_Service, with defaults of 99.5 percent availability and 500 ms p95 latency.
2. THE Backend SHALL compute for each SLO the compliance over a rolling window, the remaining error budget as a percentage, and the burn rate.
3. WHEN the burn rate of an SLO exceeds a configured threshold, THE Detector SHALL raise a burn-rate Alert for that service.
4. THE Backend SHALL compute a Resilience_Score from 0 to 100 from SLO compliance, mean time to recovery, the share of incidents resolved without escalation, and the share of Alerts handled before user-visible impact.
5. THE Dashboard SHALL display SLO compliance, error budget, burn rate and the Resilience_Score with its trend.

### Requirement 21: Operator Copilot

**User Story:** As an Operator, I want to ask questions about the system in plain language, so that I can investigate without writing queries.

#### Acceptance Criteria

1. THE Dashboard SHALL provide a chat panel in which an Operator can ask questions about services, incidents and recent changes.
2. WHEN an Operator submits a question, THE Copilot SHALL answer using only data retrieved through read-only query functions (service status, metric windows, incidents, audit entries, knowledge entries) and SHALL cite the retrieved records.
3. THE Copilot SHALL have no ability to execute Recovery_Actions, change configuration or inject faults.
4. IF the LLM_Client is unavailable, THEN THE Copilot SHALL return a structured summary of the relevant data without generated prose and indicate that the LLM is unavailable.
5. THE Copilot SHALL apply the same redaction, prompt-injection instruction and audit logging as other LLM calls.
6. THE Copilot SHALL decline questions that request actions and SHALL point the Operator to the approval workflow.

### Requirement 22: Post-Incident Review and Runbook Generation

**User Story:** As an Operator, I want an automatic post-incident review and a reusable runbook, so that lessons are captured without manual writing.

#### Acceptance Criteria

1. WHEN an Incident reaches the resolved or escalated state, THE Backend SHALL generate a post-incident review containing what happened, impact, root cause, actions taken, what worked, what did not work and recommended follow-up.
2. THE Backend SHALL generate the review with the LLM_Client when available and from a deterministic template otherwise, and SHALL state which was used.
3. THE Backend SHALL validate that every fact in the review (timestamps, service names, action types, outcomes) matches stored Incident data and SHALL replace mismatching values with stored values.
4. WHEN a resolved Incident has a successful action, THE Backend SHALL create or update a runbook entry for its root cause category with the ordered steps that worked.
5. THE Dashboard SHALL display the review and the runbook entries.

### Requirement 23: Notifications and Observability Export

**User Story:** As an Operator, I want to be alerted outside the dashboard and to integrate with standard tooling, so that Sentinel fits an existing stack.

#### Acceptance Criteria

1. WHERE a webhook URL is configured, THE Notifier SHALL send a JSON message to it when an Incident is created, when an Approval_Request needs a decision, when an Incident is resolved and when an Incident escalates.
2. THE Notifier SHALL format messages compatibly with Slack-style incoming webhooks and generic JSON receivers, and SHALL retry failed sends up to 3 times with backoff.
3. IF a notification cannot be delivered, THEN THE Notifier SHALL record the failure in the Audit_Log and the Backend SHALL continue operation.
4. THE Notifier SHALL send no secrets, API keys or raw log content.
5. THE Backend SHALL expose a Prometheus-format metrics endpoint with Managed_Service health, open Incident counts by state, actions executed, mean time to recovery and LLM call latency.

### Requirement 24: Impact Simulation and Business Value

**User Story:** As an Operator and a judge, I want to see the likely impact of an action before approving it and the value Sentinel delivers, so that decisions are informed and benefits are measurable.

#### Acceptance Criteria

1. WHEN an Approval_Request is created, THE Backend SHALL compute an impact preview using the Dependency_Graph, listing the services that depend on the target and the expected disruption (for example, a restart interrupts dependents for an estimated duration).
2. THE Dashboard SHALL show the impact preview next to the Approve and Reject controls.
3. THE Backend SHALL calculate downtime cost for each Incident from a configurable cost per minute and the Incident duration.
4. THE Backend SHALL calculate for each resolved Incident the estimated downtime avoided, as the difference between a configurable manual-response baseline and the observed time to recovery, and the Dashboard SHALL show the totals.
5. THE Dashboard SHALL show autonomous-resolution rate, mean time to detect, mean time to recovery and estimated downtime avoided on a summary panel.

### Requirement 25: Judge Demo Mode

**User Story:** As a hackathon presenter, I want a guided demo that runs predictably, so that the judges see the full value in a few minutes.

#### Acceptance Criteria

1. THE Dashboard SHALL provide a demo mode with a guided sequence of Fault_Scenarios, each showing the stages detect, diagnose, decide, act, verify and record with live timers.
2. WHEN demo mode runs a scenario, THE Dashboard SHALL display the elapsed time of each stage and the total time to recovery.
3. THE Dashboard SHALL display a comparison of Sentinel time to recovery with the configured manual-response baseline for each scenario.
4. THE Dashboard SHALL provide a button that resets the Demo_Environment between scenarios.
5. THE demo mode SHALL include one scenario that requires Operator approval, to show the human-in-the-loop control.
6. THE demo mode SHALL include one scenario in which the LLM is disabled, to show the rule-based fallback.
