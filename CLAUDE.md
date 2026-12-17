# Orrery

Mahasamuha-owned MCP coordinator: fronts backends (Vikunja, RustiCal, later MCP-speaking services) as modules behind Asterism auth.

## Source of truth: the Constellation `notes` share

Design and tracking live **only** in the Constellation `notes` share (via the Constellation MCP server), not in this repo:

- `orrery/plans/design.md` — architecture, module kinds, linking, credential sealing, security requirements
- `orrery/plans/sdk.md` — `@mahasamuha/orrery-kit`: base classes, error model, boundary wrapper, discovery/startup, testing
- `orrery/TODO.md` — the tracker

Rules:

- Read the relevant plan before changing architecture, the SDK, or a module.
- Don't copy design content into the repo. No TODO/plan files here, no GitHub Issues/Projects.
- When work starts, finishes, is blocked, or turns up something new, update `orrery/TODO.md` using its existing sections (Active / Waiting / Deferred / Done) and `done:YYYY-MM-DD`.
- If the design changes, update the relevant plan file and note the date and what changed.
- "Decided" items are settled. Reopen only on a concrete technical blocker, and name it.

## Layout

pnpm workspace:

```
apps/worker/        deployable: startOrrery({ available: [...] }); one image, ORRERY_MODULES selects
apps/edge/          deployable: orrery-edge (ForwardAuth pre-check, RFC 9728 metadata, 503 target)
apps/admin/         deployable: admin UI
apps/docs/          SDK docs site (Astro Starlight + TypeDoc API reference), published to GitHub Pages
packages/orrery-kit @mahasamuha/orrery-kit (+ /testing subpath); private for now, to be published later
modules/<name>/     library only: exports one defineModule manifest; no process/entrypoint code
infra/deploy/       production compose stack (Valkey, Traefik, worker) behind Nginx Proxy Manager; setup.sh, routes.sh
infra/dev/          dev Valkey + Traefik + Vikunja stack and run-integration.sh (Valkey and Vikunja integration suites)
Dockerfile          builds the worker image (`mahasamuha/orrery-worker`); .github/workflows/image.yml publishes it
```

- Modules depend on `orrery-kit` only, never on each other or on `apps/*`.
- Production code never imports `@mahasamuha/orrery-kit/testing`.
- Modules depend on `@prefecthq/fastmcp-ts` through `orrery-kit` where practical.
- `@prefecthq/fastmcp-ts` is patched locally (`patches/`, `patchedDependencies` in `pnpm-workspace.yaml`; the Dockerfile copies `patches/` before install). The patch adds `extraMetadata` to `remoteAuth` so the kit can publish extension members (`asterism_scopes`) in the RFC 9728 metadata (sections 2 and 3.2 allow extension parameters). Upgrading fastmcp means re-creating the patch with `pnpm patch`. The patch must be gone (an upstream release that has the change) before `orrery-kit` is published to npm.

## Conventions

- TypeScript strict (see `tsconfig.base.json`), ESM, `NodeNext`. async/await, no callbacks. pnpm. Node LTS (`.nvmrc`). No Next.js.
- TypeScript stays on 6.x (`^6.0.0`, same as asterism and constellation-mcp): TS 7 (native) isn't supported by typescript-eslint yet.
- Errors: throw; handle at the boundary. In `orrery-kit` follow sdk.md's error model exactly: always chain `cause`, log the full chain, never let internals reach the model.
- Tests: vitest, unit tests with mocks. Tests live next to source as `*.test.ts`.
- Docs: usage docs live in `apps/docs` (how to use what's built); design rationale stays in the notes share. The API reference is generated from JSDoc, so document public API in the code.
- Secrets: never hardcoded. Env vars locally (`.env` is gitignored), Docker secrets in deployment.
- Git: conventional commits (`feat:`, `fix:`, `chore:`). Don't push without asking.

## Commands

```
pnpm build          # tsc -b (same as typecheck)
pnpm typecheck      # tsc -b over project references; emits dist/
pnpm lint           # ESLint (typescript-eslint strict, type-checked)
pnpm format         # Prettier write; format:check in CI
pnpm test           # vitest, all workspace projects
pnpm docs           # docs site dev server (apps/docs); pnpm docs:build fails on broken links
```

Integration suites (Docker, real Valkey and Vikunja): `./infra/dev/run-integration.sh`; CI workflow `integration.yml`. The `integration`, `docs` and `image` workflows run only when their sources change (`paths:` filters); `ci.yml`'s `check` runs on every change.

New workspace packages: add a `tsconfig.json` extending `../../tsconfig.base.json`, add it to the root `tsconfig.json` references, and add a `vitest.config.ts` with `defineProject`.
