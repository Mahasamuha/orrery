# Orrery

An MCP (Model Context Protocol) coordinator. Orrery fronts backends such as Vikunja as **modules**, each served as its own MCP endpoint behind [Asterism](https://github.com/Mahasamuha/asterism-proxy), the OAuth 2.1 authorization server. Users link their own backend account once; tools then act with that user's credential.

```
client -> Nginx Proxy Manager (TLS) -> Traefik -> worker (one port per module)
                                          ^
                              Valkey: routes, worker registrations, sealed credentials
```

## Documentation

https://mahasamuha.github.io/orrery/

- **Deploying:** [guide/deploying](https://mahasamuha.github.io/orrery/guide/deploying/) walks through the production stack in [`infra/deploy/`](infra/deploy) (Valkey, Traefik and a worker behind Nginx Proxy Manager), including OIDC, Asterism approval and troubleshooting. [`infra/deploy/README.md`](infra/deploy/README.md) has the short version.
- **Running a worker:** [guide/running](https://mahasamuha.github.io/orrery/guide/running/), with the environment reference.
- **Writing a module:** [guide/modules](https://mahasamuha.github.io/orrery/guide/modules/), then tools, settings, linking, errors and testing.
- **API reference:** generated from `@mahasamuha/orrery-kit`'s JSDoc.

## Layout

| Path                  | What it is                                                                                                        |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `apps/worker`         | The deployable worker, published as `mahasamuha/orrery-worker` on Docker Hub. `ORRERY_MODULES` selects which run. |
| `apps/docs`           | The docs site (Astro Starlight and TypeDoc).                                                                      |
| `packages/orrery-kit` | [`@mahasamuha/orrery-kit`](packages/orrery-kit), the SDK modules are written against. Private for now.            |
| `modules/tasks`       | [The Vikunja module](modules/tasks), and the reference example for writing one.                                   |
| `infra/deploy`        | [The production compose stack](infra/deploy).                                                                     |
| `infra/dev`           | The dev Valkey, Traefik and Vikunja stack used by the integration tests.                                          |

## Development

Requirements: Node 24+ and pnpm 10.

```sh
pnpm install
pnpm build          # tsc -b
pnpm lint
pnpm test           # vitest; integration suites skip themselves
./infra/dev/run-integration.sh   # integration suites against real Valkey and Vikunja
pnpm docs           # docs site on a local dev server
```

See [guide/testing](https://mahasamuha.github.io/orrery/guide/testing/) for the test harness and the integration suites.
