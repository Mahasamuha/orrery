---
title: Module settings
description: Declaring and validating module-specific configuration from ORRERY_<NAME>__* environment variables.
---

A module that needs its own configuration (a backend URL, a token lifetime) declares a `settings` spec on its `OrreryModule`: one [Standard Schema](https://standardschema.dev) (zod, for example) per key. At startup the kit reads each key's `ORRERY_<NAME>__<key>` variable, validates it with its schema, runs the module's cross-key rules, and hands the typed result to `configure(settings)` as `settings.values`. Startup is before any port is bound or Valkey connection is opened.

Every key is validated on its own, so a bad value in one key never hides a problem in another: the kit reports everything wrong in one pass.

```ts
import { OrreryModule } from '@mahasamuha/orrery-kit';
import type { ModuleSettings } from '@mahasamuha/orrery-kit';
import { z } from 'zod';

const mySettings = {
  BACKEND_URL: z.url(), // required: ORRERY_MY_MODULE__BACKEND_URL
  TOKEN_TTL_DAYS: z
    .string()
    .regex(/^\d+$/, 'must be a whole number of days')
    .transform(Number)
    .default(90),
  DEBUG_HEADERS: z.literal('true').optional(), // unset, or exactly "true"
};

export class MyModule extends OrreryModule<MyClient, typeof mySettings> {
  readonly name = 'my-module';
  override readonly settings = mySettings;
  // ...displayName, scopes, createBackendClient

  #baseUrl = '';

  override configure(settings: ModuleSettings<typeof mySettings>): void {
    this.#baseUrl = settings.values.BACKEND_URL;
  }
}
```

Pass the spec as the second type parameter of `OrreryModule` (and of `ModuleSettings` in `configure`) so `settings.values` is typed with each schema's output: `BACKEND_URL` is a `string`, `TOKEN_TTL_DAYS` a `number`, `DEBUG_HEADERS` `'true' | undefined`. Declare the spec as a constant and use `typeof` rather than writing the type by hand.

Keys are given without the prefix. The kit prepends `ORRERY_<NAME>__`, where `<NAME>` comes from the module's `name` property (not the class name), uppercased with `-` replaced by `_`. The double underscore separates the module name from the key, so no two modules can read the same variable ([why](/orrery/guide/running/#environment)):

| Module `name` | Prefix               | `BACKEND_URL` reads             |
| ------------- | -------------------- | ------------------------------- |
| `tasks`       | `ORRERY_TASKS__`     | `ORRERY_TASKS__BACKEND_URL`     |
| `my-module`   | `ORRERY_MY_MODULE__` | `ORRERY_MY_MODULE__BACKEND_URL` |

## What each schema receives

Each schema is handed the variable's value as a string, trimmed, or `undefined` when the variable is unset, empty or only whitespace. Nothing else: no numbers, no booleans, no objects.

- Required: a schema that rejects `undefined` (`z.string()`, `z.url()`) makes the key required.
- Optional: `.optional()` accepts `undefined` and `settings.values` holds `undefined`.
- Default: `.default(...)` fills in an unset variable. The default is of the output type (a number for a number transform). A default also applies to a blank variable, since blank counts as unset.
- Numbers: the input is a string, so convert in the schema. `z.coerce.number()` is lenient: it accepts `"1e1"`, `"+5"`, `" 0x10"` and similar. When that matters, check with a digits-only regex first, then transform (as in the example above).
- Booleans: `z.stringbool()` accepts a set of words (`true`, `yes`, `1`, `on`, and their opposites), or use `z.literal('true')` for a strict flag. Never use `z.coerce.boolean()`: it turns every non-empty string, including `"false"`, into `true`.
- Schemas must validate synchronously. An async schema is reported as `module <name>: setting <key> must validate synchronously`.

## Problems

Each key is validated independently, and every problem from every key is reported. A key whose schema fails has no value, so rules that read it are skipped (see below) but rules on other keys still run.

| Situation                                    | Problem                                                 |
| -------------------------------------------- | ------------------------------------------------------- |
| The variable is unset and the schema rejects | `ORRERY_<NAME>__<key> is required by module <name>`     |
| The variable is set and the schema rejects   | `ORRERY_<NAME>__<key>: <issue message>` (one per issue) |
| A rule problem with a `key`                  | `ORRERY_<NAME>__<key>: <message>`                       |
| A rule problem without a `key`               | `module <name> settings: <message>`                     |
| A rule that throws                           | `module <name>: settings rule <RuleClass> failed: ...`  |

Schema messages are written to follow the variable name, so `'must be an integer from 1 to 365'` reads well and `'TOKEN_TTL_DAYS must be...'` doesn't.

Problems name variables, never values. zod's built-in messages don't echo the input, but a custom message that interpolates the value would put a possible secret into startup logs. Keep schema and rule messages static.

## Rules across keys

A check that involves several settings (one is only valid with another) is a rule: a class extending [`SettingsRule`](/orrery/api/mahasamuha/orrery-kit/classes/settingsrule/) that declares the `keys` it reads and a `check` that gets their parsed values. List instances in `settingsRules`.

- Rules run after every key has been validated and before `configure`.
- A rule runs only when all its `keys` are declared in `settings` and passed their own schema. An unset optional key counts as passed (its value is `undefined`). A rule therefore never sees an invalid value and needs no defensive parsing. If one of its keys failed, that key's own problem is already reported and the rule stays silent.
- One failing rule does not stop others: all rules that can run, run.
- `check` returns a problem, an array of problems, or nothing. A problem is `{ key?, message }`. With a `key`, it is reported as `ORRERY_<NAME>__<key>: <message>`; without, as `module <name> settings: <message>`. Write messages with bare keys (`IDENTITY_CLAIM and IDENTITY_LINK_KEY must be set together`), not full variable names; the kit adds the prefix where it is needed.
- A rule that throws is reported as a config problem with the thrown error kept as the cause. Rules are not asynchronous.
- Every key a rule names must be declared in `settings`; the manifest is rejected otherwise.

The tasks module's rule on its Vikunja URL is the worked example. A schema alone cannot express it, because whether plain http is acceptable depends on `VIKUNJA_ALLOW_HTTP` as well as the URL:

```ts
import { OrreryModule, RequiredTogether, SettingsRule } from '@mahasamuha/orrery-kit';
import type { SettingsRuleProblem } from '@mahasamuha/orrery-kit';
import { z } from 'zod';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const tasksSettings = {
  // Checks that don't depend on other keys live in the schema; the output is the normalised URL.
  VIKUNJA_URL: z.url({ protocol: /^https?$/ }).transform((raw) => raw.replace(/\/+$/, '')),
  VIKUNJA_OIDC_PROVIDER: z.string(),
  VIKUNJA_ALLOW_HTTP: z
    .literal('true', { error: 'must be exactly "true" when set' })
    .optional()
    .transform((v) => v === 'true'),
  IDENTITY_CLAIM: z.string().optional(),
  IDENTITY_LINK_KEY: z.string().optional(),
};

/** Plain http is only for loopback hosts, or when VIKUNJA_ALLOW_HTTP is set. */
class HttpOnlyForLoopbackRule extends SettingsRule<
  typeof tasksSettings,
  'VIKUNJA_URL' | 'VIKUNJA_ALLOW_HTTP'
> {
  readonly keys = ['VIKUNJA_URL', 'VIKUNJA_ALLOW_HTTP'] as const;

  check(values: {
    readonly VIKUNJA_URL: string;
    readonly VIKUNJA_ALLOW_HTTP: boolean;
  }): SettingsRuleProblem | undefined {
    const url = new URL(values.VIKUNJA_URL);
    if (url.protocol === 'https:' || values.VIKUNJA_ALLOW_HTTP || LOOPBACK.has(url.hostname)) {
      return undefined;
    }
    return {
      key: 'VIKUNJA_URL',
      message: 'must use https: (http: only for loopback hosts, or with VIKUNJA_ALLOW_HTTP=true)',
    };
  }
}

export class TasksModule extends OrreryModule<VikunjaClient, typeof tasksSettings> {
  readonly name = 'tasks';
  override readonly settings = tasksSettings;
  override readonly settingsRules = [
    new HttpOnlyForLoopbackRule(),
    new RequiredTogether('IDENTITY_CLAIM', 'IDENTITY_LINK_KEY'),
  ];
  // ...
}
```

With `ORRERY_TASKS__VIKUNJA_URL=http://vikunja:3456`, no provider, and only `IDENTITY_CLAIM` set, startup fails with:

```
ORRERY_TASKS__VIKUNJA_OIDC_PROVIDER is required by module tasks
ORRERY_TASKS__VIKUNJA_URL: must use https: (http: only for loopback hosts, or with VIKUNJA_ALLOW_HTTP=true)
module tasks settings: IDENTITY_CLAIM and IDENTITY_LINK_KEY must be set together
```

See `modules/tasks/src/module.ts` for the full module.

### Shared rules

The kit ships rules that only name keys and so work on any module:

- [`RequiredTogether`](/orrery/api/mahasamuha/orrery-kit/classes/requiredtogether/)`(first, second, ...rest)`: the keys must all be set or all be unset (a credential pair, say). Reports one unkeyed problem, `<KEYS joined by " and "> must be set together`. Declare the keys as optional schemas.

## configure

`configure` runs once, only when no key and no rule produced a problem. `settings.values` is then complete and typed: every declared key is present with its schema's output, so there is nothing to re-validate and no cast to write. Map the values onto fields and return; throw a `ConfigError` only for something the spec cannot express.

```ts
override configure({ values: v }: ModuleSettings<typeof mySettings>): void {
  this.#baseUrl = v.BACKEND_URL;
  this.#ttlDays = v.TOKEN_TTL_DAYS;
}
```

`settings.get` and `settings.require` still exist on the object but a module with a spec has no reason to call them.

## Unknown variables

A mistyped variable is silently ignored by default, which is the worst failure mode for a flag like `ALLOW_HTTP`. The kit warns instead. Warnings are log lines at `warn` level; they never fail startup.

- With a spec: every `ORRERY_<NAME>__*` variable whose key the module does not declare gets `ORRERY_TASKS__VIKUNJA_ALOW_HTTP is set but module tasks does not declare it (did you mean ORRERY_TASKS__VIKUNJA_ALLOW_HTTP?)`. The suggestion is the closest declared (or kit-owned) key within two edits, and is omitted when nothing is close. A blank variable counts as set. Kit-owned keys (`PORT`, `VALKEY_*`, ...) are never flagged.
- Without a spec: the warning is for variables `configure` never read through `get` or `require`. It is computed only if `configure` finished, since one that stopped early has not read everything.
- Process-wide: an `ORRERY_*` variable without `__` that the kit does not know gets `ORRERY_VALKEY_URI is set but orrery does not read it (did you mean ORRERY_VALKEY_URL?)`, and `ORRERY_<X>__*` where `<X>` is none of the modules in the image gets `... is set but there is no module X in this image`. A module that is in the image but not selected in `ORRERY_MODULES` is not flagged, so one environment file can serve several selections.

Warnings name variables, never values.

## Without a spec: get and require

A module with no `settings` spec reads its variables in `configure` instead. `settings.values` is `undefined` in that case. This is the escape hatch for a module that needs one or two values and no validation; prefer a spec once there is more, since it reports all problems at once and types the result.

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

| Call                              | Returns                            | When the value is unset or empty                  |
| --------------------------------- | ---------------------------------- | ------------------------------------------------- |
| `get(key)`                        | The trimmed value.                 | `undefined`.                                      |
| `get(key, defaultValue)`          | The trimmed value.                 | `defaultValue`.                                   |
| `require(key)`                    | The trimmed value.                 | Throws a `ConfigError` naming the variable.       |
| `require(key, { collect: true })` | The trimmed value, or `undefined`. | Records a config problem and returns `undefined`. |

- Values are trimmed. A value that is empty or only whitespace counts as unset.
- `require(key)` throws `ConfigError(['ORRERY_<NAME>__<key> is required by module <name>'])`. Thrown from `configure`, that stops it and is reported as a config problem, so the first missing value is the one you see.
- To report several problems in one pass, call `require(key, { collect: true })` instead. It records the same problem and returns `undefined` so `configure` can keep going; finish with `throw new ConfigError(problems)`. Skip parsing a value that came back `undefined`: its problem is already recorded. Collected problems are reported even if `configure` returns normally.
- Every key read through `get` or `require` counts as known for the [unknown-variable warnings](#unknown-variables).
- Problem messages name the variable, never its value. Keep that property in your own messages: a setting can be a secret.

## Key rules

- A key must match `[A-Z][A-Z0-9]*(_[A-Z0-9]+)*`: uppercase words joined by single `_`. No `__` (that's the name/key separator), and no leading or trailing `_`.
- The kit reads some per-module variables itself. These keys are reserved: `PORT`, `HOST`, `PUBLIC_URL`, `MCP_PATH`, `AUDIENCE`, `SEAL_KEY_FILE`, and anything starting with `VALKEY_`.
- A spec with an invalid, reserved or non-Standard-Schema key, and a rule that names a key the spec does not declare, are rejected when the manifest loads, with the module and key in the message.
- `get` and `require` throw a plain `Error` for an invalid or reserved key. That is a programming error in the module, not a deployment problem. It is reported like any other throw from `configure` (below).

## How problems are reported

`startOrrery` configures every selected module and collects the outcome before deciding anything:

- For a module with a spec, each key is validated and the rules run. If that produced problems, `configure` is not run.
- Otherwise `configure` runs. Problems recorded by `require(key, { collect: true })` are kept.
- A [`ConfigError`](/orrery/api/mahasamuha/orrery-kit/classes/configerror/) thrown from `configure` (by `require`, or by you) contributes its `problems` as they are, with no prefix.
- Any other throw becomes one problem, `module <name>: configure failed: <message>`. The first such thrown value across all modules is kept as the `cause` of the resulting error.
- If any problem was recorded, startup rejects with a single `ConfigError` whose `problems` array lists them all, across all modules.

This happens after the kit's own configuration (ports, public URLs, Valkey, timeouts) has validated and every selected manifest has loaded. If the kit's own variables are wrong, you see those problems first and never reach the module settings. See [Running a worker](/orrery/guide/running/#startup-order) for the full order.

## Testing settings

Pass `settings` (keys without the prefix) to [`createTestClient`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createtestclient/) or [`createHttpTestServer`](/orrery/api/mahasamuha/orrery-kit/testing/functions/createhttptestserver/). The harness runs the same path as `startOrrery` (schemas, rules, `configure`), so any problem raises `ConfigError`. `createTestClient` throws synchronously; `createHttpTestServer` rejects. Unknown-variable warnings go to the harness logger, so a typo test reads `client.logs.entries`.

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

// A typo is a warning in the logs, not a failure:
const typo = createTestClient(manifest, {
  settings: {
    VIKUNJA_URL: 'https://vk.example.com',
    VIKUNJA_OIDC_PROVIDER: 'a',
    VIKUNJA_ALOW_HTTP: 'true',
  },
});
console.log(typo.logs.entries.filter((e) => e.level === 'warn').map((e) => e.msg));
```

Test through this path rather than calling `configure` yourself: the schemas and rules are then covered by the same assertions, and no hand-built `values` can drift from what the kit would produce. The tasks tests do this, capturing the configured module instance from a subclass's `configure` when they need to call its link or client methods. See [Testing](/orrery/guide/testing/).
