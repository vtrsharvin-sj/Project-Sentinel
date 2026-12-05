# syntax=docker/dockerfile:1
# Sentinel backend image (Requirements 12.1, 12.3, 12.6, 12.8, 11.9).
#
# Build context is ./backend. The repository `config/` directory comes in as the named build
# context `config` (docker-compose.yml passes it with additional_contexts):
#   docker build --build-context config=./config -t sentinel-backend backend
#
# Layout mirrors the repository so the code finds ../config relative to the package:
#   /app/backend/sentinel   /app/config/services.yaml
#
# Secrets: nothing secret is copied or set here. NEXUS_*, Clerk and ALLOWED_OPERATORS reach the
# container at run time through compose `env_file: .env`. `.env` is excluded by .dockerignore.
#
# Docker socket and user: the Collector, Executor and Fault_Injector need /var/run/docker.sock.
# The process runs as the non-root user `sentinel` (uid 10001). Access to the socket comes from a
# supplementary group: compose sets `group_add: [${DOCKER_GID}]`, the GID of the host `docker`
# group (`getent group docker | cut -d: -f3`; scripts/deploy.sh writes it into the server .env).
# If the socket is not readable, the backend stays up in degraded mode and /api/health reports
# docker: error. Running as root (`user: root` in compose) is the fallback, not the default.
FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app/backend

# Dependencies first (cached until pyproject.toml changes): read them from pyproject.toml.
COPY pyproject.toml ./
RUN python -c "import tomllib; print('\n'.join(tomllib.load(open('pyproject.toml','rb'))['project']['dependencies']))" > /tmp/requirements.txt \
    && pip install -r /tmp/requirements.txt \
    && rm /tmp/requirements.txt

COPY sentinel ./sentinel
COPY healthcheck.py ./healthcheck.py
COPY --from=config . /app/config

# Non-root user and the data volume (SQLite database and audit log).
RUN groupadd --system --gid 10001 sentinel \
    && useradd --system --uid 10001 --gid sentinel --home-dir /app --shell /usr/sbin/nologin sentinel \
    && mkdir -p /data \
    && chown -R sentinel:sentinel /data

ENV PYTHONPATH=/app/backend \
    SENTINEL_DB_PATH=/data/sentinel.db \
    SENTINEL_CONFIG_DIR=/app/config \
    SENTINEL_HOST=0.0.0.0 \
    SENTINEL_PORT=8000

VOLUME ["/data"]
USER sentinel
EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "/app/backend/healthcheck.py"]

CMD ["python", "-m", "sentinel.main"]
