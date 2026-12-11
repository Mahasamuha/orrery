---
title: Orrery SDK
description: Writing Orrery modules with @mahasamuha/orrery-kit.
---

Orrery is an MCP (Model Context Protocol) coordinator. It fronts backends (Vikunja today, others later) as **modules**, each served as its own MCP endpoint behind Asterism, the OAuth (Open Authorization) 2.1 authorization server. A module is a library: one module class, a set of tool classes, and a manifest. A worker process loads the manifests it is told to run and serves them.

`@mahasamuha/orrery-kit` is the SDK a module is written against. You never touch the underlying MCP server library.

## What the kit gives a module author

What you write:

- A module class extending [`OrreryModule`](/orrery/api/mahasamuha/orrery-kit/classes/orrerymodule/): name, scopes, how to build a backend client from a user's credential, optional error mapping and link hooks.
- One class per tool extending [`OrreryTool`](/orrery/api/mahasamuha/orrery-kit/classes/orrerytool/): name, description, input schema, required scopes, `execute`.
- A manifest from [`defineModule`](/orrery/api/mahasamuha/orrery-kit/functions/definemodule/).

What the kit does around every tool call:

- Verifies the Asterism access token and hides tools the caller's scopes don't cover.
- Looks up and unseals the user's backend credential, and hands you a lazy backend client.
- Enforces a timeout and exposes an abort signal.
- Maps any thrown error to a model-safe message with a reference id, and logs the full cause chain. See [Errors](/orrery/guide/errors/).
- Runs the account-linking flow in the browser when a user has no credential. See [Linking accounts](/orrery/guide/linking/).
- Registers each worker, validates configuration, and shuts down gracefully. See [Running a worker](/orrery/guide/running/).

## Packages

| Package                          | Role                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `@mahasamuha/orrery-kit`         | The SDK: base classes, error model, boundary, `startOrrery`.                                                                          |
| `@mahasamuha/orrery-kit/testing` | Test harness: in-memory client, HTTP test server, fakes. Never import it from production code. See [Testing](/orrery/guide/testing/). |
| `modules/<name>`                 | One module each; a library exporting a manifest. [tasks](/orrery/modules/tasks/) is the reference example.                            |
| `apps/worker`                    | The deployable: lists every available manifest and calls `startOrrery`. `ORRERY_MODULES` selects which run.                           |

## Quick start

A module with one tool that needs no backend credential. Tools with `needsCredential = false` skip the credential lookup and the linking requirement, which keeps this example small.

```ts
import { OrreryModule, OrreryTool, defineModule, startOrrery } from '@mahasamuha/orrery-kit';
import type { ScopeDefinition } from '@mahasamuha/orrery-kit';
import { z } from 'zod';

const input = z.object({ zone: z.string().default('UTC').describe('IANA time zone name.') });

class NowTool extends OrreryTool<typeof input> {
  readonly name = 'now';
  readonly description = 'Returns the current time in the given IANA time zone.';
  readonly input = input;
  readonly requiredScopes = ['clock.read'] as const;
  override readonly needsCredential = false;
  override readonly annotations = { readOnlyHint: true } as const;

  execute(args: z.output<typeof input>): Promise<{ time: string }> {
    return Promise.resolve({
      time: new Date().toLocaleString('en-GB', { timeZone: args.zone }),
    });
  }
}

class ClockModule extends OrreryModule {
  readonly name = 'clock';
  readonly displayName = 'Clock';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'clock.read', description: 'Read the current time' },
  ];

  createBackendClient(): never {
    throw new Error('the clock module has no backend');
  }
}

export const clockModule = defineModule({ module: ClockModule, tools: [NowTool] });

// In the worker app:
await startOrrery({ available: [clockModule] });
```

Run it with `ORRERY_MODULES=clock` plus the per-module variables (`ORRERY_CLOCK__PORT`, `ORRERY_CLOCK__PUBLIC_URL`) and `ORRERY_ASTERISM_ISSUER`; the full list is in [Running a worker](/orrery/guide/running/). `startOrrery` validates every manifest and all configuration before opening a port, and reports all problems at once.

## Where next

- [Writing a module](/orrery/guide/modules/), then [Tools](/orrery/guide/tools/) and [Errors](/orrery/guide/errors/).
- [Module settings](/orrery/guide/settings/), [Linking accounts](/orrery/guide/linking/), [Testing](/orrery/guide/testing/).
- [API reference](/orrery/api/), generated from the kit's JSDoc.
