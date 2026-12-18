# Orrery

An MCP (Model Context Protocol) coordinator. Orrery serves backends such as Vikunja over MCP as **modules**. Each module is its own MCP server on its own hostname. [Asterism](https://github.com/Mahasamuha/asterism), the OAuth 2.1 authorization server, issues the access tokens. Users link their own backend account once, through a short browser flow. After that, tools act on the backend as that user, and the user's credential is stored sealed.

Modules are written against an SDK, [`@mahasamuha/orrery-kit`](packages/orrery-kit). The kit handles token verification, scope filtering, credential storage, account linking, error handling and the server lifecycle. A module only describes its tools and how to talk to its backend.

Documentation: **https://mahasamuha.github.io/orrery/**

## How it works

```
MCP client --HTTPS--> load balancer / TLS terminator --> Traefik --Host--> worker
                      (*.mcp.<domain>)                     |              |- tasks.mcp.<domain>    --> Vikunja
                                                           |              '- <module>.mcp.<domain> --> ...
                                                           v
                                             Valkey: routes, worker registrations,
                                             sealed credentials, link flows

Asterism (OAuth 2.1 AS): access tokens, aud = exactly one module
```

- **One image, many modules.** The worker image contains every module in this repo, and `ORRERY_MODULES` selects which ones a container runs. Each selected module gets its own HTTP server and port.
- **Routing.** Traefik picks the worker by `Host`, using routes it reads from Valkey. A worker registers itself there once it is listening and deregisters on shutdown.
- **Auth.** A client gets a token from Asterism for one module's audience.
  - The module verifies the token locally against Asterism's JWKS (JSON Web Key Set), and lists only the tools whose scopes the token carries.
  - Module scopes are published in RFC 9728 protected-resource metadata. `offline_access` is listed with them so that clients receive refresh tokens.
- **Linking.** A tool that needs a backend credential fails with a link URL when the user has none.
  - The user opens the link, signs in at Asterism, then signs in at the backend.
  - The module's `startLink` and `completeLink` hooks run the backend-specific steps.
  - The resulting credential is sealed and stored under the user's Asterism `sub`.
- **Errors.** Tool errors are turned into model-safe messages with a reference id. The full cause chain is logged and never reaches the model.

## Features

- **Per-module MCP servers** over stateless HTTP. Every request needs a bearer token and passes `Host` and `Origin` checks.
- **Scope-filtered tools:** a token sees only the tools its scopes cover.
- **Account linking driven by the kit:**
  - single-use link state
  - PKCE (Proof Key for Code Exchange) at Asterism
  - a kit-checked OAuth `state` at the backend
  - an optional check that the backend account belongs to the same person
- **Sealed credentials:** each credential is sealed to the module's X25519 key before it reaches Valkey. Each module connects to Valkey as its own ACL (access control list) user, limited to its own keys.
- **Declarative module settings** from `ORRERY_<MODULE>__*` environment variables. Startup reports every problem in one error, and a mistyped variable name gets a suggestion.
- **Lifecycle:**
  - Startup fails closed and rolls back.
  - Shutdown is graceful: deregister, drain, then abort in-flight calls.
  - Every tool call has a timeout.
- **Test harness** (`@mahasamuha/orrery-kit/testing`): an in-memory client and an HTTP test server that uses real auth.

## Modules

| Module                   | Backend | Tools                                                                                    | Scopes                      |
| ------------------------ | ------- | ---------------------------------------------------------------------------------------- | --------------------------- |
| [`tasks`](modules/tasks) | Vikunja | `list_projects`, `list_tasks`, `get_task`, `create_task`, `update_task`, `complete_task` | `tasks.read`, `tasks.write` |

The tasks module links through Vikunja's own OIDC login. It mints a scoped Vikunja API token for each user, which can read projects and read, create and update tasks, but cannot delete anything. Its settings are on the [tasks module page](https://mahasamuha.github.io/orrery/modules/tasks/).

## Deploying

The production stack in [`infra/deploy/`](infra/deploy) runs Valkey, Traefik and one worker with the `tasks` module. It expects:

- a Docker host that already runs a reverse proxy terminating TLS (the guide uses Nginx Proxy Manager), sharing a Docker network with Traefik;
- Asterism and Vikunja reachable at their public URLs.

```sh
cd infra/deploy
cp .env.example .env     # domain, proxy network and CIDR, Asterism issuer, Vikunja
./setup.sh               # generates secrets/: Valkey passwords, ACL file, the module's seal key
docker compose up -d
./routes.sh tasks        # Traefik router and health check for the module
```

After that:

1. Point a wildcard host for `*.mcp.<domain>` on your reverse proxy at `orrery-traefik:80`.
2. Register the module with Asterism. The link client needs no setup: each module serves its own.

**Back up `secrets/tasks.seal.key`, and store it apart from the Valkey volume.** Every stored credential is sealed to it. If it is lost, every user has to link again.

The [deploying guide](https://mahasamuha.github.io/orrery/guide/deploying/) is the full walkthrough: the OIDC provider setup, Asterism approval, verification and troubleshooting. [`infra/deploy/README.md`](infra/deploy/README.md) has the short version.

The image is `mahasamuha/orrery-worker` on Docker Hub. The `main` tag tracks the main branch; in production, pin a `sha-<short>` tag.

## Running a worker locally

Without `ORRERY_VALKEY_URL`, the worker uses a stub credential store and registry, and logs a warning. That is enough to start modules and call tools that need no credential. Linking is off.

```sh
pnpm install && pnpm build
ORRERY_MODULES=tasks \
ORRERY_ASTERISM_ISSUER=http://localhost:3000 \
ORRERY_TASKS__PORT=8080 \
ORRERY_TASKS__PUBLIC_URL=http://localhost:8080 \
ORRERY_TASKS__VIKUNJA_URL=http://localhost:3456 \
ORRERY_TASKS__VIKUNJA_OIDC_PROVIDER=authentik \
pnpm --filter @mahasamuha/orrery-worker start
```

[Running a worker](https://mahasamuha.github.io/orrery/guide/running/#environment) lists every process-wide and per-module variable.

## Writing a module

A module is a library under `modules/<name>` that exports one manifest. It has three parts:

- **A module class** extending `OrreryModule`: its name, its scopes, and how to build a backend client from a user's credential. Settings, error mapping and link hooks are optional.
- **One class per tool** extending `OrreryTool`: name, description, an input schema (any Standard Schema, such as zod), required scopes, and `execute`.
- **The manifest**, from `defineModule({ module, tools })`.

To run it, add the manifest to `available` in `apps/worker/src/modules.ts`. A module never starts a process itself. Modules depend only on `orrery-kit`, never on each other or on `apps/*`.

The [docs home page](https://mahasamuha.github.io/orrery/) has a complete one-tool example; continue with [Writing a module](https://mahasamuha.github.io/orrery/guide/modules/). `modules/tasks` is the reference implementation.

## Repository layout

| Path                  | What it is                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `apps/worker`         | The deployable worker. It lists the available modules and calls `startOrrery`; the root `Dockerfile` builds it.            |
| `apps/console`        | The optional console: users sign in through Asterism and unlink their module accounts. Built by `apps/console/Dockerfile`. |
| `apps/docs`           | The docs site: Astro Starlight, with an API reference generated from the kit's JSDoc.                                      |
| `packages/orrery-kit` | `@mahasamuha/orrery-kit`, its `/testing` harness, and the `orrery-keygen` bin. Private for now.                            |
| `modules/tasks`       | The Vikunja module.                                                                                                        |
| `infra/deploy`        | The production compose stack, with `setup.sh` and `routes.sh`.                                                             |
| `infra/dev`           | A dev Valkey, Traefik and Vikunja stack, used by the integration suites.                                                   |

## Development

Requirements: Node 24+, pnpm 10, and Docker for the integration suites.

```sh
pnpm install
pnpm build                       # tsc -b over the project references
pnpm lint                        # ESLint, typescript-eslint strict and type-checked
pnpm format:check                # Prettier
pnpm test                        # vitest; integration suites skip themselves
./infra/dev/run-integration.sh   # integration suites against real Valkey and Vikunja
pnpm docs                        # docs site dev server; pnpm docs:build fails on broken links or undocumented API
```

Conventions:

- TypeScript is strict and ESM throughout.
- Tests sit next to the source as `*.test.ts`.
- Public API is documented in JSDoc, which generates the API reference.
- Commits use conventional prefixes: `feat:`, `fix:`, `chore:`, `docs:`.

The [testing guide](https://mahasamuha.github.io/orrery/guide/testing/) covers the harness and the integration suites.

## Status

Early. The kit, the linking flow and the tasks module are built and tested, the worker image is published, and a first production deployment is in progress. Planned next:

- an edge app for RFC 9728 metadata and a "no workers" response;
- an admin UI for routes;
- proxy modules that put existing MCP servers behind Asterism, using token exchange.

`@mahasamuha/orrery-kit` is not yet published to npm.
