---
title: Running a worker
description: The worker app, startOrrery, the environment reference, routes, startup and shutdown behaviour.
---

A worker is a process that serves one or more modules. Each selected module gets its own HTTP server on its own port (nothing is shared between modules). One image lists every module it can run; `ORRERY_MODULES` picks which of them start.

## The worker app

`apps/worker` is the deployable. It lists the available module manifests and hands them to the kit:

```ts
// apps/worker/src/modules.ts
import type { ModuleManifest } from '@mahasamuha/orrery-kit';
import { tasksModule } from '@mahasamuha/orrery-module-tasks';

export const available: readonly ModuleManifest[] = [tasksModule];
```

```ts
// apps/worker/src/main.ts
import { startOrrery } from '@mahasamuha/orrery-kit';
import { available } from './modules.js';

try {
  await startOrrery({ available });
} catch (err) {
  console.error(err); // the whole error, cause chain included
  process.exitCode = 1;
}
```

`startOrrery` installs its own `SIGTERM` and `SIGINT` handling. A startup failure (configuration problems, Valkey unreachable) rejects; the entrypoint reports it and exits non-zero. Build with `pnpm build` and run with `pnpm --filter @mahasamuha/orrery-worker start` (`node dist/main.js`).

A new module goes into `available`; it never starts a process itself. See [Writing a module](/orrery/guide/modules/).

### StartOptions

Only `available` is required. The rest exist mainly for tests or special deployments; see [`StartOptions`](/orrery/api/mahasamuha/orrery-kit/interfaces/startoptions/) for the full list.

| Option                                                     | Default                                                        | Use                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `available`                                                | required                                                       | Manifests this image can run. Module names must be unique.                                      |
| `env`                                                      | `process.env`                                                  | Where configuration is read from. (`MCP_TRANSPORT` is always read from the real environment.)   |
| `logger`                                                   | pino logger at `ORRERY_LOG_LEVEL`                              | Replace the logger.                                                                             |
| `drainMs`, `stopTimeoutMs`                                 | `ORRERY_SHUTDOWN_DRAIN_MS`, `ORRERY_SHUTDOWN_TIMEOUT_MS`       | Shutdown timings; same constraints as the variables.                                            |
| `installSignalHandlers`                                    | `true`                                                         | Turn off signal handling when you manage the process yourself.                                  |
| `onFatal`                                                  | log, `stop()`, `process.exitCode = 1`                          | Called once when a module's Valkey connection is lost permanently after startup.                |
| `credentialStoreFor`, `linkIssuerFor`, `workerRegistryFor` | Valkey-backed when `ORRERY_VALKEY_URL` is set, stubs otherwise | Swap the ports per module (tests).                                                              |
| `linkStoreFor`, `linkVerifierFor`, `asterismClientFor`     | Valkey link store, asterism-verify, Asterism OAuth client      | Swap the linking collaborators (tests). Setting `linkStoreFor` turns linking on without Valkey. |
| `authFor`, `openPorts`, `exit`                             | real auth, `openModulePorts`, `process.exit`                   | Test seams.                                                                                     |

`startOrrery` resolves to a `RunningOrrery` with `modules` (name, URL, registration) and an idempotent `stop()`.

## Environment

Per-module variables use the prefix `ORRERY_<NAME>__`: the module name uppercased with `-` replaced by `_`, then a double underscore. Module `my-mod` reads `ORRERY_MY_MOD__PORT`.

The `__` separates the module name from the key. Module names can't produce `__` (they allow no `--` and no trailing `-`), keys can't contain it, and no process-wide variable contains it. So two modules never share a variable, even when one name extends another (`a` and `a-b`), and a module named `link` reads `ORRERY_LINK__CLIENT_ID`, never a process-wide variable.

Process-wide:

| Variable                     | Required | Default                     | Notes                                                                                                                                                                                                |
| ---------------------------- | -------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_MODULES`             | yes      | -                           | Comma-separated module names to run; each must be in the image's `available` list, no duplicates.                                                                                                    |
| `ORRERY_ASTERISM_ISSUER`     | yes      | -                           | Absolute URL; `https` only, except `localhost`, `127.0.0.1` and `[::1]` may use `http`.                                                                                                              |
| `ORRERY_LOG_LEVEL`           | no       | `info`                      | `debug`, `info`, `warn` or `error`.                                                                                                                                                                  |
| `ORRERY_VALKEY_URL`          | no       | unset                       | `redis://` or `rediss://`, no credentials in the URL. Unset means stub credential store and registry (logs a warning). When set, every module needs its Valkey variables below.                      |
| `ORRERY_WORKER_ID`           | no       | `<hostname>-<pid>-<random>` | Must match `[A-Za-z0-9._-]{1,128}`.                                                                                                                                                                  |
| `ORRERY_ADVERTISE_HOST`      | no       | OS hostname                 | Registered worker URL is `http://<advertise host>:<module port>`.                                                                                                                                    |
| `ORRERY_SHUTDOWN_DRAIN_MS`   | no       | `3000`                      | Wait after deregistering, before aborting in-flight calls, so the router stops sending traffic. Must satisfy 0 <= drain < timeout.                                                                   |
| `ORRERY_SHUTDOWN_TIMEOUT_MS` | no       | `30000`                     | Hard deadline for the whole shutdown; remaining cleanup is abandoned and logged, and a signal-initiated stop then exits the process. At most 2147483647.                                             |
| `ORRERY_LINK_TTL_MS`         | no       | `900000`                    | Lifetime of the link state id carried in a tool error. Integer > 0 and at most 2147483647.                                                                                                           |
| `ORRERY_LINK_FLOW_TTL_MS`    | no       | `600000`                    | Lifetime of each phase of a link flow (identity step, backend step), not of the whole flow. Integer > 0 and at most 2147483647.                                                                      |
| `ORRERY_CONSOLE_URL`         | no       | unset                       | Origin of the Orrery console, for example `https://console.example.com`. Setting it turns on the [account API](/orrery/guide/account/) and needs `ORRERY_VALKEY_URL`. Unset means no account routes. |
| `MCP_TRANSPORT`              | no       | unset                       | Read from the real process environment by fastmcp. Must be unset or `http`; anything else aborts startup.                                                                                            |

Per module:

| Variable                              | Required                 | Default                  | Notes                                                                                                                                                                     |
| ------------------------------------- | ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_<NAME>__PORT`                 | yes                      | -                        | Integer 1-65535; must be unique across modules.                                                                                                                           |
| `ORRERY_<NAME>__HOST`                 | no                       | `0.0.0.0`                | Bind address.                                                                                                                                                             |
| `ORRERY_<NAME>__PUBLIC_URL`           | yes                      | -                        | Absolute http(s) origin clients use; no path, query or fragment. Its hostname is the only Host and Origin the server accepts. The hostname must be unique across modules. |
| `ORRERY_<NAME>__MCP_PATH`             | no                       | `/mcp`                   | Must start with `/`.                                                                                                                                                      |
| `ORRERY_<NAME>__AUDIENCE`             | no                       | `<PUBLIC_URL><MCP_PATH>` | Token audience; must be unique across modules.                                                                                                                            |
| `ORRERY_<NAME>__VALKEY_USER`          | with `ORRERY_VALKEY_URL` | -                        | Valkey ACL user for this module.                                                                                                                                          |
| `ORRERY_<NAME>__VALKEY_PASSWORD_FILE` | with `ORRERY_VALKEY_URL` | -                        | Path to the password file (Docker secret). Exclusive with `..._VALKEY_PASSWORD`.                                                                                          |
| `ORRERY_<NAME>__VALKEY_PASSWORD`      | alternative to the file  | -                        | Inline password; local development only. Must not be blank.                                                                                                               |
| `ORRERY_<NAME>__SEAL_KEY_FILE`        | with `ORRERY_VALKEY_URL` | -                        | Path to the module's X25519 private seal key (see [`orrery-keygen`](#orrery-keygen)).                                                                                     |

Modules add their own `ORRERY_<NAME>__<key>` variables through [`configure`](/orrery/guide/settings/); the tasks module's are listed on [its page](/orrery/modules/tasks/). Every problem in the kit's own variables is reported at once in one `ConfigError`. Variables that nothing reads (a mistyped `ORRERY_VALKEY_URI`, an `ORRERY_<NAME>__*` key a module does not declare) are logged as warnings at startup with a closest-name suggestion; they never fail startup. See [Unknown variables](/orrery/guide/settings/#unknown-variables).

## Routes

Each module server listens on its own port. Behind that port, the kit runs fastmcp on `127.0.0.1` with a random port and puts a thin front listener on the configured `HOST`/`PORT`. The front passes every request through unchanged except the metadata response below. fastmcp's own startup line therefore shows a `127.0.0.1` address that isn't reachable from outside the container; that's expected. If the front can't reach fastmcp it answers `502` with `{"error":"upstream unavailable"}` and logs `front: upstream request failed`.

- `<MCP_PATH>` (default `/mcp`): MCP over stateless HTTP. A bearer token is required, and `Host` and `Origin` must match the public hostname. The Origin check is hostname-only (fastmcp), so an Origin on a different port of the same host passes it; the bearer token is still required.
- `/health`: liveness probe, no auth.
- `/link`, `/link/start`, `/link/client.json`, `/link/callback/identity`, `/link/callback/backend`, `/link/hook`: account linking, see [Linking accounts](/orrery/guide/linking/). `/link/client.json` is the link client's metadata document; `/link/hook` is where Asterism sends the browser after consent (see [The link hook](/orrery/guide/linking/#the-link-hook)). Only `GET /link` answers `501` when linking is not configured (no Valkey and no test store); the other `/link` paths return `404` then.
- `/account/link` (GET) and `/account/link/revoke` (POST): the account API the Orrery console calls to show and remove a user's link. Present only when `ORRERY_CONSOLE_URL` is set; see [Account API](/orrery/guide/account/).
- RFC 9728 protected-resource metadata: served by fastmcp (module scope names in `scopes_supported`, followed by `offline_access` so clients that request exactly the listed scopes get a refresh token from Asterism). The kit's front listener adds `asterism_scopes`, each scope's name and description, which Asterism shows on its consent screen, and `link_url` (`https://<host>/link/hook`) when linking is configured and the module implements `startLink`. If the response can't be enriched safely (not a JSON object, encoded, larger than 64 KiB, or already carrying one of these members), it is passed through unchanged and the worker logs `front: metadata response passed through without enrichment` with a `reason`.

## Startup order

`startOrrery` fails closed: any step that fails stops startup, rolls back what was opened, and rejects.

1. Read each manifest's module name; duplicate names are rejected.
2. Parse and validate the kit's own configuration from `env`. All problems are reported together in one `ConfigError`; the retired `ORRERY_LINK_CLIENT_ID` is one of them while it is set. Then warn about unknown `ORRERY_*` variables: names the kit does not read, and `ORRERY_<X>__*` where `<X>` is not a module in the image (available but unselected modules are not flagged).
3. Check `MCP_TRANSPORT`.
4. Load the selected manifests (validates tools, scopes and linking hooks). Every broken manifest is reported at once.
5. Validate each module's [settings](/orrery/guide/settings/) (per-key schemas, then rules), then run its `configure(settings)` if that passed. Every setting problem, across modules, is reported in one `ConfigError`. Module-level unknown-variable warnings are logged here.
6. Resolve the worker id, then install the signal handlers (before any Valkey connection, so a `SIGTERM` during startup rolls back).
7. Open every module's Valkey connection and build its server. If one fails, the connections already opened are closed.
8. For each module in turn: start listening, then register the worker. The log line `module started` follows.

A signal during startup aborts it at the next step boundary (rollback, then `startOrrery` rejects and the exit code is 143 for `SIGTERM`, 130 for `SIGINT`). A second signal during startup exits immediately.

If a module's Valkey connection is lost permanently after startup, the worker logs it, stops, and exits with code 1 (unless `onFatal` overrides this).

## Shutdown and timeouts

Shutdown runs in order:

1. Deregister every module from the router.
2. Wait the drain period.
3. Abort in-flight tool calls (`ctx.signal`).
4. Close the servers.
5. Close Valkey.

The whole sequence is bounded by `ORRERY_SHUTDOWN_TIMEOUT_MS`; when it elapses, a signal-initiated stop (`SIGINT` or `SIGTERM`) exits the process. The constraint is `0 <= ORRERY_SHUTDOWN_DRAIN_MS < ORRERY_SHUTDOWN_TIMEOUT_MS <= 2147483647`. A call cancelled by shutdown is rendered as a retryable-maybe "service is restarting" error. Calling `stop()` yourself resolves even after the deadline, possibly with sockets still open, so exit the process afterwards.

Tool timeouts: a tool without `timeout` gets 30 s (`DEFAULT_TOOL_TIMEOUT_MS`); a declared timeout must be a positive integer of at most 2147483647 ms (2^31-1, the `setTimeout` limit). The timer also covers credential lookup and backend construction. Valkey commands (get, set, getdel, del, ping) time out after 2 s by default.

## orrery-keygen

The kit installs an `orrery-keygen` bin. It prints an X25519 seal private key (base64) on stdout and the public key fingerprint and public key on stderr. Set a umask so the key file is never group or world readable:

```sh
(umask 077; orrery-keygen > tasks.seal.key)
```

Point `ORRERY_<NAME>__SEAL_KEY_FILE` at the file (a Docker secret in deployment). Credentials are sealed to the public key before they reach Valkey.

## Valkey and Traefik

With `ORRERY_VALKEY_URL` set, each module connects as its own Valkey ACL user and uses it for three things:

- Sealed credentials, under `<module>:cred:*`.
- Link states and flows, under `<module>:link:*` and `<module>:linkflow:*` (this needs `+getdel`).
- Worker registration. After its server is listening, the worker writes `traefik/http/services/<module>/loadbalancer/servers/<workerId>/url` with the value `http://<advertise host>:<port>`. Traefik's Redis provider reads that key. There is no TTL; the key is deleted on shutdown.

The dev stack in `infra/dev` shows a working ACL: a module user is limited to `~tasks:*` and its own `traefik/http/services/tasks/loadbalancer/servers/*` keys, with `+get +set +getdel +del +exists +expire +ping +hello +client|setinfo`. Traefik's own user is read-only. Without `ORRERY_VALKEY_URL` the worker uses a stub credential store and a registry that only logs, which is enough for local development without linking.
