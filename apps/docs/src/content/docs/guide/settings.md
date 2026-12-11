---
title: Module settings
description: Reading module-specific configuration from ORRERY_<NAME>__* environment variables with configure(settings).
---

A module that needs its own configuration (a backend URL, a token lifetime) overrides `configure(settings)` on its `OrreryModule`. The kit calls it once per selected module during startup, before any port is bound or Valkey connection is opened. Read what you need, validate it, and keep it on the instance.

```ts
import { OrreryModule } from '@mahasamuha/orrery-kit';
import type { ModuleSettings } from '@mahasamuha/orrery-kit';

export class MyModule extends OrreryModule {
  readonly name = 'my-module';
  // ...displayName, scopes, createBackendClient

  #baseUrl = '';

  override configure(settings: ModuleSettings): void {
    // Reads ORRERY_MY_MODULE__BACKEND_URL.
    this.#baseUrl = settings.require('BACKEND_URL');
  }
}
```

Keys are given without the prefix. The kit prepends `ORRERY_<NAME>__`, where `<NAME>` comes from the module's `name` property (not the class name), uppercased with `-` replaced by `_`. The double underscore separates the module name from the key, so no two modules can read the same variable ([why](/orrery/guide/running/#environment)):

| Module `name` | Prefix               | `require('BACKEND_URL')` reads  |
| ------------- | -------------------- | ------------------------------- |
| `tasks`       | `ORRERY_TASKS__`     | `ORRERY_TASKS__BACKEND_URL`     |
| `my-module`   | `ORRERY_MY_MODULE__` | `ORRERY_MY_MODULE__BACKEND_URL` |

## get and require

| Call                              | Returns                            | When the value is unset or empty                  |
| --------------------------------- | ---------------------------------- | ------------------------------------------------- |
| `get(key)`                        | The trimmed value.                 | `undefined`.                                      |
| `get(key, defaultValue)`          | The trimmed value.                 | `defaultValue`.                                   |
| `require(key)`                    | The trimmed value.                 | Throws a `ConfigError` naming the variable.       |
| `require(key, { collect: true })` | The trimmed value, or `undefined`. | Records a config problem and returns `undefined`. |

- Values are trimmed. A value that is empty or only whitespace counts as unset.
- `require(key)` throws `ConfigError(['ORRERY_<NAME>__<key> is required by module <name>'])`. Thrown from `configure`, that stops it and is reported as a config problem, so the first missing value is the one you see. Most modules need nothing more.
- To report several problems in one pass, call `require(key, { collect: true })` instead. It records the same problem and returns `undefined` so `configure` can keep going; finish with `throw new ConfigError(problems)` (below). Skip parsing a value that came back `undefined`: its problem is already recorded.
- Problem messages name the variable, never its value. Keep that property in your own messages: a setting can be a secret.

## Key rules

- A key must match `[A-Z][A-Z0-9]*(_[A-Z0-9]+)*`: uppercase words joined by single `_`. No `__` (that's the name/key separator), and no leading or trailing `_`.
- The kit reads some per-module variables itself. These keys are reserved: `PORT`, `HOST`, `PUBLIC_URL`, `MCP_PATH`, `AUDIENCE`, `SEAL_KEY_FILE`, and anything starting with `VALKEY_`.
- `get` and `require` throw a plain `Error` for an invalid or reserved key. That is a programming error in the module, not a deployment problem. It is reported like any other throw from `configure` (below).

## How problems are reported

`startOrrery` runs `configure` for every selected module and collects the outcome before deciding anything:

- Problems recorded by `require(key, { collect: true })` are kept.
- A [`ConfigError`](/orrery/api/mahasamuha/orrery-kit/classes/configerror/) thrown from `configure` (by `require`, or by you) contributes its `problems` as they are, with no prefix.
- Any other throw becomes one problem, `module <name>: configure failed: <message>`. The first such thrown value across all modules is kept as the `cause` of the resulting error.
- If any problem was recorded, startup rejects with a single `ConfigError` whose `problems` array lists them all, across all modules.

This happens after the kit's own configuration (ports, public URLs, Valkey, timeouts) has validated and every selected manifest has loaded. If the kit's own variables are wrong, you see those problems first and never reach `configure`. See [Running a worker](/orrery/guide/running/#startup-order) for the full order.

## Reporting several invalid values at once

A plain `require` stops `configure` at the first missing value, but an operator fixing a deployment wants every wrong value in one pass. The tasks module collects the required values with `{ collect: true }`, records a problem from each failing parser, and throws one `ConfigError` at the end; each problem is reported as its own entry:

```ts
import { ConfigError } from '@mahasamuha/orrery-kit';

override configure(settings: ModuleSettings): void {
  const rawUrl = settings.require('VIKUNJA_URL', { collect: true });
  const ttlRaw = settings.get('TOKEN_TTL_DAYS');
  const problems: string[] = [];

  // Run a parser; on failure record its message and return a fallback.
  const attempt = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
      return fallback;
    }
  };

  const ttlDays = attempt(() => parseTtlDays(ttlRaw), 90);
  // A missing URL was already recorded by require(); skip parsing.
  const baseUrl = rawUrl === undefined ? undefined : attempt(() => parseBaseUrl(rawUrl), '');

  if (problems.length > 0) throw new ConfigError(problems);
  // Missing required values are recorded problems, reported even when configure returns.
  if (baseUrl === undefined) return;

  this.#baseUrl = baseUrl;
  this.#ttlDays = ttlDays;
}
```

Do not `return` early on the first bad value, and do not assign fields before the final check: a half-configured module should never be left behind. Collected problems are reported even if `configure` returns normally, so returning without assigning is safe.

## Testing settings

Pass `settings` (keys without the prefix) to [`createTestClient`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createtestclient/) or [`createHttpTestServer`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createhttptestserver/). The harness runs the same `configure` path as `startOrrery`, so a missing required setting or a throw from `configure` raises `ConfigError`. `createTestClient` throws synchronously; `createHttpTestServer` rejects.

```ts
import { ConfigError } from '@mahasamuha/orrery-kit';
import { createTestClient } from '@mahasamuha/orrery-kit/testing';

const client = createTestClient(manifest, {
  settings: { VIKUNJA_URL: 'https://vk.example.com', VIKUNJA_OIDC_PROVIDER: 'authentik' },
});

// A missing required setting:
try {
  createTestClient(manifest, { settings: {} });
} catch (err) {
  if (err instanceof ConfigError) console.log(err.problems);
  // ['ORRERY_TASKS__VIKUNJA_URL is required by module tasks', ...]
}
```

To exercise `configure` without building a server, call [`createModuleSettings`](/orrery/api/mahasamuha/orrery-kit/functions/createmodulesettings/) with a lookup over a plain object and read the recorded `problems`; the tasks tests do this. See [Testing](/orrery/guide/testing/).
