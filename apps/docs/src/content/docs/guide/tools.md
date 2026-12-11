---
title: Tools
description: Writing OrreryTool classes, the ToolContext, and how results reach the client.
---

A tool is a class extending [`OrreryTool<I, B>`](/orrery/api/mahasamuha/orrery-kit/classes/orrerytool/): `I` is the input schema type, `B` the module's backend client type. The kit registers it with the MCP server and wraps `execute` in the boundary that handles credentials, timeouts, errors and tracing.

```ts
import { OrreryTool } from '@mahasamuha/orrery-kit';
import type { ToolContext } from '@mahasamuha/orrery-kit';
import { z } from 'zod';

/** The module's backend client (what createBackendClient returns). */
interface Api {
  get(path: string, signal: AbortSignal): Promise<unknown>;
}

const input = z.object({
  id: z.number().int().positive().describe('Numeric item id.'),
});

export class GetItemTool extends OrreryTool<typeof input, Api> {
  readonly name = 'get_item';
  override readonly title = 'Get item';
  readonly description = 'Fetches one item by its numeric id.';
  readonly input = input;
  override readonly annotations = { readOnlyHint: true, idempotentHint: true } as const;
  readonly requiredScopes = ['my-mod.read'] as const;

  async execute(args: z.output<typeof input>, ctx: ToolContext<Api>) {
    const api = await ctx.backend();
    return { item: await api.get(`/items/${String(args.id)}`, ctx.signal) };
  }
}
```

## Members

| Member            | Required | Notes                                                                                                                                                                                              |
| ----------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | yes      | `/^[A-Za-z0-9_.-]{1,128}$/`, unique within the module. Convention: `snake_case` verb phrase (`list_tasks`).                                                                                        |
| `description`     | yes      | Non-blank. This is what the model reads to decide when and how to call the tool, so state defaults, limits and formats here.                                                                       |
| `title`           | no       | Human-readable label for client UIs.                                                                                                                                                               |
| `input`           | yes      | A Standard Schema (see below).                                                                                                                                                                     |
| `output`          | no       | A Standard Schema for the result (see below).                                                                                                                                                      |
| `annotations`     | no       | [`ToolAnnotations`](/orrery/api/mahasamuha/orrery-kit/interfaces/toolannotations/): `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`. Hints to clients, not enforced. |
| `requiredScopes`  | yes      | Non-empty; every entry must be declared by the module.                                                                                                                                             |
| `needsCredential` | no       | Defaults to `true`.                                                                                                                                                                                |
| `timeout`         | no       | Milliseconds; default 30000.                                                                                                                                                                       |
| `mapError`        | no       | Tool-level error mapping.                                                                                                                                                                          |

## Input schemas

`input` can be any [Standard Schema](https://standardschema.dev) value (an object exposing `~standard.validate`); the kit is schema-library agnostic. In practice every module uses zod v4. Notes:

- The schema must produce a JSON Schema for the tool listing, which zod v4 does natively. Use `.describe()` on fields: descriptions reach the model as parameter docs.
- `execute` receives the schema's **output** type (`z.output<typeof input>`, or `SchemaOutput<I>`), so defaults are applied and transforms have run. `limit: z.number().default(50)` arrives as a number, never `undefined`.
- Validation happens before your code runs. A failure is returned to the client as an invalid-params protocol error whose message names the argument, what was received and what was expected; `execute` and `mapError` never see it.
- Constrain inputs tightly (`.int()`, `.min()`, `.max()`, enums, `z.iso.datetime({ offset: true })`). The tasks module bounds `limit` to 1-50 and rejects date-only strings, so a malformed value fails with a clear message instead of reaching Vikunja.

## Output

Return any value from `execute`. The MCP server converts it:

| Return value          | Client receives                                                          |
| --------------------- | ------------------------------------------------------------------------ |
| Plain object          | JSON text content, and the object as `structuredContent`.                |
| String                | Text content.                                                            |
| `undefined` or `null` | Empty content.                                                           |
| Array                 | JSON text content only; no `structuredContent`, and a warning is logged. |
| Other primitive       | `String(value)` as text.                                                 |

Return an object (`{ tasks: [...] }`, never a bare array), and project backend payloads down to the fields the model needs: the tasks module maps Vikunja tasks through `projectTask`, which also normalises timestamps and drops empty values.

If you set `output`, the result is validated against it. A mismatch is a bug in the module: the model sees a generic internal-error message with a reference, and the details go to the logs.

## Scopes

`requiredScopes` lists scopes the caller's token must hold; the tool is available only if the token carries **all** of them. The kit enforces this in two places:

- `tools/list` omits tools the caller lacks scopes for, so a read-only token never sees write tools.
- `tools/call` for such a tool is refused as a protocol error, before the boundary runs.

The list may not be empty: a tool with no scope would be open to any valid token, and `loadManifest` rejects it.

## Credentials and `needsCredential`

With the default `needsCredential = true`, the boundary looks up the caller's sealed credential before `execute`. If the user has none it throws [`LinkRequiredError`](/orrery/api/mahasamuha/orrery-kit/classes/linkrequirederror/), rendered with a link URL (see [Linking accounts](/orrery/guide/linking/)), and `execute` is not called.

Set `needsCredential = false` for tools that don't touch the backend. Calling `ctx.backend()` from such a tool rejects with a plain `Error`, which surfaces as an internal error. A module with at least one credential-needing tool must implement the link hooks.

## Timeout

- Default 30000 ms (`DEFAULT_TOOL_TIMEOUT_MS`). A declared `timeout` must be a positive integer of at most 2147483647 ms (the `setTimeout` limit); `loadManifest` enforces it.
- The timer starts before the credential lookup and covers backend construction and `execute`.
- On expiry the kit aborts `ctx.signal` and the call fails with `BackendUnavailableError`. If `execute` had not started, the error is retryable (`yes`); if it had, it is `maybe`, and the message tells the model to check current state before retrying a write.
- The kit stops waiting; it cannot stop your code. Pass `ctx.signal` to every `fetch` or client call so work actually ends. The kit enforces `timeout` itself and never forwards it to the MCP server.

## execute and ToolContext

`execute(input, ctx)` returns a promise of the result and throws on failure. [`ToolContext<B>`](/orrery/api/mahasamuha/orrery-kit/interfaces/toolcontext/):

| Member          | Notes                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`          | [`OrreryUser`](/orrery/api/mahasamuha/orrery-kit/interfaces/orreryuser/): `sub`, `clientId`, `scopes`, `claims` (unvalidated extra token claims).                                |
| `backend()`     | Returns a promise of the backend client. Lazy: `createBackendClient` runs on the first call and the promise is memoised for the rest of this call, so awaiting it twice is free. |
| `signal`        | Aborts on timeout, and when shutdown reaches the point of closing servers.                                                                                                       |
| `log`           | pino-style logger with `module`, `tool`, `correlationId` and `sub` already bound. Signature is `log.info({ field }, 'message')`: object first.                                   |
| `trace`         | `{ traceId, traceparent }`: the W3C trace id, generated if the request carried none, and the inbound `traceparent` header.                                                       |
| `correlationId` | The first 8 characters of `trace.traceId`. It is the `ref` in rendered errors, so quote it in logs you write to make a user report greppable.                                    |

Don't log credentials or full backend payloads; the logger redacts common secret field names but that is a safety net, not a policy.

## Errors from a tool

Throw. Don't catch and return error-shaped objects. Anything thrown ends up as a tool error result (`isError: true`) carrying one rendered message, never the raw exception. The rules are in [Errors](/orrery/guide/errors/); in short:

- Throw an `OrreryError` subclass (`NotFoundError`, `InvalidRequestError`, ...) when you know what went wrong. It is rendered as is.
- Throw a `BackendHttpError` (or let your client throw one) and the SDK maps the status.
- Anything else becomes a generic internal error with a reference.

A tool-level `mapError(err)` runs first and sees the errors this tool throws. Use it for mappings specific to one endpoint; put shared ones on the module. Return `undefined` for errors you don't recognise, and keep the original as `cause`.

```ts
override mapError(err: unknown): OrreryError | undefined {
  if (err instanceof BackendHttpError && err.status === 423) {
    return new ConflictError({ message: 'the item is locked', cause: err });
  }
  return undefined;
}
```

## Tips from the tasks module

- **Build backend queries only from typed inputs.** `list_tasks` assembles the Vikunja filter string in `buildFilter` from already-validated booleans and ISO datetimes (re-normalised before use). No model-supplied string is spliced into the filter syntax; free text goes through a separate `search` parameter.
- **Wrap not-found at the call site.** `withNotFound('task 42', () => client.getTask(...))` rethrows a backend 404 as `NotFoundError({ what, cause })`, so the model is told which item was missing.
- **Read-merge-write for partial updates.** When the backend's update endpoint overwrites the whole object, a partial update must read the current object, merge only the changed fields, and write it back (`readMergeWrite`). Say in the tool description that a concurrent edit can be overwritten.
- **Describe semantics in `description`, not just shape.** Mention ordering, defaults, limits, `truncated` flags, and formats (the tasks tools state that descriptions are HTML and dates are ISO 8601).
- **Set annotations honestly.** Read tools get `readOnlyHint` and `idempotentHint`; updates are `readOnlyHint: false, destructiveHint: false, idempotentHint: true`.
- **Put cross-tool conventions in the module's `instructions`** instead of repeating them in each description.
