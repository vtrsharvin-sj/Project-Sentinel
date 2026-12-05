# Instabox server discovery (read-only)

Date: 2026-12-05. Access: `ssh -p 2222 ibssh_<redacted>@ssh.instabox.sh` (token-as-username, no password or key). Only read commands were run: `cat`, `uname`, `nproc`, `lscpu`, `free`, `df`, `lsblk`, `docker --version`, `docker compose version`, `docker info`, `docker ps`, `docker network ls`, `ss`, `ip`, `sudo -n true`, `sudo -n -l`, `sudo -n iptables -S`, `nft list ruleset`, `instabox-port list`, `curl` GET requests. Nothing was installed, started, published or changed on the server.

Requirement 12.4 (discovery before any change) is satisfied by this document. Requirement 12.5: the SSH token is kept in `.env` (`INSTABOX_SSH_*`) only and is not written here.

## Summary

| Item | Finding |
| --- | --- |
| Machine | Instabox sandbox `trivora`, Firecracker microVM on KVM, template `agent-browser` |
| OS | Debian GNU/Linux 13 (trixie) |
| Kernel | `6.18.60-instabox`, x86_64, systemd as PID 1 |
| CPU | 4 vCPU, AMD EPYC (family 25), 1 thread per core |
| RAM | 7964 MiB total, about 7.5 GiB available at idle; 4 GiB swap |
| Disk `/` (`/dev/vda`) | 16 GB, 11 GB free. Holds `/var/lib/docker` (images, containers, volumes) |
| Disk `/data` (`/dev/vdb`) | 20 GB, 16 GB free. `HOME=/data/home`, persistent work dir `/data/workspace` |
| Docker | Docker Engine Community 29.8.2 (client and server), buildx v0.37.1 |
| Compose | Docker Compose v5.6.0 (CLI plugin, `docker compose`) |
| Docker daemon access | Yes. User `user` (uid 1000) is in groups `sudo` and `docker`; `/var/run/docker.sock` is `srw-rw---- root:docker`; `docker info` works without sudo |
| Docker state | 0 containers, 0 images; networks `bridge`, `host`, `none` only. Cgroup v2, systemd cgroup driver, overlayfs (containerd snapshotter), json-file logging, seccomp on, Swarm inactive |
| sudo | Available, passwordless (`(ALL : ALL) NOPASSWD: ALL`) |
| Host firewall | None effective. iptables `INPUT` policy ACCEPT; nftables only has Docker's NAT chains |
| Listening TCP ports | `0.0.0.0:22` / `[::]:22` (sshd), `127.0.0.1:5901` / `[::1]:5901` (Xvnc desktop). No UDP listeners |
| Free ports | Everything except 22 and 5901 |
| Network | `eth0` 172.16.0.2/30 (private, behind NAT), `docker0` 172.17.0.1/16. Public egress IP 134.119.185.58. DNS 1.1.1.1, 8.8.8.8 |
| Inbound public reachability | None. TCP 22, 80, 443 and 8080 on 134.119.185.58 time out from outside. The machine's own `MACHINE.md` states that no port is reachable from the internet except through Instabox |
| Public URL mechanism | `instabox-port` is installed (`/usr/local/bin/instabox-port`), publishing is `enabled: true`, currently no published ports |
| Outbound internet | Works. pypi.org 200, registry.npmjs.org 200, github.com 200, Docker Hub `/v2/` 401 (normal for anonymous), api.clerk.com reachable (401 without key) |
| Outbound to Nexus `https://apidev.navigatelabsai.com` | DNS resolves (Cloudflare), TCP 443 connects, but `/` and `/v1/models` return **HTTP 522** after about 19 s. Same result from the local workstation (see `docs/llm-probe.md`). The Nexus origin behind Cloudflare is not answering; this is not a server egress block |
| Tools present | python3 3.13.5, git, curl, jq, node/npm, uv, gh |

## Constraints that affect the deployment plan

1. **No public inbound ports.** Publishing `ports: "8080:80"` in Compose makes the dashboard reachable only inside the VM. Requirement 12.9 (Dashboard on a single published port) needs the Instabox port feature: `instabox-port publish <port>` run on the server, which gives an HTTPS URL on an Instabox domain. This is a server change and belongs to the deployment task, not to discovery.
2. **The public URL is HTTPS on an Instabox-owned hostname.** Clerk sign-in must allow that origin, and the dashboard must use relative API paths (same origin, already the design) so no CORS or mixed-content issue appears.
3. **The sandbox auto-suspends after about 30 idle minutes** (Instabox documentation and `MACHINE.md`). While suspended, every container is paused, so monitoring stops and the public URL does not answer and does not wake the box. A new SSH or exec session resumes it.
4. **Nexus API currently returns 522** from this server too. The rule-based fallback (Requirement 12.13 and design) has to be the working path until the origin is up.
5. **Docker data lives on the 16 GB root disk** (11 GB free), not on `/data`. That is enough for the planned images (Python, Node build stage, postgres, redis), but large image builds and the SQLite volume share this space.
6. **SSH gateway quirk.** Through `ssh.instabox.sh:2222`, output from commands that exit very quickly is sometimes lost (exit code 0, no stdout). Appending `; sleep 2` to the remote command made output reliable. Windows PowerShell 5.1 also strips embedded double quotes from arguments to `ssh`, so remote commands should use single quotes only or be sent as a script file. Piping a script over stdin (`bash -s`) returned no output in one attempt; file transfer (scp/rsync/tar over ssh) was not tested because it would write to the server.

## Recommended adjustments

- **Port selection (Requirement 12.10).** Bind the dashboard/reverse proxy to host port **8080** (free). Keep every other service on the internal Compose network with no host port. Fallbacks if needed: 8000, 3000, 8081. Avoid 22 and 5901.
- **Public access.** In the deployment script, after `docker compose up -d`, run `instabox-port publish 8080` on the server and record the printed URL in the deployment notes. Prefer `--private` if the URL should not be open to anyone holding it; Clerk still gates the app either way. Add the URL to Clerk's allowed origins / redirect URLs.
- **Idle suspend.** Before a demo, open an SSH session (or run any exec) to resume the box and wait for the health checks. If the account allows manual lifecycle, raise or disable auto-suspend with the Instabox CLI from a workstation (`instabox auto-suspend trivora <duration>`). Document in the demo walkthrough that metric gaps during a suspend are expected and must not be read as an outage.
- **Code location.** Put the repository in `/data/workspace/project-sentinel` (persistent disk). Keep the git-ignored `.env` there, created over SSH, never committed.
- **Resource limits.** 4 vCPU and 8 GB are sufficient. Set Compose limits so the memory-hog and CPU-hog scenarios cannot starve the VM, for example orders-api `mem_limit: 512m`, `cpus: 1.0`, with the Sentinel backend reserved about 1 GB. Keep the load generator at the default 20 requests per second.
- **Transfer method.** Use `git clone` on the server if the repository is pushed to a remote; otherwise test `scp -P 2222` or `tar | ssh` during the deployment task and fall back to the Instabox CLI file commands if the gateway rejects them.
- **LLM timeouts.** Use a 10 to 15 s timeout for Nexus calls (the Cloudflare edge gives up at about 19 to 20 s) and switch to rule-based mode on 5xx, as the design already specifies.
- **No Docker install or firewall work is needed.** Docker, Compose, daemon access and sudo are all in place.
