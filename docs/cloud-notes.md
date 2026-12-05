# Cloud notes

How Project Sentinel is deployed, what limits that design has and how it would grow. It covers Requirements 12.11 and 12.12. Facts come from [server-discovery.md](server-discovery.md) (read-only discovery before any change) and [deployment-log.md](deployment-log.md).

## Deployment architecture

One Instabox sandbox ("trivora"), a Firecracker microVM on KVM, runs everything with Docker Compose.

| Item | Value |
| --- | --- |
| OS and kernel | Debian GNU/Linux 13, kernel 6.18.60-instabox, x86_64 |
| Resources | 4 vCPU (AMD EPYC), 7964 MiB RAM, 4 GiB swap |
| Disks | `/` 16 GB (11 GB free at discovery, holds `/var/lib/docker`), `/data` 20 GB (persistent work dir) |
| Docker | Engine 29.8.2, Compose v5.6.0, daemon reachable by the login user without sudo (docker group), passwordless sudo available |
| Code location | `/data/workspace/project-sentinel` (persistent disk), `.env` created over SSH with mode 600 |
| Published port | Host port 8080 (found free in discovery; only 22 and 5901 were in use). The dashboard is the only container with a host port |
| Public URL | https://8080-agreljgcqcu3gwamun3ywq7ski.instabox.tech, created by `instabox-port publish 8080` |

Request path: browser, Instabox HTTPS edge, `sentinel-dashboard` (nginx) on port 80 inside, then `/api` and `/api/ws` to `sentinel-backend` on the internal network, same origin, so no CORS or mixed-content problem. The backend reaches the local Docker socket, the demo containers on `sentinel-app`, the LLM endpoint and the Clerk JWKS over outbound HTTPS. The component diagram is in [architecture.md](architecture.md).

Deployment procedure (`scripts/deploy.sh`):

1. Read-only discovery (done once, documented). It checked OS, CPU, memory, Docker and Compose versions, listening ports, firewall and sudo before anything was changed (Requirements 12.4 and 12.10).
2. Stream the repository to the server as a tar archive over SSH (no `.env`, `.git`, caches or databases). SSH credentials are read from the local `.env`, used only as the login name and never written to the repository or the server.
3. Upload `.env` separately and set `DOCKER_GID` for the server's docker group.
4. Build the `orders-api:faulty` image, then `docker compose up -d --build`.
5. `instabox-port publish 8080`, then `scripts/smoke_test.sh`.

## Scalability

What the design handles:

- Monitoring cost grows linearly with the number of managed containers and the collection interval (`COLLECT_INTERVAL`, default 5 s). The demo has four services plus a load generator, which the 4 vCPU box handles comfortably.
- Metric retention is bounded: samples older than 24 h are deleted.
- `orders-api` is the only service marked scalable. The Executor and the autoscaler can run up to `MAX_REPLICAS` (default 3) copies. Scaling is horizontal on one host: it adds containers with the same image and network. We did not test how traffic is spread across replicas, and in the live cpu_hog run the first `scale` did not clear the fault, so verification failed and a restart followed.
- Resource caps keep a fault from starving the VM. Sum of the container limits: backend 1 GB, dashboard 128 MB, gateway 256 MB, orders-api 512 MB, postgres 512 MB, redis 128 MB, load generator 128 MB, about 2.7 GB in total, plus up to two replicas of orders-api (512 MB each if limits are copied). CPU limits add up to 4.5 cores across seven containers on 4 vCPU, so the VM can be saturated only briefly by all of them at once.

Where it stops scaling:

- One Backend process runs the collector, detector, pipeline and API in one asyncio loop. A slow Docker API call or an LLM call (up to 15 s timeout) delays other work in that process.
- Docker stats and log tailing per container each cycle become the bottleneck first. We have not load-tested beyond the demo's seven containers, so we give no capacity number.
- The LLM provider's rate limit applies. The hosted NIM trial tier is rate limited (commonly cited as about 40 requests per minute; not verified here). The probe saw no 429 in about 20 requests. Alerts from one incident are investigated once, which keeps calls low.

## Reliability and failure handling

| Failure | Handling |
| --- | --- |
| Sentinel container exits | `restart: unless-stopped` restarts it. Every Sentinel and demo container has a Docker health check; the dashboard waits for a healthy backend |
| Backend restarts mid-incident | At startup, incidents left in progress without a worker are escalated for Operator review, pending approvals and planned actions are cancelled, and no half-done action is replayed (deployment-log bug 10) |
| Database file missing | Schema is created automatically at startup |
| Data loss on container restart | SQLite and the audit log live on the named volume `sentinel-data`, not in the container |
| LLM unreachable, invalid output, no evidence | Rule-based analyzer; monitoring and recovery continue. Shown on the dashboard |
| Missing Clerk configuration | Mutating endpoints return 401; Sentinel keeps monitoring and recovering |
| Docker socket unreadable | Backend stays up in a degraded mode and `/api/health` reports `docker: error` |
| Collection call fails | A `collection_failure` sample is recorded; other services continue |
| Executor cannot act (no label, rate limit, cool-down) | Refused or deferred and audited; escalation if refused |
| Verification fails | Alternative action until `RETRY_LIMIT` (3), then escalation with a dashboard banner |
| Webhook delivery fails | Three retries with backoff, failure audited, operation continues |
| Instabox auto-suspend | All containers pause and the public URL does not answer. Monitoring resumes after SSH wakes the box. The gap in metrics is expected |

`GET /api/health` reports database, Docker API and LLM status, and `GET /api/metrics/prometheus` exports service health, open incident counts, actions executed, mean time to recovery and LLM latency for external monitoring.

What it does not provide: high availability of Sentinel itself. If the VM or the backend container is down, nothing monitors the services, and nothing monitors Sentinel except Docker's restart policy and the health check.

## Cost and free-tier resource use

No money was spent on infrastructure that we can report. We do not have price data from Instabox, so we give no dollar estimate for the server; treat it as a user-provided machine.

| Resource | Use |
| --- | --- |
| Server | One Instabox sandbox, 4 vCPU and 8 GB, user-provided |
| Disk | Docker images and volumes on the 16 GB root disk (11 GB free at discovery); images are Python, Node build stage, nginx, postgres, redis. The SQLite file is small because retention is 24 h |
| LLM | NVIDIA NIM hosted API, trial tier, one request per investigation or plan plus Copilot and review calls. Latency 1.5 to 3 s per realistic call. Token usage was not recorded, so we give no per-incident cost |
| Authentication | Clerk free tier |
| Network | Outbound HTTPS only (LLM, Clerk, image pulls) |

Running costs in a real setting would be the VM, LLM tokens and Clerk beyond its free tier. Cost levers: raise `COLLECT_INTERVAL`, lower `RETENTION_HOURS`, switch the LLM off (rule-based mode costs nothing per incident), and use the built-in cost recommendations (`GET /api/cost/recommendations`), which flag over-provisioned and idle services against the limits in `config/services.yaml` and never apply a change automatically.

## SQLite and single-host limits

SQLite in WAL mode serves one host well but has hard limits:

- **One writer at a time.** The collector writes a batch of samples every cycle while the API, detector and pipeline read and write. With a handful of containers this is fine. With hundreds of containers or a short interval, write contention and file growth appear.
- **One file on one volume.** No replication, no failover, no remote access. Losing the volume loses the history and the audit log unless it is backed up. We do not run automated backups.
- **Audit immutability is enforced by triggers**, which protects against API misuse but not against someone with file access to the database.
- **One process.** The Backend cannot run as several replicas, because the in-memory state (workers, rate-limit history, the dry-run and LLM toggles) and SQLite are local. The dry-run toggle is in memory and resets to `DRY_RUN` on restart.
- **Single Docker host.** The Collector and Executor use the local socket, so Sentinel sees and controls containers on this host only.

## Migration path

1. **Managed database.** Move tables to PostgreSQL (managed or self-hosted). Access goes through `db.py`, so the change is concentrated there: replace SQLite-specific SQL and `PRAGMA`s, and replace the audit triggers with an equivalent `BEFORE UPDATE OR DELETE` trigger or revoke `UPDATE`/`DELETE` from the application role. Move metric samples to a time-series store (TimescaleDB, or Prometheus with remote write) when volume grows. Add backups and point-in-time recovery.
2. **Separate processes.** Split the Backend into an API service and workers (collector, detector, pipeline) with a queue (Redis or a database-backed queue) instead of the in-process asyncio queue, so the API can run several replicas. Store the runtime toggles and rate-limit history in the database.
3. **Multi-host orchestration.** Replace the Docker SDK calls in the Collector and Executor with an orchestrator backend: Kubernetes (metrics from the metrics API or Prometheus, `restart` as pod delete, `scale` as replica change on a Deployment, `rollback` as `rollout undo`, `isolate` as a NetworkPolicy). The allowlist, safeguards, approvals, planner and verifier stay unchanged because they work on action objects, not on Docker. On Docker Swarm the nearest equivalents are service scale and update rollback.
4. **Socket exposure.** Move from a mounted Docker socket to a per-host agent with a narrow API, or to Kubernetes RBAC limited to labelled workloads, which removes the root-equivalent trust boundary.
5. **Sentinel availability.** Run two controllers with leader election so monitoring survives the loss of one.

This is a design outline. None of these steps has been implemented or tested.

## Instabox constraints

| Constraint | Effect | What we did |
| --- | --- | --- |
| The VM is behind NAT (`eth0` 172.16.0.2/30, egress IP 134.119.185.58). No inbound port is reachable from the internet; ports 22, 80, 443 and 8080 timed out from outside | Publishing `8080:80` in Compose alone does not make the dashboard public | Use `instabox-port publish 8080`, which creates an HTTPS URL on an Instabox domain |
| The public URL is HTTPS on an Instabox-owned hostname | Clerk must allow that origin, and mixed content is not allowed | Allow the URL in Clerk. The dashboard uses relative API paths on the same origin, so there is no CORS or mixed-content issue |
| Auto-suspend after about 30 idle minutes | Containers pause, monitoring stops, the URL does not wake the box | Open an SSH session before a demo, wait for health checks, treat metric gaps as expected; auto-suspend can be raised from the workstation with the Instabox CLI if the account allows it (`instabox auto-suspend trivora <duration>`, not tested) |
| SSH gateway drops output of very quick commands (`ssh.instabox.sh:2222`) | Some commands print nothing | `scripts/remote.sh` appends a short sleep. Single quotes only for PowerShell 5.1 |
| Login is a token used as the SSH username | The token is a secret | Kept in the local git-ignored `.env`; stripped from the uploaded `.env`; never written to docs or logs |
| Docker data is on the 16 GB root disk | Image builds and volumes compete for 11 GB | Small images; retention 24 h |
| No firewall on the VM | Nothing blocks local ports, but nothing protects them either | Only the dashboard publishes a port; backend on internal networks |
| Original Nexus LLM host returned HTTP 522 | The specified LLM could not be used | Rule-based fallback, then an OpenAI-compatible NVIDIA NIM endpoint |
| `PUBLIC_READ_ONLY=true` on the live server | Judges can view without signing in; mutations still need a Clerk token | Verified: mutations without a token returned 401 |
| Compose recreates containers on redeploy | Transient incidents open and sensitive actions can wait up to 10 minutes for approval | Clear pending approvals before a demo |
