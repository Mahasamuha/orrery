---
title: Testing
description: The @mahasamuha/orrery-kit/testing harness, unit-test patterns for tools and backend clients, and the integration suite.
---

`@mahasamuha/orrery-kit/testing` is a subpath export with an in-memory client, an HTTP test server with the real auth path, and fakes for the ports a module touches. The full signatures are in the [API reference](/orrery/api/mahasamuha/orrery-kit/testing/).

Production code never imports it. ESLint enforces this with `no-restricted-imports` for every file except `*.test.ts` and files under a `testing/` directory (the tasks module keeps shared test helpers in `src/tools/testing/`).

## createTestClient

[`createTestClient(manifest, opts)`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createtestclient/) builds the real module server (boundary wrapper, middleware, scope filtering) and drives it in memory through `server.fetch()`, without opening a port. Authentication is bypassed: the identity comes from the options, not from a token.

```ts
import { createTestClient, FakeCredentialStore } from '@mahasamuha/orrery-kit/testing';

const credentials = new FakeCredentialStore();
credentials.seed('alice', { secret: 'tk_alice' });

const client = createTestClient(manifest, {
  settings: { VIKUNJA_URL: 'https://vk.example.com' },
  credentials,
  user: { sub: 'alice', scopes: ['tasks.read'] },
});

const outcome = await client.callTool('list_projects', {});
if (outcome.kind === 'result') console.log(outcome.isError, outcome.text);
await client.close();
```

| Option        | Default                                                                 | Notes                                                                                                                                                                                                                                                                                                                                               |
| ------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings`    | `{}`                                                                    | The module's settings, keys without the `ORRERY_<NAME>__` prefix. Runs the same path as startup: every key's schema, the module's rules, then `configure`. Any problem raises `ConfigError`. Unknown-variable warnings (typos) go to the logger, so `client.logs.entries` has them at level `warn`. See [Module settings](/orrery/guide/settings/). |
| `credentials` | a new `FakeCredentialStore`                                             | Seed it to act as a linked user. An unseeded user gets the link-required error.                                                                                                                                                                                                                                                                     |
| `user`        | `{ sub: 'test-user', scopes: <every scope the module declares> }`       | Also takes `clientId` and `claims`.                                                                                                                                                                                                                                                                                                                 |
| `linkIssuer`  | a new `FakeLinkIssuer`                                                  | Issues deterministic URLs for link-required errors.                                                                                                                                                                                                                                                                                                 |
| `logger`      | the capturing logger                                                    | When omitted, module logs go to `client.logs`.                                                                                                                                                                                                                                                                                                      |
| `config`      | `port: 0`, host `127.0.0.1`, public URL `http://localhost`, path `/mcp` | Overrides on the runtime config.                                                                                                                                                                                                                                                                                                                    |

The client exposes:

- `callTool(name, args)` returning a `ToolOutcome`: either `{ kind: 'result', isError, text, structuredContent, raw }` or `{ kind: 'protocol-error', code, message, raw }`. A tool failure rendered by the kit is a `result` with `isError: true`.
- `listTools()`: only the tools visible to the current user, as a real client would see them after scope filtering.
- `module`: the module instance, configured through the real settings path and typed as your module class. Use it to unit-test module methods (`startLink`, `completeLink`, `createBackendClient`) against kit-validated settings, e.g. `createTestClient(manifest, { settings }).module.createBackendClient(credential, user)`.
- `asUser({ sub, scopes?, clientId?, claims? })`: the same server and stores under a different identity. Closing either client closes the shared server.
- `credentials`, `linkIssuer`, `logs`: the stores in use and the capturing logger.
- `close()`.

## createHttpTestServer

[`createHttpTestServer(manifest, opts)`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createhttptestserver/) starts a real listener on `127.0.0.1` behind the real auth path: `createAsterismAuth`, bearer handling, scope checks, and the Host and Origin guards. Only the JWKS-backed verifier is replaced, by a [`createFakeVerifier`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createfakeverifier/) that enforces the module's audience and issuer. Use it to test token, scope, Host and Origin handling; use `createTestClient` otherwise.

```ts
import { createHttpTestServer } from '@mahasamuha/orrery-kit/testing';

const server = await createHttpTestServer(manifest, { settings });
const token = server.issue({ sub: 'alice', scopes: ['tasks.read'] });

const ok = await server.callTool('list_projects', {}, { token });
const noToken = await server.callTool('list_projects', {});
const badHost = await server.request({ path: '/health', headers: { host: 'evil.test' } });
await server.close();
```

The returned server has `url`, `port`, `publicHost`, `verifier`, `credentials`, `linkIssuer`, `linkStore`, `logs`, and:

- `issue({ sub, scopes?, clientId?, claims?, expiresInSeconds?, actor?, audience?, issuer? })`: a token for the module's audience and issuer. Pass `audience` or `issuer` to mint a wrong one, or `actor` for a delegated token (see below).
- `callTool(name, args, { token, headers })`: returns the HTTP response plus `outcome` (the parsed `ToolOutcome`, `undefined` when the body is not JSON-RPC, as for a 401 or 403).
- `request({ method, path, headers, body })`: a raw request. The `Host` header defaults to the public hostname (the test URL is `127.0.0.1`), and you can override `host` and `origin`.
- `close()`.

The default public URL is `https://orrery.test`; override it with `config.publicUrl`. Other options: `credentials`, `linkIssuer`, `logger`, `settings`, `issuer` (default `https://asterism.test`), `config`, `account`.

### Linking in HTTP tests

With `link: { asterism, store? }` the server also serves the `/link` routes against a [`FakeLinkStore`](/orrery/api/mahasamuha/orrery-kit/testing/classes/fakelinkstore/) (exposed as `server.linkStore`) and your fake `AsterismClient`. Without `link`, `GET /link` answers `501`. The identity token is checked by the harness's fake verifier, so the fake client's `exchangeCode` can return `server.issue({ sub })`:

```ts
import type { AsterismClient } from '@mahasamuha/orrery-kit';

const ref: { server?: HttpTestServer } = {};
const asterism: AsterismClient = {
  authorizeUrl: (p) => Promise.resolve(`https://asterism.test/authorize?state=${p.state}`),
  exchangeCode: () => Promise.resolve(ref.server!.issue({ sub: 'alice' })),
};
const server = await createHttpTestServer(manifest, { settings, link: { asterism } });
ref.server = server;
```

With linking on, link-required errors carry real `/link?s=<id>` URLs over the same store. Drive the flow with `server.request` (set `host`, `cookie` and `content-type` as needed); the kit's own `link-http.test.ts` is the reference.

To exercise the link hook, drive `/link/hook` with the harness's fake verifier (`server.verifier`): `issueLinkState({ sub })` makes a state that `GET /link/hook?state=` accepts, and `confirmLink({ code, state, claims })` registers what Asterism's redeem returns for `GET /link/hook?code=` (send `cookie: ${FAKE_LINK_COOKIE}=1`, as the start leg would have set). Unknown or reused codes fail with a 400, like a real redeem failure. The kit's `link-http.test.ts` has the end-to-end example.

### Account routes in HTTP tests

With `account: { consoleClientId }` the server also serves the `/account` routes for a console whose OAuth client id is `consoleClientId`. Those routes take a delegated token whose `actor` is the console; mint one with `issue({ actor })`. As in production, only the account routes accept a delegated token: `/mcp` and `/link` reject any token that carries an actor.

```ts
const consoleClientId = 'https://console.test/client.json';
const server = await createHttpTestServer(manifest, { settings, account: { consoleClientId } });
const token = server.issue({ sub: 'alice', scopes: ['account'], actor: consoleClientId });

const status = await server.request({
  path: '/account/link',
  headers: { authorization: `Bearer ${token}` },
});
const viaMcp = await server.callTool('list_projects', {}, { token }); // 401: delegated tokens are not valid at /mcp
```

## Fakes

| Fake                       | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FakeCredentialStore`      | Map-backed `CredentialStore`. `seed(sub, credential)` pre-links a user without recording a call; `calls` lists every `get`/`put`/`delete`; `failNextWith(err)` makes the next operation reject.                                                                                                                                                                                                                                                            |
| `FakeLinkIssuer`           | Deterministic `LinkIssuer`: `https://link.test/link?state=fake-<sub>` (base URL is a constructor argument). `issued` lists every URL.                                                                                                                                                                                                                                                                                                                      |
| `FakeLinkStore`            | Map-backed `LinkStore` with the real single-use semantics and a JSON round trip, as in Valkey. `failNextWith`, `stateCount`, `flowCount`, `inspectFlow(id)`, `flowIds()`.                                                                                                                                                                                                                                                                                  |
| `createFakeVerifier(opts)` | In-memory token `Verifier`. `issue`, `revoke(token)`, `failWith(reason)` (next `verify` throws that reason), `verifyCalls`, `withAllowedActors(actors)` (a verifier sharing the same tokens, revocations and call log that accepts those actors instead; this is how the harness gives only the account routes the console as an allowed actor). Approximates the real verifier's outcomes, not its checks (no `nbf`/`iat`/`typ`, accepts an empty `sub`). |
| `fakeBackend<T>(impl)`     | A backend double from a partial implementation. Calls to stubbed methods are recorded in `.calls`; calling an unstubbed method throws `fakeBackend: "<name>" is not stubbed`.                                                                                                                                                                                                                                                                              |
| `createCapturingLogger()`  | An `OrreryLogger` that records entries (`level`, `msg`, `fields` with `child` bindings merged in). `dump()` returns JSON lines, handy for "must not contain X" assertions.                                                                                                                                                                                                                                                                                 |

## Unit-test patterns

Prefer unit tests with mocks, in `*.test.ts` next to the source (vitest). The tasks module shows the three patterns that cover most of a module.

**Tools with fakeBackend.** Build a tool context whose `backend()` returns a `fakeBackend`, call `execute` directly, and assert on `backend.calls` and the output:

```ts
import { fakeBackend } from '@mahasamuha/orrery-kit/testing';
import { expect, it } from 'vitest';

it('fetches one task', async () => {
  const backend = fakeBackend<TaskApi>({ getTask: () => Promise.resolve({ id: 7, title: 'x' }) });
  const signal = new AbortController().signal;
  const ctx = {
    backend: () => Promise.resolve(backend),
    signal,
  } as unknown as ToolContext<TaskApi>;

  const out = await new GetTaskTool().execute({ id: 7 }, ctx);

  expect(backend.calls).toEqual([{ method: 'getTask', args: [7, signal] }]);
  expect(out).toEqual({ task: { id: 7, title: 'x' } });
});
```

The cast is deliberate: a tool only reads the parts of `ToolContext` it uses. Tool input schemas are also tested directly (`tool.input.safeParse(...)`).

**Backend clients with fetch stubs.** Stub the global `fetch` with `vi.fn<typeof fetch>()` via `vi.stubGlobal`, return `new Response(JSON.stringify(body), { status })`, and assert on the URL and headers of `fetchMock.mock.calls`. Call `vi.unstubAllGlobals()` in `afterEach`. Clients that accept an injectable `fetch` are easier still.

**Settings and errors through the real path.** Use `createTestClient(manifest, { settings })` and catch `ConfigError` to assert on `err.problems`, as the tasks `configure` tests do. To test error mapping end to end, seed a credential, stub the backend to fail, and assert on `callTool`'s `text`.

## Integration tests

Files named `*.integration.test.ts` run against real services (Valkey, Vikunja). Each one skips itself unless its URL variable is set, so `pnpm test` stays Docker-free. Set `ORRERY_IT_REQUIRED=1` to turn a missing URL into a failure instead of a skip; CI does.

Run them with:

```sh
./infra/dev/run-integration.sh
```

The script starts its own Docker Compose project (`orrery-it`) with:

- Valkey on host port 16380, with the ACL users generated by `gen-acl.sh`.
- Vikunja on host port 13457; the script waits up to 60 seconds for `/api/v1/info` to return 200.

It then exports the variables below, runs `vitest run integration.test` from the repo root (every `*.integration.test.ts` in the workspace), and removes only its own containers and volumes on exit. It can run beside a live dev stack.

| Variable                                 | Value                      |
| ---------------------------------------- | -------------------------- |
| `ORRERY_IT_VALKEY_URL`                   | `redis://127.0.0.1:16380`  |
| `ORRERY_IT_VALKEY_ADMIN_PASSWORD`        | From the generated `.env`. |
| `ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD`    | From the generated `.env`. |
| `ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD` | From the generated `.env`. |
| `ORRERY_IT_VIKUNJA_URL`                  | `http://127.0.0.1:13457`   |

The kit's `valkey.integration.test.ts` covers the Valkey adapters, ACLs and `startOrrery`; the tasks module's `vikunja.integration.test.ts` covers token minting, least privilege, identity binding and every tool against a real Vikunja. A new integration test should follow their guard pattern: skip when its variable is unset, and throw when `ORRERY_IT_REQUIRED` is `1` and it is.
