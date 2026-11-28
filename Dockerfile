# =============================================================================
# PiAgentChat web server image. Built and published by GitHub Actions
# (.github/workflows/docker.yml) — no local Docker required.
#
# Build stages mirror the verified release pipeline (.github/workflows/release.yml):
#   1. build        — bun install + vite frontend + server bundle
#                     (build-server.sh, node-compatible)
#   2. runtime-deps — isolated node_modules from packaging/web-deps.package.json:
#                     the upstream pi CLI, the server bundle's externals, and
#                     every npm package the repo-root extensions/ import at runtime
#   3. runtime      — node:22-slim + git/ssh, state persisted under /data
# =============================================================================

# ── Stage 1: build frontend + server bundle ─────────────────────────────────
FROM node:22-bookworm-slim AS build
# bun is only needed for `bun install` against bun.lock; everything else is node.
COPY --from=oven/bun:1 /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Install dependencies first (layer-cached). The agent runtime is the upstream
# npm package @earendil-works/pi-coding-agent (exact pin); there is no local
# fork and no yalc.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build && bash scripts/build-server.sh

# ── Stage 2: runtime deps ───────────────────────────────────────────────────
# The manifest is derived from the app's package.json by
# scripts/release/web-deps.mjs; do not hand-edit the dependency list.
# Must use bun, not npm: pi-coding-agent's declared @earendil-works/pi-tui range
# can resolve to an npm version that was never published; bun falls back to the
# latest published one (same workaround as .github/workflows/release.yml).
FROM oven/bun:1 AS runtime-deps
WORKDIR /deps
COPY packaging/web-deps.package.json package.json
RUN bun install

# ── Stage 3: runtime ─────────────────────────────────────────────────────────
FROM node:22-bookworm-slim
# git: agent workflows; openssh-client: SSH remote projects.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  # Bind-mounted repos may be owned by a different UID than the container user.
  && git config --system --add safe.directory '*' \
  && git config --system init.defaultBranch main

WORKDIR /app
COPY --from=build /app/dist-server/server.js ./server.js
COPY --from=build /app/dist-server/sandbox-agent.js ./sandbox-agent.js
COPY --from=build /app/dist ./dist
# Bundled extensions: TS sources the CLI loads through jiti. The app finds them
# at <app root>/extensions — the working directory the server runs in.
COPY --from=build /app/extensions ./extensions
COPY --from=runtime-deps /deps/node_modules ./node_modules

# /data            — all persistent state (agent dir, app config, logs)
# /workspace       — user projects opened in sessions
RUN mkdir -p /data/agent /data/chat /data/logs /workspace
VOLUME ["/data", "/workspace"]

ENV NODE_ENV=production \
    PORT=3100 \
    PI_CLI_PATH=/app/node_modules/@earendil-works/pi-coding-agent/dist/cli.js \
    PI_CODING_AGENT_DIR=/data/agent \
    PI_APP_CONFIG_DIR=/data/chat \
    LOG_DIR=/data/logs \
    HOME=/data/agent

EXPOSE 3100
CMD ["node", "server.js"]
