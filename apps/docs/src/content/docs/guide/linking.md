---
title: Linking accounts
description: How users link their backend account, the hooks a module implements, and what the deployment needs.
---

Most tools act on a backend as a specific user, so each Orrery user needs a credential for that backend. Linking is how they get one: a short browser flow, driven by the kit, that ends with a credential sealed and stored under the user's Asterism `sub`. The module supplies only the backend-specific steps through three hooks.

## When it applies

Linking applies to a module with at least one tool where `needsCredential` is `true` (the default on `OrreryTool`). Such a module must implement `startLink` and `completeLink`; the manifest fails to load otherwise. A module whose tools all set `needsCredential = false` needs no linking and no Valkey credential store.

When a credential-bound tool runs and the user has none, the call fails with a `LinkRequired` error that carries a URL, `https://<host>/link?s=<id>`. The same URL is attached when the backend rejects a stored credential (`CredentialRejected`), so a revoked or expired token leads to a re-link. The state id is single use and lives for `ORRERY_LINK_TTL_MS` (15 minutes by default).

## The user's flow

1. The assistant shows the link. `GET /link?s=<id>` renders an interstitial page, "Link your _backend_ account to Orrery _module_", with a Continue button.
2. Continue sends `POST /link/start`. The kit consumes the state id, sets the flow cookie, and redirects the browser to the Asterism authorize endpoint (PKCE, no scope, audience set to the module).
3. The user signs in at Asterism and is sent to `/link/callback/identity`. The kit exchanges the code, verifies the token, and checks that its `sub` is the user the state was issued for. It then calls the module's `startLink`, and redirects the browser to the backend's URL that `startLink` returned.
4. The user signs in or approves access at the backend, which redirects to `/link/callback/backend`. The kit checks the `state` it generated and calls `completeLink`.
5. The returned credential is sealed and stored. The page says "Linked. Go back to your assistant and retry."

That is the fallback path. When Asterism has approved the module's link URL, users usually take the hook path below instead, and never see the assistant's link.

Each phase of the flow (identity, backend) is a separate single-use record that lives for `ORRERY_LINK_FLOW_TTL_MS` (10 minutes by default), counted from its own creation, not from the start of the whole flow.

## The link hook

Asterism can send the browser to the module straight after the user consents to a connection, so linking happens during Connect instead of on the first failed tool call. The kit supports this with no module code: when linking is configured and the module implements `startLink`, the worker publishes `link_url` (`https://<host>/link/hook`) in its protected-resource metadata, next to `asterism_scopes`. It takes effect only once an operator approves it in Asterism (see [Deploying](/orrery/guide/deploying/#accept-the-link-url-in-asterism)). Asterism accepts a `link_url` only on `https` and the default port, so the public URL must be `https` on 443.

1. Asterism redirects the browser to `GET /link/hook?state=<link-state JWT>`. The kit verifies it and redirects to Asterism's confirm endpoint, setting a short-lived PKCE cookie (the kit uses `asterism-verify`'s `verifier.link` helper for this).
2. Asterism proves the browser is the user's and sends it back to `/link/hook?code=<code>`. The kit redeems the code server to server. The result is the user's `sub` and the claims Asterism releases to this resource, which the user consented to. This is the same set the identity token carries on the fallback path, so `ctx.user.claims` looks the same to the module and identity binding works unchanged.
3. If the user already has a credential, the kit sends the browser straight back to Asterism with `outcome=linked`. Otherwise it runs `startLink` and the flow continues as on the fallback path from step 3 of [the user's flow](#the-users-flow), without a second Asterism sign-in.
4. At `/link/callback/backend` the kit stores the credential and redirects to `<issuer>/oauth/link/return` with `outcome=linked`. If anything fails once Asterism has confirmed the browser (`startLink` or `completeLink` throws, the credential cannot be stored), it redirects with `outcome=error` instead. A state or code that can't be confirmed gets a 400 page instead, since there is no confirmed flow to return to. The error text is a fixed code; the detail goes to the log. Asterism then offers the user a retry, or, if its link policy for the server is optional, to continue without linking.

A request that cannot be confirmed (bad or expired state, a forged code, a missing cookie) gets a "Cannot continue" page and nothing is linked. An unexpected error before Asterism has confirmed the browser (for example, Asterism's signing keys being unreachable) shows the "Linking failed (ref ...)" 500 page; the ref matches a log line.

The hook reports the outcome to Asterism; it does not make linking mandatory. Asterism's `required` policy shapes the user's path through Asterism only, and a user can forge the return URL. Tools still return `LinkRequired` for a user without a credential, so the fallback path stays in use for anyone who skipped or failed the hook.

The user can later see and remove the link from the Orrery console; see [Account API](/orrery/guide/account/).

## The hooks

All hooks are optional on the base class but `startLink` and `completeLink` are required when any tool needs a credential. Each is bounded by a 30 second timeout, exposed as `ctx.signal`; pass it to every `fetch` you make.

### backendName

`readonly backendName?: string`. Shown on the interstitial. Falls back to `displayName`.

### startLink(ctx)

`startLink(ctx: LinkStartContext): Promise<LinkStep>` sends the browser to the backend's own sign-in or authorization flow and returns `{ redirect }` (an `http:` or `https:` URL; anything else fails the link).

| Field                | Meaning                                                                                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.user`           | `sub` from the link state, `claims` are the claims Asterism releases to this resource (from the identity token on the /link path, or from the link redeem on the hook path). `clientId` is `undefined` and `scopes` is empty: the identity token is scopeless. |
| `ctx.callbackUrl`    | `https://<host>/link/callback/backend`. The backend must send the browser back here.                                                                                                                                                                           |
| `ctx.state`          | Generated by the kit. Send it to the backend as the OAuth `state`; the kit verifies it on the callback and fails the link on a mismatch.                                                                                                                       |
| `ctx.saveScratch(v)` | Saves a JSON value for `completeLink` (a PKCE verifier, say). Throws if `v` is not JSON-serialisable or exceeds 4096 bytes.                                                                                                                                    |
| `ctx.log`            | Logger bound to the module, hook and `sub`.                                                                                                                                                                                                                    |
| `ctx.signal`         | Aborts at the hook timeout.                                                                                                                                                                                                                                    |

Scratch is stored as JSON, so `completeLink` sees the round-tripped value (a `Date` arrives as a string). Flow records are stored unsealed in Valkey for the flow TTL, so do not keep long-lived secrets there.

### completeLink(ctx)

`completeLink(ctx: LinkCompleteContext): Promise<BackendCredential>` turns the backend callback into a credential. Throw to fail the link.

| Field                   | Meaning                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.params`            | The query parameters of the backend callback (`URLSearchParams`).                                                                                                               |
| `ctx.scratch`           | What `startLink` saved, or `undefined`.                                                                                                                                         |
| `ctx.user`              | As in `startLink`. `ctx.user.claims` holds the claims Asterism releases to this resource (from the identity token on the /link path, or from the link redeem on the hook path). |
| `ctx.callbackUrl`       | The same backend callback URL, for token exchanges that must repeat it.                                                                                                         |
| `ctx.log`, `ctx.signal` | As in `startLink`.                                                                                                                                                              |

The result is a `BackendCredential`:

| Field       | Meaning                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------- |
| `secret`    | The token or key tools will use. Required, non-empty.                                        |
| `expiresAt` | Optional `Date`. Past this instant the stored credential reads as missing.                   |
| `metadata`  | Optional JSON-compatible record stored alongside the secret (a token id, a backend user id). |

### revoke(credential, ctx)

`revoke(credential, ctx: { signal, log }): Promise<void>` is optional. It revokes the previous credential at the backend.

- It runs in two places:
  - On re-link, when a new credential replaces an existing one, and only after the new one has been stored.
  - On unlink, through `POST /account/link/revoke` ([Account API](/orrery/guide/account/)), before the stored credential is deleted.
- On re-link it is skipped when the new secret equals the old one.
- On re-link it is skipped when the old credential had expired (an expired credential reads as missing) or could not be unsealed. On unlink an unreadable credential is likewise not passed to the hook.
- It is best effort: a failure or timeout is logged; the link still succeeds, and an unlink still deletes the stored credential.

### Checking backend identity

The kit proves who the Orrery user is. It cannot know which backend account just signed in, so `completeLink` should check that the two are the same person wherever the backend lets it. Without a check, a user signed in to the wrong backend account links that account silently.

The tasks module does this for Vikunja when two optional settings are set. Vikunja copies an OIDC claim named `extra_settings_links` onto the user on every login and returns it read-only. An Authentik mapping puts a stable id in that claim's URL (`uid` query parameter), and Asterism releases the same id to Orrery in the identity token. `completeLink` reads the id from `ctx.user.claims[<IDENTITY_CLAIM>]`, fetches the Vikunja user, reads `settings.extra_settings_links[<IDENTITY_LINK_KEY>].url`, and aborts the link on any mismatch or absence. See the [tasks module](/orrery/modules/tasks/) for the settings.

## A minimal module

```ts
import { OrreryModule } from '@mahasamuha/orrery-kit';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
} from '@mahasamuha/orrery-kit';

export class NotesModule extends OrreryModule<NotesClient> {
  // ...name, displayName, scopes, createBackendClient

  override readonly backendName = 'Notes';

  override async startLink(ctx: LinkStartContext): Promise<LinkStep> {
    const url = new URL('https://notes.example.com/oauth/authorize');
    url.searchParams.set('client_id', 'orrery');
    url.searchParams.set('redirect_uri', ctx.callbackUrl);
    url.searchParams.set('state', ctx.state);
    return { redirect: url.toString() };
  }

  override async completeLink(ctx: LinkCompleteContext): Promise<BackendCredential> {
    const code = ctx.params.get('code');
    if (!code) throw new Error('callback is missing the authorization code');
    const res = await fetch('https://notes.example.com/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ code, redirect_uri: ctx.callbackUrl }),
      signal: ctx.signal,
    });
    if (!res.ok) throw new Error(`token exchange failed with ${String(res.status)}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    return {
      secret: body.access_token,
      expiresAt: new Date(Date.now() + body.expires_in * 1000),
    };
  }
}
```

An uncaught throw from a hook is shown to the user as "Linking failed ... (ref xxxxxxxx)" with a random reference; the full error chain is logged under that `ref`. Nothing from the exception reaches the browser.

## Credential expiry

A stored credential past its `expiresAt` reads as missing: the next call gets a `LinkRequired` error with a fresh link, and the old record is not revoked on re-link. A credential with no `expiresAt` never expires on the Orrery side; the backend may still reject it, which surfaces as `CredentialRejected` and also leads to a re-link.

## Routes and status codes

Each module server serves, on its public host:

| Route                     | Method | Purpose                                 |
| ------------------------- | ------ | --------------------------------------- |
| `/link?s=<id>`            | GET    | Interstitial page.                      |
| `/link/start`             | POST   | Consumes the state id, starts the flow. |
| `/link/callback/identity` | GET    | Asterism redirects here after sign-in.  |
| `/link/callback/backend`  | GET    | The backend redirects here.             |
| `/link/hook`              | GET    | Asterism's post-consent link hook.      |

| Status | Meaning                                                                                                                  |
| ------ | ------------------------------------------------------------------------------------------------------------------------ |
| `410`  | The link expired or was already used.                                                                                    |
| `400`  | Bad request, cookie or state mismatch, a `Host` that is not the module's public host, cancelled or unverifiable sign-in. |
| `403`  | Signed in as a different account than the link was issued for.                                                           |
| `405`  | Wrong method for the path; the `Allow` header names the right one.                                                       |
| `500`  | Internal error, with a `ref` that matches a log line.                                                                    |
| `501`  | `GET /link` only, when linking is not configured. The other `/link` paths answer `404` then.                             |

Mismatched or replayed callbacks consume the flow record. The user restarts from the assistant.

## Deployment requirements

- **Valkey.** Without `ORRERY_VALKEY_URL` linking is off: `GET /link` answers `501` and link errors render without a URL. With Valkey, linking is on; the worker logs "linking enabled: link client metadata served at this client id" with the `clientId`. `ORRERY_LINK_CLIENT_ID` is retired: setting it fails startup.
- **The link client.** Nothing to register in Asterism. Each module serves its client metadata (CIMD) at `GET https://<host>/link/client.json` and uses that URL as its client id: a public authorization-code client named "Orrery <module> account linking", with `https://<host>/link/callback/identity` as its only redirect URI. The response is cacheable for 5 minutes. Asterism accepts a client id URL only over https on port 443, so a local http setup cannot link against a real Asterism without a tunnel.
- **The backend's redirect URI.** Register `https://<host>/link/callback/backend` with the backend's OAuth or OIDC provider, where it needs one.
- **The link hook.** Needs Asterism with claims in its link redeem response and `@mahasamuha/asterism-verify` 0.5.0 (the kit depends on it). An operator must accept the published `link_url` in Asterism's admin page; see [Deploying](/orrery/guide/deploying/#accept-the-link-url-in-asterism). Nothing to configure on the module.
- **ACL.** The module's Valkey user needs `+getdel`: state ids and flows are consumed atomically.
- **Access logs.** Proxy access logs record `/link?s=` and the callback query strings (single-use ids, OAuth codes). Filter query strings on `/link*` where you can.

## Limits and details

| Item                    | Value                                                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook timeout            | 30 s for each of `startLink`, `completeLink`, `describeLink`, `revoke`. A hook that ignores `ctx.signal` keeps running unobserved.                             |
| Scratch                 | At most 4096 bytes of JSON.                                                                                                                                    |
| `POST /link/start` body | `application/x-www-form-urlencoded`, at most 2048 bytes. A cross-origin `Origin` header is rejected; a missing one is accepted (the `sub` match is the guard). |
| Flow cookie             | `__Host-orrery-link-<module>`, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age` equal to the flow TTL.                                                |
| Link state lifetime     | `ORRERY_LINK_TTL_MS`, default 900000.                                                                                                                          |
| Flow record lifetime    | `ORRERY_LINK_FLOW_TTL_MS`, default 600000, per phase.                                                                                                          |

The hook's return URL is built from `ORRERY_ASTERISM_ISSUER`. fastmcp keeps only one `Set-Cookie` per route response, so the hook's redirect to the backend sets the flow cookie and leaves the short-lived PKCE cookie to expire (its code is already spent); every other hook response clears it.

Linking is covered in tests by `createHttpTestServer(manifest, { link })`; see [Testing](/orrery/guide/testing/#linking-in-http-tests). The environment variables are in [Running a worker](/orrery/guide/running/#environment).
