---
title: Errors
description: How Orrery renders errors for the model, with the error classes and default status mapping.
---

The rule: **throw, and let the boundary handle it.** Every tool call runs inside a boundary that turns whatever was thrown into one model-safe message and logs the full cause chain. The model never sees a raw exception message, a stack, a URL or anything from the backend unless a module author wrote it into an [`OrreryError`](/orrery/api/mahasamuha/orrery-kit/classes/orreryerror/).

## OrreryError and its classes

`OrreryError` is the base for errors the model is allowed to see. Its `message` and `action` are written for an LLM reader and must contain no internals. Each has a stable `code`, a `retryable` value (`'yes'`, `'no'` or `'maybe'`) and an `action` telling the model what to do next. All constructors take an options object: `message`, `action` and `cause` (all optional, with defaults), plus class-specific fields.

| Class                                                                                           | `code`                | `retryable`                                            | Extra options             | Use for                                                                                        |
| ----------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------ | ------------------------- | ---------------------------------------------------------------------------------------------- |
| [`LinkRequiredError`](/orrery/api/mahasamuha/orrery-kit/classes/linkrequirederror/)             | `LINK_REQUIRED`       | `no`                                                   | `linkUrl`                 | The user has not linked a backend account. Thrown by the boundary; the kit fills in `linkUrl`. |
| [`CredentialRejectedError`](/orrery/api/mahasamuha/orrery-kit/classes/credentialrejectederror/) | `CREDENTIAL_REJECTED` | `no`                                                   | `linkUrl`                 | The backend refused the stored credential; the user must re-link.                              |
| [`NotFoundError`](/orrery/api/mahasamuha/orrery-kit/classes/notfounderror/)                     | `NOT_FOUND`           | `no`                                                   | `what` (e.g. `"task 42"`) | The requested item does not exist.                                                             |
| [`InvalidRequestError`](/orrery/api/mahasamuha/orrery-kit/classes/invalidrequesterror/)         | `INVALID_REQUEST`     | `no`                                                   |                           | The request or arguments were not acceptable.                                                  |
| [`ConflictError`](/orrery/api/mahasamuha/orrery-kit/classes/conflicterror/)                     | `CONFLICT`            | `maybe`                                                |                           | Concurrent change or conflicting state.                                                        |
| [`RateLimitedError`](/orrery/api/mahasamuha/orrery-kit/classes/ratelimitederror/)               | `RATE_LIMITED`        | `yes`                                                  | `retryAfterSeconds`       | The backend is throttling.                                                                     |
| [`BackendUnavailableError`](/orrery/api/mahasamuha/orrery-kit/classes/backendunavailableerror/) | `BACKEND_UNAVAILABLE` | `yes` by default; option `retryable: 'yes' \| 'maybe'` |                           | 5xx, network failures, timeouts. Use `'maybe'` when a write may have completed.                |
| [`InternalError`](/orrery/api/mahasamuha/orrery-kit/classes/internalerror/)                     | `INTERNAL`            | `no`                                                   |                           | A bug or unrecognised failure. Never put cause details in `message` or `action`.               |

Defaults for `message` and `action` are written to be useful as is; override them when you know more. A `LinkRequiredError` or `CredentialRejectedError` thrown without a `linkUrl` gets one attached by the boundary when linking is configured, and the `action` then tells the model to ask the user to open it.

## How an error reaches the model

The boundary renders every error into a single string, thrown as a tool error (`isError: true`):

```text
<displayName>: <message>. <retry phrase> <action> (ref <correlationId>)
```

For example, from the tasks module (`displayName` is `Tasks`):

```text
Tasks: task 42 was not found. Not retryable. Check the identifier, for example by using a list or search tool, then try again with a valid one. (ref 3fa91c0e)
```

- Line breaks in `message` and `action` are collapsed to single spaces, and a final period is added to `message` if it lacks sentence punctuation.
- The retry phrase comes from `retryable`: `Not retryable.`, `Retrying may help.`, or `Retryable.`. For `yes` with `retryAfterSeconds` set it reads `Retryable after N seconds.`.
- The `ref` is the call's correlation id: the first 8 characters of the trace id. It appears in every log line for that call, so a user quoting it lets you find the whole chain.
- Input validation failures are the exception: they are protocol errors with a rewritten message that names the argument, what was received and what was expected. They never reach `mapError`.

## BackendHttpError and the default mapping

Backend clients should throw [`BackendHttpError(status, message, { cause, retryAfterSeconds, url })`](/orrery/api/mahasamuha/orrery-kit/classes/backendhttperror/) for non-success responses. It is not model-facing; the boundary maps it. The SDK's default ([`sdkMapError`](/orrery/api/mahasamuha/orrery-kit/functions/sdkmaperror/)) is:

| Status           | Becomes                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| 400, 422         | **Unmapped** (see below)                                                                           |
| 401              | `CredentialRejectedError`                                                                          |
| 403              | `InvalidRequestError` with a "linked account is not permitted" message (re-linking would not help) |
| 404              | `NotFoundError`                                                                                    |
| 408              | `BackendUnavailableError`                                                                          |
| 409, 412         | `ConflictError`                                                                                    |
| 429              | `RateLimitedError`, carrying `retryAfterSeconds` from the `BackendHttpError` when present          |
| 500-599          | `BackendUnavailableError`                                                                          |
| Any other status | Unmapped                                                                                           |

Non-HTTP failures: an error named `AbortError` or `TimeoutError`, or a `TypeError` (such as fetch's) whose own or `cause` `code` is one of `ECONNREFUSED`, `ECONNRESET`, `ENOTFOUND`, `ETIMEDOUT`, `EAI_AGAIN`, `UND_ERR_CONNECT_TIMEOUT` or `UND_ERR_SOCKET`, becomes `BackendUnavailableError`.

400 and 422 are deliberately left to the module: they are often your own client sending a bad request, not the model, so only you know whether to blame the arguments. Without a mapping they fall through to `InternalError`.

### Mapping order

When a non-`OrreryError` is thrown, the boundary tries, in order:

1. The tool's `mapError`.
2. The module's `mapError`.
3. The SDK default (`sdkMapError`, table above).
4. `InternalError`, with the original as `cause`.

The first mapper to return an `OrreryError` wins. An `OrreryError` thrown directly skips mapping and is rendered as is. A mapper that itself throws is logged and treated as returning `undefined`, so it can't mask the original failure. Two further cases are decided before the mappers: if shutdown aborted the call, the result is a retryable-`maybe` `BackendUnavailableError` ("the service is shutting down"), and a timeout is the `BackendUnavailableError` described under [Tools](/orrery/guide/tools/#timeout).

### Example: mapping 400

The tasks module maps only 400 and leaves everything else to the default (a Vikunja 401 becomes `CredentialRejectedError`, a 404 `NotFoundError`, and so on):

```ts
override mapError(err: unknown): OrreryError | undefined {
  if (err instanceof VikunjaApiError && err.status === 400) {
    return new InvalidRequestError({
      message: 'Vikunja rejected the request as invalid',
      action: 'Check the arguments and retry with corrected values.',
      cause: err,
    });
  }
  return undefined;
}
```

`VikunjaApiError` extends `BackendHttpError`, and the mapping deliberately does not forward Vikunja's own error text to the model.

## Cause chaining and logging

- **Always pass `cause`.** Every mapped or constructed `OrreryError` should carry the error it was derived from. The kit logs and traces the whole chain; a dropped cause means the real failure is invisible.
- If a mapper returns an error whose chain does not include the original, the boundary logs the original's chain separately, with a message saying the mapper did not keep it as the cause. That is a bug to fix, not a feature.
- On every failure the boundary logs one `error`-level entry, `tool call failed`, with `errorCode` and an `errorChain` array: for each error in the `.cause` chain (at most 25, cycle-safe) its `name`, `message`, `stack`, and its own `code`, `reason` or `status` if present. Log fields carry `module`, `tool`, `correlationId` and `sub`. The same chain is recorded on the active trace span.
- Messages and stacks are scrubbed before logging: Bearer and Basic credentials, JWTs, secret-looking URL query parameters (`token`, `code`, `state`, `key`, ...) and URL passwords become `[REDACTED]`. This is best effort; don't build messages out of secrets.
- Anything that escapes the boundary (for example an output-schema validation failure) is caught by an outer safety net, which logs the chain and renders an `InternalError`.

:::caution
Keep `message` and `action` free of backend response bodies, URLs, ids you didn't mean to expose and exception text. They go straight to the model. Put detail in the `cause` chain, which only reaches logs.
:::

## Writing your own error handling

- Throw the most specific `OrreryError` you can at the point you know the cause (`withNotFound` in the tasks module does this for 404s on a specific task).
- Prefer a module-level `mapError` for translations that apply to the whole backend and a tool-level one for endpoint-specific cases.
- Return `undefined` from a mapper for anything you don't recognise, so the default mapping still applies.
- Don't catch an error just to log and rethrow; the boundary logs it.
