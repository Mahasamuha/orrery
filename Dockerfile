# syntax=docker/dockerfile:1

ARG NODE_VERSION=24

# Builder: install, compile, then prune to a production-only tree.
FROM node:${NODE_VERSION}-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /repo

# Manifests first so the dependency layer is cached until a package.json or the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Local dependency patches (pnpm.patchedDependencies); install fails without them.
COPY patches patches/
COPY apps/worker/package.json apps/worker/
COPY packages/orrery-kit/package.json packages/orrery-kit/
COPY modules/tasks/package.json modules/tasks/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter '@mahasamuha/orrery-worker...'

COPY tsconfig.base.json tsconfig.json ./
COPY apps/worker apps/worker
COPY packages/orrery-kit packages/orrery-kit
COPY modules/tasks modules/tasks
RUN pnpm --filter '@mahasamuha/orrery-worker...' build

# --legacy: pnpm 10 deploy otherwise requires inject-workspace-packages. Copies each workspace
# dep's published files (dist) into /out/node_modules.
RUN pnpm --filter @mahasamuha/orrery-worker deploy --legacy --prod /out

# Runtime
FROM node:${NODE_VERSION}-slim
LABEL org.opencontainers.image.source="https://github.com/Mahasamuha/orrery" \
      org.opencontainers.image.title="orrery-worker" \
      org.opencontainers.image.description="Orrery MCP coordinator worker" \
      org.opencontainers.image.licenses="UNLICENSED"
ENV NODE_ENV=production
WORKDIR /app
# Root-owned: the node user can read the app but not modify it.
COPY --from=build /out/ ./
# Operators: docker run --rm <image> orrery-keygen > tasks.seal.key
RUN ln -s /app/node_modules/@mahasamuha/orrery-kit/dist/bin/keygen.js /usr/local/bin/orrery-keygen \
    && chmod +x /app/node_modules/@mahasamuha/orrery-kit/dist/bin/keygen.js
USER node
CMD ["node", "dist/main.js"]
