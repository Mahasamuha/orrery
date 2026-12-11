# @mahasamuha/orrery-kit

The SDK behind Orrery workers. A module author extends `OrreryModule` and `OrreryTool`, exports one `defineModule` manifest, and never touches FastMCP. The kit supplies Asterism token verification, scope-filtered tool registration, the error/trace/credential boundary around every tool call, per-module servers, Valkey-backed credential and worker registries, and graceful shutdown. A worker image calls `startOrrery({ available: [...] })`; `ORRERY_MODULES` picks which manifests run. Private for now.

Design: Constellation notes share, `orrery/plans/`.

## Environment

Per-module variables use the prefix `ORRERY_<NAME>_`, where `<NAME>` is the module name uppercased with every non-alphanumeric character (e.g. `-`) replaced by `_`. Example: module `my-mod` reads `ORRERY_MY_MOD_PORT`.

Process-wide:

| Variable                     | Required    | Default                     | Notes                                                                                                                                                                           |
| ---------------------------- | ----------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_MODULES`             | yes         | -                           | Comma-separated module names to run; each must be in the image's `available` list, no duplicates.                                                                               |
| `ORRERY_ASTERISM_ISSUER`     | yes         | -                           | Absolute URL; `https` only, except `localhost`, `127.0.0.1` and `[::1]` may use `http`.                                                                                         |
| `ORRERY_LOG_LEVEL`           | no          | `info`                      | `debug`, `info`, `warn` or `error`.                                                                                                                                             |
| `ORRERY_VALKEY_URL`          | no          | unset                       | `redis://` or `rediss://`, no credentials in the URL. Unset means stub credential store and registry (logs a warning). When set, every module needs its Valkey variables below. |
| `ORRERY_WORKER_ID`           | no          | `<hostname>-<pid>-<random>` | Must match the worker-id pattern in `names.ts`.                                                                                                                                 |
| `ORRERY_ADVERTISE_HOST`      | no          | OS hostname                 | Registered worker URL is `http://<advertise host>:<module port>`.                                                                                                               |
| `ORRERY_SHUTDOWN_DRAIN_MS`   | no          | `3000`                      | Wait after deregistering, before aborting in-flight calls, so the router stops sending traffic. Must satisfy 0 <= drain < timeout.                                              |
| `ORRERY_SHUTDOWN_TIMEOUT_MS` | no          | `30000`                     | Hard deadline for the whole shutdown; remaining cleanup is abandoned and logged, and a signal-initiated stop then exits the process. At most 2147483647.                        |
| `ORRERY_LINK_CLIENT_ID`      | conditional | -                           | Asterism client id of the "Orrery link" client. Required when Valkey is configured and a module has credential tools.                                                           |
| `ORRERY_LINK_TTL_MS`         | no          | `900000`                    | Lifetime of the link state id carried in a tool error. Integer > 0 and at most 2147483647.                                                                                      |
| `ORRERY_LINK_FLOW_TTL_MS`    | no          | `600000`                    | Lifetime of each phase of a link flow (identity step, backend step), not of the whole flow. Integer > 0 and at most 2147483647.                                                 |
| `MCP_TRANSPORT`              | no          | unset                       | Read from the real process environment by fastmcp. Must be unset or `http`; anything else aborts startup.                                                                       |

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

### Module settings

A module that needs its own configuration (e.g. a backend URL) overrides `configure(settings)`. `startOrrery` calls it once per selected module, before any port or Valkey connection is opened:

```ts
override configure(settings: ModuleSettings): void {
  this.baseUrl = settings.require('VIKUNJA_URL'); // ORRERY_TASKS_VIKUNJA_URL for module `tasks`
}
```

- `get(key)` returns the trimmed value or `undefined` (unset or empty); `require(key)` records a config problem when missing. All problems, across all modules, are reported in one `ConfigError`; so is anything `configure` throws.
- Keys match `[A-Z][A-Z0-9_]*`. Kit-owned keys (`PORT`, `HOST`, `PUBLIC_URL`, `MCP_PATH`, `AUDIENCE`, `SEAL_KEY_FILE`, anything starting `VALKEY_`) are rejected with a thrown error.
- In tests pass `settings: { VIKUNJA_URL: '...' }` (keys without the prefix) to `createTestClient` / `createHttpTestServer`; a missing required setting throws `ConfigError`.

## Shutdown and timeouts

Shutdown runs in order: deregister every module from the router, wait the drain period, abort in-flight tool calls (`ctx.signal`), close the servers, close Valkey. The whole sequence is bounded by `ORRERY_SHUTDOWN_TIMEOUT_MS`; when it elapses, a signal-initiated stop (SIGINT/SIGTERM) exits the process. Constraint: `0 <= ORRERY_SHUTDOWN_DRAIN_MS < ORRERY_SHUTDOWN_TIMEOUT_MS <= 2147483647`. A call cancelled by shutdown is rendered as a retryable-maybe "service is restarting" error.

Tool timeouts: a tool without `timeout` gets 30 s (`DEFAULT_TOOL_TIMEOUT_MS`); a declared timeout must be a positive integer of at most 2147483647 ms (2^31-1, the `setTimeout` limit). The timer also covers credential lookup and backend construction. Valkey commands (get/set/getdel/del/ping) time out after 2 s by default.

## Routes

Each module server listens on its own port:

- `<MCP_PATH>` (default `/mcp`): MCP over stateless HTTP. Bearer token required; Host and Origin must match the public hostname. The Origin check is hostname-only (fastmcp), so an Origin on a different port of the same host passes it; the bearer token is still required.
- `/health`: liveness probe, no auth.
- `/link`, `/link/start`, `/link/callback/identity`, `/link/callback/backend`: account linking, see [Linking](#linking). Only `GET /link` answers `501` when linking is not configured (no Valkey and no test store, or no `ORRERY_LINK_CLIENT_ID`); the other `/link` paths return `404` then.
- RFC 9728 protected-resource metadata: served by fastmcp's auth provider (names in `scopes_supported`). The edge app serves the public metadata.

## Linking

Modules whose tools need a per-user backend credential let users link their backend account through the browser. When a tool fails because the user has no credential, the error carries `https://<host>/link?s=<id>`. The flow:

1. `/link?s=<id>` shows an interstitial naming the backend. The user confirms with a POST to `/link/start`, which consumes the state id, sets the `__Host-orrery-link-<module>` cookie and redirects to the Asterism authorize endpoint (PKCE, no scope).
2. `/link/callback/identity` exchanges the code and checks the token's `sub` matches the user the state was issued for, then calls `module.startLink`, which redirects the browser to the backend.
3. `/link/callback/backend` calls `module.completeLink`; the resulting credential is sealed and stored.

A module implements:

- `backendName`: shown on the interstitial ("Link your <backendName> account...").
- `startLink(ctx)`: send the browser to the backend's own flow. It must return to `ctx.callbackUrl`.
- `completeLink(ctx)`: turn the backend callback into a credential. Where the backend exposes it, check the backend account belongs to `ctx.user`; the kit cannot enforce that.
- `revoke(credential, ctx)` (optional): revoke the old credential at the backend. It runs only when a re-link replaces an existing credential (not on removal), gets `ctx.signal` and `ctx.log`, and is bounded by the hook timeout.

Routes: `GET /link`, `POST /link/start`, `GET /link/callback/identity`, `GET /link/callback/backend`.

Deployment requirements:

- Valkey. Without `ORRERY_VALKEY_URL` (and no test store) linking is off: `GET /link` answers `501` and link errors render without a URL. With Valkey but no `ORRERY_LINK_CLIENT_ID`, startup fails if any selected module has a credential tool; otherwise linking is off as above.
- An Asterism static client named "Orrery link": public, PKCE. Its redirect URIs must include each module's `https://<host>/link/callback/identity`; the worker logs the exact URI at startup. Set its id as `ORRERY_LINK_CLIENT_ID`.
- The module's Valkey ACL needs `+getdel` (state ids and flows are consumed atomically).
- Proxy access logs record `/link?s=` and the callback query strings (single-use ids, OAuth codes). Filter query strings on `/link*` where you can.

### Linking details

- Status codes: `410` expired or already-used link; `400` bad request or a cookie/state mismatch; `403` signed in as a different account than the link was issued for; `405` wrong method; `500` with a `ref` for internal errors.
- Flow cookie: `__Host-orrery-link-<module>`, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age` equal to the flow TTL.
- `POST /link/start` rejects a cross-origin `Origin` header (a missing `Origin` is accepted; the `sub` match is the guard) and requires `application/x-www-form-urlencoded`, at most 2048 bytes.
- Every `/link` route returns `400` if `Host` does not match the module's public host.
- A link URL is attached for both a missing credential and a rejected one (`CredentialRejected` leads to re-link).
- A stored credential past `expiresAt` reads as missing and is not revoked on re-link.
- `startLink` redirects must be `http(s)`.
- `GET`/`POST` on the wrong `/link` path returns `405` with `Allow`.
- Backend leg `state`: the kit generates it and passes it as `ctx.state` to `startLink`. The module must send it to the backend as the OAuth `state`; the kit verifies it on `/link/callback/backend`.
- Hooks (`startLink`, `completeLink`, `revoke`) are bounded by a 30 s timeout, exposed as `ctx.signal`.
- `saveScratch` accepts at most 4 KB of JSON. Do not keep long-lived secrets there: flow records are stored unsealed in Valkey for the flow TTL.

Design and threat model: Constellation notes share, `orrery/plans/design.md` → Linking.

## orrery-keygen

Installed as the `orrery-keygen` bin. Prints an X25519 seal private key (base64) on stdout and the public key fingerprint and public key on stderr. Set a umask so the key file is never group or world readable:

```sh
(umask 077; orrery-keygen > tasks.seal.key)
```

## Testing

`@mahasamuha/orrery-kit/testing` (never import it from production code):

- `createTestClient(manifest, opts)`: in-memory client against the real server, boundary and scope filtering. Auth is bypassed; identity comes from `asUser({ sub, scopes, ... })`.
- `createHttpTestServer(manifest, opts)`: real listener on 127.0.0.1 with the real auth path and `createFakeVerifier` standing in for JWKS. Returns `{ url, issue(), callTool(name, args, { token, headers }), request(), close() }`. Use it to test token, scope, Host and Origin handling.
- `createHttpTestServer(manifest, { link })` also serves the `/link` routes against a `FakeLinkStore` (exposed as `server.linkStore`) and a fake `AsterismClient`.
- Fakes: `createFakeVerifier`, `FakeCredentialStore`, `FakeLinkIssuer`, `FakeLinkStore`, `fakeBackend`, `createCapturingLogger`.
