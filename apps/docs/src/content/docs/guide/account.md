---
title: Account API
description: The routes the Orrery console uses to show and remove a user's link, how they are authenticated, and the module hooks behind them.
---

Every module can answer two questions for the Orrery console: is this user linked to the backend, and can the link be removed. The kit serves these as the account API. Users never call it by hand; the console calls it on their behalf.

The routes exist only when the worker has `ORRERY_CONSOLE_URL` set. Unset, the module has no account routes at all.

## Enabling

| Variable             | Meaning                                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_CONSOLE_URL` | Origin of the console. The console's client ID is `<console origin>/client.json`; that is the only actor the account routes accept. It is process-wide, so every module in the worker gets the account routes. |

The account API reads and deletes the stored credential, so it needs Valkey (`ORRERY_VALKEY_URL`). See [Running a worker](/orrery/guide/running/#environment) for the full variable list.

With it enabled, the module's RFC 9728 metadata also carries `orrery_account_endpoint` (`<public origin>/account/link`) and an `account` entry in `asterism_scopes`: "See and remove your linked account, through the Orrery console".

## Who may call it

Only the console, with a delegated token. The console exchanges the user's Asterism token for one (RFC 8693 token exchange) that is scoped to this module, with:

- scope `account`
- actor (`act`) equal to the console's client ID

The token's subject is the user, and the routes act on that user's credential only. Anything else is refused:

| Status | Error                | When                                                                                                                  |
| ------ | -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 405    | `method_not_allowed` | The wrong HTTP method for the route (`Allow` names the right one). Checked before auth.                               |
| 401    | `invalid_token`      | Missing, malformed, expired or wrongly signed token, or wrong audience.                                               |
| 403    | `insufficient_scope` | A direct (non-delegated) token, a different actor, or no `account` scope.                                             |
| 503    | -                    | Asterism's signing keys (JWKS) are unavailable, so the token cannot be checked. Retry later.                          |
| 500    | `server_error`       | An unexpected failure (for example the credential store is down). The body carries a `reference` that is also logged. |

The account API is called server to server by the console, which is a confidential `private_key_jwt` client, so no CORS headers are sent.

A token issued to an MCP client such as Claude.ai is a direct token and is always refused here, so an assistant cannot unlink a user.

### Why `account` is not in `scopes_supported`

`account` appears in `asterism_scopes`, so Asterism knows it and can show its description. It is deliberately left out of `scopes_supported`: clients such as Claude.ai request every scope a server advertises, and the account scope must never be granted to an MCP client. Because the kit owns it, a module cannot declare a scope named `account`; the manifest fails to load if it does.

## Endpoints

Both routes are on the module's own host, next to `/mcp`.

### GET /account/link

Returns the caller's link state.

```json
{ "linked": false }
```

```json
{
  "linked": true,
  "label": "Vikunja account alice",
  "expiresAt": "2027-03-01T00:00:00.000Z",
  "backendRevocable": true
}
```

| Field              | Meaning                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `label`            | Display text from [`describeLink`](#describelink). Never the secret.                                                                                      |
| `expiresAt`        | The credential's expiry as an ISO 8601 string. Omitted when the credential has none.                                                                      |
| `backendRevocable` | `true` when the module implements `revoke`, so unlinking also invalidates the credential at the backend. See [Forget-only modules](#forget-only-modules). |

A stored credential that cannot be unsealed (for example after a key change) is still reported, so the user can remove it:

```json
{ "linked": true, "label": "Vikunja", "readable": false, "backendRevocable": false }
```

### POST /account/link/revoke

Unlinks the caller. The module's `revoke` hook runs first, best effort (30 s deadline), then the stored credential is deleted, unless the user linked again while the hook ran (see `relinked` below). The call is idempotent: unlinking an unlinked user succeeds.

```json
{ "revoked": true, "backend": "revoked" }
```

`revoked` is whether a stored credential was deleted. `backend` says what happened at the backend:

| Value           | Meaning                                                                        |
| --------------- | ------------------------------------------------------------------------------ |
| `none`          | There was no credential to revoke.                                             |
| `revoked`       | The module's `revoke` hook completed.                                          |
| `failed`        | The hook threw or timed out. It is logged; the local credential is still gone. |
| `not_supported` | The module has no `revoke` hook.                                               |
| `skipped`       | The credential could not be read, so the hook could not be called.             |

When the user links again while the backend revoke is running, the response is `{ "revoked": false, "backend": "revoked", "relinked": true }`. The new link is kept; only the old credential was revoked at the backend. (`backend` can also be `failed` here.)

## Module hooks

Both hooks are optional.

### describeLink

`describeLink?(credential, ctx): Promise<string> | string` returns a short label for the link, shown in the console. Return something that identifies the account to a human, never the secret. `ctx` carries `signal` and `log`, as in the [linking hooks](/orrery/guide/linking/#the-hooks). The hook has a 30 s deadline. When it is absent, throws or times out, the label is `backendName`, falling back to `displayName`.

Labels can only use what was stored at link time, so record what you want to show in `BackendCredential.metadata` in `completeLink`. Credentials stored earlier lack any field you add later, so handle its absence.

### revoke

`revoke?(credential, ctx): Promise<void>` invalidates the credential at the backend. It already runs after a re-link, for the old credential; it now also runs on unlink. It has a 30 s deadline. Failures are logged and never block the local delete.

```ts
export class NotesModule extends OrreryModule<NotesClient> {
  // ...

  override describeLink(credential: BackendCredential): string {
    const user = credential.metadata?.['username'];
    return typeof user === 'string' && user !== '' ? `Notes account ${user}` : 'Notes account';
  }

  override async revoke(
    credential: BackendCredential,
    ctx: { signal: AbortSignal },
  ): Promise<void> {
    await fetch(`${this.baseUrl}/api/tokens/self`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${credential.secret}` },
      signal: ctx.signal,
    });
  }
}
```

## Forget-only modules

A module without a `revoke` hook reports `backendRevocable: false`, and unlinking returns `backend: "not_supported"`. Orrery forgets the credential, but it stays valid at the backend until it expires. This is correct when the backend gives the credential no way to delete itself. The tasks module is one: a Vikunja API token cannot delete tokens, so users who want to cut access sooner delete the "Orrery Tasks" token in Vikunja's settings. The console should say so for such modules.
