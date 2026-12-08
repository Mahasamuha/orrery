# @mahasamuha/orrery-kit

The SDK behind Orrery workers. A module author extends `OrreryModule` and `OrreryTool`, exports one `defineModule` manifest, and never touches FastMCP. The kit supplies Asterism token verification, scope-filtered tool registration, the error/trace/credential boundary around every tool call, per-module servers, Valkey-backed credential and worker registries, and graceful shutdown. A worker image calls `startOrrery({ available: [...] })`; `ORRERY_MODULES` picks which manifests run. Private for now.

Design: Constellation notes share, `orrery/plans/`.

## Environment

Per-module variables use the prefix `ORRERY_<NAME>_`, where `<NAME>` is the module name uppercased with every non-alphanumeric character (e.g. `-`) replaced by `_`. Example: module `my-mod` reads `ORRERY_MY_MOD_PORT`.

Process-wide:

| Variable                     | Required | Default                     | Notes                                                                                                                                                                           |
| ---------------------------- | -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_MODULES`             | yes      | -                           | Comma-separated module names to run; each must be in the image's `available` list, no duplicates.                                                                               |
| `ORRERY_ASTERISM_ISSUER`     | yes      | -                           | Absolute URL; `https` only, except `localhost`, `127.0.0.1` and `[::1]` may use `http`.                                                                                         |
| `ORRERY_LOG_LEVEL`           | no       | `info`                      | `debug`, `info`, `warn` or `error`.                                                                                                                                             |
| `ORRERY_VALKEY_URL`          | no       | unset                       | `redis://` or `rediss://`, no credentials in the URL. Unset means stub credential store and registry (logs a warning). When set, every module needs its Valkey variables below. |
| `ORRERY_WORKER_ID`           | no       | `<hostname>-<pid>-<random>` | Must match the worker-id pattern in `names.ts`.                                                                                                                                 |
| `ORRERY_ADVERTISE_HOST`      | no       | OS hostname                 | Registered worker URL is `http://<advertise host>:<module port>`.                                                                                                               |
| `ORRERY_SHUTDOWN_DRAIN_MS`   | no       | `3000`                      | Wait after deregistering, before aborting in-flight calls, so the router stops sending traffic. Must satisfy 0 <= drain < timeout.                                              |
| `ORRERY_SHUTDOWN_TIMEOUT_MS` | no       | `30000`                     | Hard deadline for the whole shutdown; remaining cleanup is abandoned and logged, and a signal-initiated stop then exits the process. At most 2147483647.                        |
| `MCP_TRANSPORT`              | no       | unset                       | Read from the real process environment by fastmcp. Must be unset or `http`; anything else aborts startup.                                                                       |

Per module:

| Variable                             | Required                 | Default                  | Notes                                                                                                                                                                     |
| ------------------------------------ | ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_<NAME>_PORT`                 | yes                      | -                        | Integer 1-65535; must be unique across modules.                                                                                                                           |
| `ORRERY_<NAME>_HOST`                 | no                       | `0.0.0.0`                | Bind address.                                                                                                                                                             |
| `ORRERY_<NAME>_PUBLIC_URL`           | yes                      | -                        | Absolute http(s) origin clients use; no path, query or fragment. Its hostname is the only Host and Origin the server accepts. The hostname must be unique across modules. |
| `ORRERY_<NAME>_MCP_PATH`             | no                       | `/mcp`                   | Must start with `/`.                                                                                                                                                      |
| `ORRERY_<NAME>_AUDIENCE`             | no                       | `<PUBLIC_URL><MCP_PATH>` | Token audience; must be unique across modules.                                                                                                                            |
| `ORRERY_<NAME>_VALKEY_USER`          | with `ORRERY_VALKEY_URL` | -                        | Valkey ACL user for this module.                                                                                                                                          |
| `ORRERY_<NAME>_VALKEY_PASSWORD_FILE` | with `ORRERY_VALKEY_URL` | -                        | Path to the password file (Docker secret). Exclusive with `..._VALKEY_PASSWORD`.                                                                                          |
| `ORRERY_<NAME>_VALKEY_PASSWORD`      | alternative to the file  | -                        | Inline password; local development only. Must not be blank.                                                                                                               |
| `ORRERY_<NAME>_SEAL_KEY_FILE`        | with `ORRERY_VALKEY_URL` | -                        | Path to the module's X25519 private seal key (see `orrery-keygen`).                                                                                                       |

## Shutdown and timeouts

Shutdown runs in order: deregister every module from the router, wait the drain period, abort in-flight tool calls (`ctx.signal`), close the servers, close Valkey. The whole sequence is bounded by `ORRERY_SHUTDOWN_TIMEOUT_MS`; when it elapses, a signal-initiated stop (SIGINT/SIGTERM) exits the process. Constraint: `0 <= ORRERY_SHUTDOWN_DRAIN_MS < ORRERY_SHUTDOWN_TIMEOUT_MS <= 2147483647`. A call cancelled by shutdown is rendered as a retryable-maybe "service is restarting" error.

Tool timeouts: a tool without `timeout` gets 30 s (`DEFAULT_TOOL_TIMEOUT_MS`); a declared timeout must be a positive integer of at most 2147483647 ms (2^31-1, the `setTimeout` limit). The timer also covers credential lookup and backend construction. Valkey commands (get/set/del/ping) time out after 2 s by default.

## Routes

Each module server listens on its own port:

- `<MCP_PATH>` (default `/mcp`): MCP over stateless HTTP. Bearer token required; Host and Origin must match the public hostname. The Origin check is hostname-only (fastmcp), so an Origin on a different port of the same host passes it; the bearer token is still required.
- `/health`: liveness probe, no auth.
- `/link`: `501` stub until linking is built.
- RFC 9728 protected-resource metadata: served by fastmcp's auth provider (names in `scopes_supported`). The edge app serves the public metadata.

## orrery-keygen

Installed as the `orrery-keygen` bin. Prints an X25519 seal private key (base64) on stdout and the public key fingerprint and public key on stderr. Set a umask so the key file is never group or world readable:

```sh
(umask 077; orrery-keygen > tasks.seal.key)
```

## Testing

`@mahasamuha/orrery-kit/testing` (never import it from production code):

- `createTestClient(manifest, opts)`: in-memory client against the real server, boundary and scope filtering. Auth is bypassed; identity comes from `asUser({ sub, scopes, ... })`.
- `createHttpTestServer(manifest, opts)`: real listener on 127.0.0.1 with the real auth path and `createFakeVerifier` standing in for JWKS. Returns `{ url, issue(), callTool(name, args, { token, headers }), request(), close() }`. Use it to test token, scope, Host and Origin handling.
- Fakes: `createFakeVerifier`, `FakeCredentialStore`, `FakeLinkStateSigner`, `fakeBackend`, `createCapturingLogger`.
