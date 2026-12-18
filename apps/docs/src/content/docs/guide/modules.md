---
title: Writing a module
description: The OrreryModule class, defineModule manifests, validation rules and package layout.
---

A module is one backend integration. It consists of a class extending [`OrreryModule<B>`](/orrery/api/mahasamuha/orrery-kit/classes/orrerymodule/), where `B` is your backend client type, a set of [tool classes](/orrery/guide/tools/), and a manifest tying them together. The module owns everything backend-specific (how to build a client from a credential, how to link an account, how to translate backend errors); the kit owns everything else.

## OrreryModule members

| Member                                                               | Required         | Purpose                                                                                                                                                                           |
| -------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                                               | yes              | Key used in `ORRERY_MODULES` and as the prefix of the module's environment variables.                                                                                             |
| `displayName`                                                        | yes              | Prefix of every error shown to the model (`Tasks: ...`) and the resource name in OAuth metadata. Non-blank.                                                                       |
| `scopes`                                                             | yes              | Scopes this module defines, each with a description.                                                                                                                              |
| `createBackendClient(credential, user)`                              | yes              | Builds the backend client `B` from the user's decrypted credential. May be async.                                                                                                 |
| `instructions`                                                       | no               | Server instructions sent to MCP clients; good place for cross-tool conventions (id formats, date formats).                                                                        |
| `mapError(err)`                                                      | no               | Module-level error mapping. See [Errors](/orrery/guide/errors/#mapping-order).                                                                                                    |
| `settings`                                                           | no               | One Standard Schema (e.g. zod) per key of the module's `ORRERY_<NAME>__<key>` variables, validated by the kit. See [Module settings](/orrery/guide/settings/).                    |
| `settingsRules`                                                      | no               | Cross-key checks (`SettingsRule` instances) run after the keys validate, e.g. `new RequiredTogether('A', 'B')`. See [Module settings](/orrery/guide/settings/#rules-across-keys). |
| `configure(settings)`                                                | no               | Runs once at startup, only when every setting and rule passed; `settings.values` is the typed, parsed output. See [Module settings](/orrery/guide/settings/).                     |
| `backendName`, `startLink`, `completeLink`, `revoke`, `describeLink` | with credentials | Account-linking hooks. See [Linking accounts](/orrery/guide/linking/).                                                                                                            |

### Name rules

- `name` must match `/^(?=.{1,63}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`: lowercase letters and digits, starting with a letter, words joined by single `-` (no `--`, no trailing `-`), at most 63 characters. It becomes a Valkey key segment and a routing service name, which is why the rule is strict.
- Environment variables derive from it: `ORRERY_`, the name uppercased with `-` replaced by `_`, then `__`. Module `my-mod` reads `ORRERY_MY_MOD__PORT`. See [Running a worker](/orrery/guide/running/#environment).
- Scope names must match `/^[a-z][a-z0-9_.:-]*$/`, be unique within the module, and carry a non-empty `description`. The convention is `<module>.<verb>`, such as `tasks.read`. Names are published as `scopes_supported` in the module's resource metadata, followed by `offline_access`, which the kit adds itself. The name `account` is reserved for the kit's [account API](/orrery/guide/account/) and a module may not declare it. Names and descriptions are also published as `asterism_scopes`, and Asterism shows the descriptions on its consent screen, so write them for the user. A module may declare at most 50 scopes, and a description is at most 300 characters.

### The backend client

`createBackendClient` runs at most once per tool call, and only if the tool calls `ctx.backend()`. It receives a [`BackendCredential`](/orrery/api/mahasamuha/orrery-kit/interfaces/backendcredential/) (`secret`, optional `expiresAt` and `metadata`) and the [`OrreryUser`](/orrery/api/mahasamuha/orrery-kit/interfaces/orreryuser/). Keep it cheap and side-effect free: build an object holding the token and base URL, and do the I/O in its methods. Pass the tool's `ctx.signal` into those methods so a timeout or shutdown cancels the HTTP request.

Throw [`BackendHttpError`](/orrery/api/mahasamuha/orrery-kit/classes/backendhttperror/) from the client for non-2xx responses so the kit's default status mapping applies (see [Errors](/orrery/guide/errors/#backendhttperror-and-the-default-mapping)).

## A complete module

```ts
import {
  BackendHttpError,
  InvalidRequestError,
  NotFoundError,
  OrreryModule,
  OrreryTool,
  defineModule,
} from '@mahasamuha/orrery-kit';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleSettings,
  OrreryError,
  OrreryUser,
  ScopeDefinition,
  ToolContext,
} from '@mahasamuha/orrery-kit';
import { z } from 'zod';

interface Api {
  get(path: string, signal: AbortSignal): Promise<unknown>;
}

const mySettings = { API_URL: z.url() }; // ORRERY_MY_MOD__API_URL

class MyModule extends OrreryModule<Api, typeof mySettings> {
  readonly name = 'my-mod';
  override readonly settings = mySettings;
  readonly displayName = 'My module';
  override readonly backendName = 'Example';
  readonly scopes: readonly ScopeDefinition[] = [{ name: 'my-mod.read', description: 'Read' }];
  override readonly instructions = 'Ids are numeric.';
  #baseUrl = '';

  override configure(settings: ModuleSettings<typeof mySettings>): void {
    this.#baseUrl = settings.values.API_URL;
  }

  createBackendClient(credential: BackendCredential, _user: OrreryUser): Api {
    return {
      get: async (path, signal) => {
        const res = await fetch(`${this.#baseUrl}${path}`, {
          signal,
          headers: { authorization: `Bearer ${credential.secret}` },
        });
        if (!res.ok) throw new BackendHttpError(res.status, `GET ${path} failed`);
        return res.json();
      },
    };
  }

  // Linking hooks are required because the tool below needs a credential.
  override startLink(_ctx: LinkStartContext): Promise<LinkStep> {
    return Promise.resolve({ redirect: 'https://example.invalid/authorize' });
  }
  override completeLink(_ctx: LinkCompleteContext): Promise<BackendCredential> {
    return Promise.resolve({ secret: 'token' });
  }

  override mapError(err: unknown): OrreryError | undefined {
    if (err instanceof BackendHttpError && err.status === 400) {
      return new InvalidRequestError({
        message: 'the service rejected the request as invalid',
        action: 'Check the arguments and retry with corrected values.',
        cause: err,
      });
    }
    return undefined;
  }
}

const getIn = z.object({ id: z.number().int().positive() });

class GetTool extends OrreryTool<typeof getIn, Api> {
  readonly name = 'get_item';
  readonly description = 'Fetches one item by numeric id.';
  readonly input = getIn;
  readonly requiredScopes = ['my-mod.read'] as const;

  async execute(args: z.output<typeof getIn>, ctx: ToolContext<Api>) {
    const api = await ctx.backend();
    return { item: await api.get(`/items/${String(args.id)}`, ctx.signal) };
  }
}

export const myManifest = defineModule({ module: MyModule, tools: [GetTool] });
```

(The link hooks above are stubs; see [Linking accounts](/orrery/guide/linking/) for real ones.)

## defineModule and the manifest

```ts
defineModule({ module: MyModule, tools: [GetTool, ...] })
```

[`defineModule`](/orrery/api/mahasamuha/orrery-kit/functions/definemodule/) takes the **classes** (constructors with no arguments), not instances, and returns a frozen [`ModuleManifest<B>`](/orrery/api/mahasamuha/orrery-kit/interfaces/modulemanifest/). It does no validation itself; its job is to tie each tool's `B` to the module's `B` at the type level, so a tool written for the wrong client type fails to compile.

`startOrrery` calls [`loadManifest`](/orrery/api/mahasamuha/orrery-kit/functions/loadmanifest/) on each selected manifest. It instantiates every class, validates them, and throws one [`ManifestError`](/orrery/api/mahasamuha/orrery-kit/classes/manifesterror/) listing every problem (`problems` holds them individually). You can call `loadManifest` yourself in a unit test; the worker app's tests do. It checks:

- Module: `name` matches the name rule; `displayName` is non-blank; `createBackendClient` is a function; `scopes` is an array of at most 50 valid, unique, described scopes (descriptions up to 300 characters); `startLink` and `completeLink`, when set, are functions.
- The module declares at least one tool.
- Each tool: `name` matches `/^[A-Za-z0-9_.-]{1,128}$/` and is unique within the module; `description` is non-blank; `input` (and `output`, if set) is a Standard Schema; `requiredScopes` is non-empty and names only scopes the module declares; `timeout` is a positive integer of at most 2147483647 ms; `needsCredential` is a boolean; `execute` is a function.
- If any tool has `needsCredential` (the default), the module must implement both `startLink` and `completeLink`.
- A constructor that throws is reported as a problem, with the first throw kept as `cause`.

:::note
Classes are instantiated once at load time, so keep constructors free of I/O and read configuration in `configure`, not the constructor.
:::

## Package layout

Follow `modules/tasks`:

```text
modules/<name>/
  package.json      depends on @mahasamuha/orrery-kit (workspace:*) and zod
  tsconfig.json     extends ../../tsconfig.base.json; references packages/orrery-kit
  vitest.config.ts  defineProject(...)
  src/
    index.ts        exports the manifest (and, if useful, the classes)
    module.ts       the OrreryModule subclass
    tools/          one file per tool, plus shared helpers
    <backend>/      the backend client and its types
```

- A module depends on `@mahasamuha/orrery-kit` only: never on another module, never on `apps/*`.
- A module is a library. It exports a manifest and has no process or entrypoint code; it never calls `startOrrery`. The worker app imports the manifest and lists it in `available`.
- Production code never imports `@mahasamuha/orrery-kit/testing`.
- Register the new package in the root `tsconfig.json` references, and add it to `apps/worker/src/modules.ts` to make it runnable.
