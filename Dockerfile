# Amadeus image: the server gives the API, the WebSocket and the built web client from one origin.
# docs/container.md describes the build, the run, the variables and the volume.
#
# NODE_VERSION must be equal to .nvmrc. PNPM_VERSION must be equal to the pnpm version in
# .github/workflows/ci.yml. apps/server/src/container/dockerfile.test.ts compares them.
ARG NODE_VERSION=24.24.0

# Stage base: pnpm and the source. .dockerignore keeps .env files, node_modules, handoff/
# and local databases out of the build context.
FROM node:${NODE_VERSION}-bookworm-slim AS base
ARG PNPM_VERSION=12.23.0
ENV CI=true
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /app
COPY . .

# Stage build: all dependencies with the frozen lockfile, then the build of apps/web.
FROM base AS build
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @amadeus/web build

# Stage server-deps: the dependencies of @amadeus/server and of its workspace packages only.
# The dev dependencies stay, because tsx (a dev dependency) runs the TypeScript source.
FROM base AS server-deps
RUN pnpm install --frozen-lockfile --filter "@amadeus/server..."
# Optional: the embeddings model of the help search (docs/container.md). The default "off" makes
# no request to huggingface.co. The ARG comes after the install, so the install layer stays in the cache.
ARG HELP_EMBEDDINGS=off
RUN case "$HELP_EMBEDDINGS" in off) ;; minilm) pnpm -C apps/server model:embeddings ;; *) echo "HELP_EMBEDDINGS must be off or minilm" >&2; exit 1 ;; esac
# Optional: the Smart Turn model of the turn detector (docs/container.md). The default "off" makes
# no request to huggingface.co. TURN_DETECTOR=smart-turn at run time reads this file.
ARG TURN_DETECTOR_MODEL=off
RUN case "$TURN_DETECTOR_MODEL" in off) ;; smart-turn) pnpm -C apps/server model:smart-turn ;; *) echo "TURN_DETECTOR_MODEL must be off or smart-turn" >&2; exit 1 ;; esac

# Stage runtime: no pnpm, no source of apps/web and no file from the build context.
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATABASE_PATH=/data/amadeus.db \
    WEB_CLIENT_DIR=/app/apps/web/dist
WORKDIR /app
COPY --from=server-deps /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=server-deps /app/node_modules ./node_modules
COPY --from=server-deps /app/apps/server ./apps/server
COPY --from=server-deps /app/packages/protocol ./packages/protocol
COPY --from=server-deps /app/packages/audio ./packages/audio
COPY --from=build /app/apps/web/dist ./apps/web/dist
# The SQLite database is in /data. The user node owns that folder.
# No VOLUME instruction: Railway does not build a Dockerfile that has one (docs/deploy-railway.md).
# compose.yaml and docker run --volume mount a volume at /data.
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/apps/server
EXPOSE 8787
STOPSIGNAL SIGTERM
# Exec form: node is process 1 and gets SIGTERM. Then the server drains and exits with code 0.
CMD ["node", "--import", "tsx", "src/main.ts"]
