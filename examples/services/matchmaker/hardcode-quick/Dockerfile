# Matchmaking Server Dockerfile
# Simple queue-based matchmaking service
#
# Build context must be the repo root: this package depends on the local
# @roster-lock/utils workspace package via "file:../../../../core/utils",
# resolved through the pnpm workspace, so the workspace metadata and
# core/utils need to be present alongside it inside the image too.

FROM node:20-alpine

RUN apk add --no-cache curl
RUN corepack enable

WORKDIR /app

# Workspace metadata + just the package.json files needed to resolve this
# service's dependency subset, so the install layer caches independently
# of unrelated source changes elsewhere in the monorepo.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY core/utils/package.json core/utils/
COPY core/room-utils/package.json core/room-utils/
COPY examples/services/matchmaker/hardcode-quick/package.json examples/services/matchmaker/hardcode-quick/

RUN pnpm install --filter @roster-lock/matchmaker-hardcode-quick... --frozen-lockfile --ignore-scripts

# Copy source code
COPY core/utils/ core/utils/
COPY core/room-utils/ core/room-utils/
COPY examples/services/matchmaker/hardcode-quick/ examples/services/matchmaker/hardcode-quick/

# Build @roster-lock/utils/room-utils and the service itself, in dependency order
RUN pnpm --filter @roster-lock/matchmaker-hardcode-quick... run build

WORKDIR /app/examples/services/matchmaker/hardcode-quick

# Expose port
EXPOSE 80

# Start the server
CMD ["node", "dist/index.js"]
