# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/console/Dockerfile .

ARG NODE_VERSION=24

# Builder: install, compile, then prune to a production-only tree.
FROM node:${NODE_VERSION}-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /repo

# Manifests first so the dependency layer is cached until a package.json or the lockfile changes.
# The console needs orrery-kit but no module: only the packages in its dependency closure.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/console/package.json apps/console/
COPY packages/orrery-kit/package.json packages/orrery-kit/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter '@mahasamuha/orrery-console...'

COPY tsconfig.base.json tsconfig.json ./
COPY apps/console apps/console
COPY packages/orrery-kit packages/orrery-kit
RUN pnpm --filter '@mahasamuha/orrery-console...' build

# --legacy: pnpm 10 deploy otherwise requires inject-workspace-packages. Copies each workspace
# dep's published files (dist) into /out/node_modules.
RUN pnpm --filter @mahasamuha/orrery-console deploy --legacy --prod /out

# Runtime
FROM node:${NODE_VERSION}-slim
LABEL org.opencontainers.image.source="https://github.com/Mahasamuha/orrery" \
      org.opencontainers.image.title="orrery-console" \
      org.opencontainers.image.description="Orrery console (account role)" \
      org.opencontainers.image.licenses="UNLICENSED"
ENV NODE_ENV=production
WORKDIR /app
# Root-owned: the node user can read the app but not modify it.
COPY --from=build /out/ ./
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
