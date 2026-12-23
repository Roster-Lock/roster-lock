# Direct-IP Coordinator Dockerfile
# Runs @roster-lock/direct-ip-coordinator-server (a Cloudflare Worker) locally
# with `wrangler dev` - real Durable Objects and outbound TCP probes, under
# workerd. Used by examples/mugen's docker-compose and by deployments that
# build it straight from GitHub (e.g. the website's local stack:
# `context: https://github.com/Roster-Lock/roster-lock.git#main`).
#
# Build context must be the repo root: the server depends on the local
# @roster-lock/utils and @roster-lock/direct-ip-coordinator-types workspace
# packages via "workspace:*".
#
# Debian, not Alpine: wrangler's bundled workerd binary is a glibc build.
# Node 22+ because wrangler 4.110 requires it.

FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable

WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY core/utils/package.json core/utils/tsconfig.json core/utils/
COPY core/utils/src/ core/utils/src/
# ROOM_WEBHOOK_KEY (webhook verification)
COPY core/room-utils/package.json core/room-utils/tsconfig.json core/room-utils/
COPY core/room-utils/src/ core/room-utils/src/
COPY services/direct-ip-coordinator/types/package.json services/direct-ip-coordinator/types/tsconfig.json services/direct-ip-coordinator/types/
COPY services/direct-ip-coordinator/types/src/ services/direct-ip-coordinator/types/src/
COPY services/direct-ip-coordinator/server/package.json services/direct-ip-coordinator/server/

RUN pnpm install --filter @roster-lock/direct-ip-coordinator-server... --frozen-lockfile

COPY services/direct-ip-coordinator/server/ services/direct-ip-coordinator/server/

WORKDIR /app/services/direct-ip-coordinator/server

EXPOSE 80

# wrangler dev never reads plain process.env, so the vars a deployment sets
# (docker-compose `env_file:`) are written to `.dev.vars`, wrangler dev's
# local secrets file:
#   COORDINATOR_API_KEY - the api key shared with the matchmaker; the relay
#     signs this coordinator's webhooks with per-room keys the matchmaker
#     derives from it (the relay never sees it); 64 hex chars
#   COORDINATOR_SIGNING_KEY (optional) - signs /network-check results
#   ICE_SERVERS (optional) - overrides wrangler.toml's STUN servers
# (`true` ends the list so an unset optional var doesn't fail the group.)
CMD ["sh", "-c", "\
  { \
    echo \"COORDINATOR_API_KEY=$COORDINATOR_API_KEY\"; \
    [ -n \"$COORDINATOR_SIGNING_KEY\" ] && echo \"COORDINATOR_SIGNING_KEY=$COORDINATOR_SIGNING_KEY\"; \
    [ -n \"$ICE_SERVERS\" ] && echo \"ICE_SERVERS=$ICE_SERVERS\"; \
    true; \
  } > .dev.vars && \
  npx wrangler dev --ip 0.0.0.0 --port 80 \
"]
