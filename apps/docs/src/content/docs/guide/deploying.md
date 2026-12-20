---
title: Deploying
description: Running Orrery's tasks module on a Docker host behind Nginx Proxy Manager, with Asterism and Vikunja.
---

This page walks through the compose stack in `infra/deploy/`: Valkey, Traefik and one worker running the `tasks` module, placed behind an Nginx Proxy Manager (NPM) that already runs on the host. For what the worker itself does, see [Running a worker](/orrery/guide/running/).

```
client -> NPM (TLS, *.mcp.example.com) -> Traefik (orrery-traefik:80) -> worker (tasks:8080)
                                                  ^
                                      Valkey: routes, worker registrations, sealed credentials
```

Each module gets its own hostname, `<module>.<ORRERY_DOMAIN>`. NPM terminates TLS for the wildcard and forwards everything to Traefik, which picks the worker by `Host`. Traefik reads its routing from Valkey; workers register themselves there and Valkey also holds each user's sealed backend credential.

There is no `orrery-edge` or admin UI yet. In practice:

- With zero workers registered, Traefik answers a plain `503` for the host.
- Routes are not managed by anything automatic: `routes.sh` writes the routing keys into Valkey.
- Workers publish their scope names without descriptions, so you set the descriptions in Asterism yourself (see [Approve the resource server](#approve-the-resource-server-in-asterism)).

## Before you start

You need:

- A wildcard DNS record, `*.mcp.example.com`, pointing at the host's NPM. The examples below use `mcp.example.com` as `ORRERY_DOMAIN`, so the tasks module is `https://tasks.mcp.example.com`.
- A wildcard TLS certificate for `*.mcp.example.com` in NPM. Let's Encrypt issues wildcards only through a DNS challenge, so NPM needs an API key for your DNS provider.
- Asterism running and reachable by a public https URL, with its upstream OIDC provider working (see [Asterism's upstream provider](#asterisms-upstream-provider)).
- Vikunja running and reachable by a public https URL, with OIDC login enabled (see [Vikunja's OIDC provider](#vikunjas-oidc-provider)).
- Docker with the compose plugin on the host, and a shell on it.

One redirect URI on another system must be registered before anyone can link. It is the step most often missed: add `https://tasks.<ORRERY_DOMAIN>/link/callback/backend` to Vikunja's OIDC provider (e.g. the Authentik application); see [Vikunja's OIDC provider](#vikunjas-oidc-provider). Asterism needs no registration: each module serves its own link client document (see [The link client](#the-link-client)).

The instructions mark Authentik specifics as **In Authentik**. Anything not marked applies to any OIDC provider.

## Get the image

The stack runs `mahasamuha/orrery-worker` from Docker Hub. The image has one worker app and every module in this repo; `ORRERY_MODULES` (set to `tasks` in the compose file) selects which start.

| Tag            | Published when                                                       |
| -------------- | -------------------------------------------------------------------- |
| `main`         | Every push to `main`. Moves; fine for trying it out.                 |
| `sha-<short>`  | Same push; an immutable tag for that commit. Pin this in production. |
| `1.2.3`, `1.2` | A `v1.2.3` git tag.                                                  |
| `latest`       | A release tag without a pre-release suffix, never from `main`.       |

A pre-release tag such as `v1.2.3-rc.1` publishes only the full version. The `image` workflow builds for `linux/amd64` on every push and pull request, but pushes to Docker Hub only from `main` and tags.

To build it yourself, run `docker build -t orrery-worker .` from the repository root and set `ORRERY_IMAGE=orrery-worker` in `.env`. The image runs as uid 1000.

## OIDC provider setup

Three separate OIDC relationships are involved. Mixing them up is the commonest mistake.

| Relationship       | Who logs in                | Provider                       |
| ------------------ | -------------------------- | ------------------------------ |
| Asterism's login   | The user, at Asterism      | Asterism's upstream provider   |
| Vikunja's login    | The user, at Vikunja       | Vikunja's OIDC provider        |
| Orrery's link flow | The user, at both, in turn | Asterism first, then Vikunja's |

In many installs Asterism's and Vikunja's providers are two Authentik applications in one Authentik, which is fine.

This comes before configuring Orrery: none of it needs Orrery running, and it produces values `.env` needs (the Vikunja provider key and, with the identity binding, the claim name and link key).

### Asterism's upstream provider

This already exists if Asterism works. Orrery adds two requirements, both from the upstream OIDC provider section of [Asterism's deployment notes](https://github.com/Mahasamuha/asterism/blob/main/docs/deployment.md):

- The provider must issue refresh tokens to Asterism. Asterism asks for `offline_access` and redeems the provider's refresh token whenever a client refreshes. Without that, every refresh fails and users are asked to sign in again constantly.
- If you use the [identity binding](#optional-identity-binding), the provider must emit one extra claim holding a stable user id.

**In Authentik:** on the OAuth2/OpenID provider Asterism uses, allow the `refresh_token` grant (under Advanced protocol settings, or in the authorization flow setup, depending on the version) and add the `offline_access` scope mapping to Selected Scopes.

### Vikunja's OIDC provider

Orrery sends the user to Vikunja's own OIDC provider to log in, and Vikunja then returns the browser to Orrery with a code. Orrery hands that code to Vikunja, which does the exchange and returns a session. So Orrery never needs the provider's client secret, and the client can stay confidential in the provider.

1. **Add Orrery's callback to Vikunja's provider.** This is the provider Vikunja itself logs in with, not Asterism's. Add `https://tasks.<ORRERY_DOMAIN>/link/callback/backend` to its allowed redirect URIs, keeping Vikunja's own. Matching is exact: scheme, host, path, no trailing slash. Without it, the provider refuses the Vikunja step of every link with an invalid redirect URI error. **In Authentik:** Applications, Providers, the provider Vikunja uses, Redirect URIs: add it with matching mode "Strict".
2. Find the provider key. It is the key under `auth.openid.providers` in Vikunja's config, and Vikunja lists it in its public info endpoint:

   ```sh
   curl -s https://vikunja.example.com/api/v1/info | jq '.auth.openid_connect.providers'
   ```

   Use the `key` of the entry (for example `authentik`) as `TASKS_VIKUNJA_OIDC_PROVIDER`. A worker with a key Vikunja does not list fails at link time with "Vikunja has no OpenID provider with key ...".

3. Vikunja users with TOTP two-factor enabled cannot link: Vikunja asks for a passcode that Orrery's flow cannot supply. They must turn TOTP off in Vikunja (the provider's own second factor still applies).

### Optional: identity binding

Without this, the link relies on the user being signed in to the same account at the provider in both steps. With it, Orrery checks that the Vikunja account that logged in belongs to the same person as the Asterism user, and aborts the link on a mismatch. Both sides must carry one stable id, `request.user.uid` in the Authentik examples. The examples are for Authentik; other providers may not fully support this method, in particular building the nested `extra_settings_links` claim Vikunja needs. Without the binding, linking still works. Decide two names now, because `.env` and Asterism need them later:

| Name                                           | Example      | Used in                                                                                                           |
| ---------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------- |
| Link key: the key under `extra_settings_links` | `orrery`     | `ORRERY_TASKS__IDENTITY_LINK_KEY` in [Configure](#configure)                                                      |
| Claim name: the claim Asterism releases        | `orrery_uid` | `ORRERY_TASKS__IDENTITY_CLAIM`, and `--release-claims` when [approving](#approve-the-resource-server-in-asterism) |

**Scopes.** Authentik runs a scope mapping only when the client requests that mapping's scope, so each mapping's scope name matters:

- Asterism requests exactly `openid email profile offline_access`, with no setting to add more. A mapping on Asterism's provider under its own scope name (say `orrery`) never runs, and every link fails with `claim_missing`. Give it one of those four scope names; `profile` works, and Authentik merges it with the built-in profile mapping.
- Vikunja requests the `scope` in its provider config (`auth.openid.providers.<key>.scope`, default `openid email profile`), and Orrery's link step requests the same. If Vikunja's mapping uses its own scope name, add that scope to Vikunja's `scope` setting and restart Vikunja.
- Asterism stores only the claims in the ID token. **In Authentik:** keep "Include claims in id_token" on for Asterism's provider.

1. A property mapping on **Vikunja's** provider that sets `extra_settings_links`. Vikunja copies this claim onto the user at every OIDC login and returns it read-only. **In Authentik:** create a Scope Mapping (name it `vikunja-orrery-uid`) with an expression like this, and add it to the Vikunja provider's Selected Scopes:

   ```python
   return {
       "extra_settings_links": {
           "orrery": {
               "text": "Orrery",
               "url": f"https://authentik.example.com/if/user/?uid={request.user.uid}",
           }
       }
   }
   ```

   The key (`orrery`) is the link key: `ORRERY_TASKS__IDENTITY_LINK_KEY=orrery`, **not** `uid`. `uid` is the fixed name of the URL query parameter that carries the id; it must be in the query, not the fragment. Orrery never fetches the URL; Vikunja shows it as a link in the user's settings menu, so point it somewhere useful, such as the user's Authentik page.

2. A claim on **Asterism's** provider carrying the same id. **In Authentik:** a Scope Mapping returning `{"orrery_uid": request.user.uid}`, with a scope name Asterism requests (see Scopes above), added to the provider Asterism uses. The claim name (`orrery_uid`) is `ORRERY_TASKS__IDENTITY_CLAIM`. If your provider names the claim differently, Asterism's `OIDC_CLAIM_MAP` maps it.

   Asterism refreshes a user's stored claims only when they sign in through the provider. Anyone already signed in to Asterism must sign out and back in once before the claim exists for them.

3. Asterism releasing the claim to Orrery's tokens. That happens when you [approve the resource server](#approve-the-resource-server-in-asterism), which needs Orrery running, so it comes later.

To check it after the first link: Vikunja's settings menu shows a link named "Orrery", and the worker log names the failing part of the check:

| Reason in the `tasks` log | Meaning                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claim_missing`           | Asterism's token lacks the claim: the mapping's scope is not requested, the claim is not released, or the user has not signed in to Asterism since.  |
| `link_missing`            | Vikunja's user has no `extra_settings_links[<link key>].url` with a `uid` parameter: wrong link key, scope not requested, or the id in the fragment. |
| `mismatch`                | Both are present but differ: the two mappings emit different ids.                                                                                    |

## The link client

The link flow signs the user in at Asterism as a client. Orrery needs nothing registered for it: each module serves a client metadata document (CIMD) at `https://tasks.<ORRERY_DOMAIN>/link/client.json` and uses that URL as its client id. Asterism fetches it during the flow. The document names `https://tasks.<ORRERY_DOMAIN>/link/callback/identity` as its only redirect URI.

Asterism accepts a client id URL only over https on port 443, so a local http setup cannot link against a real Asterism without a tunnel.

## Configure

Copy the example and edit it. Compose reads `.env` from `infra/deploy/`; `setup.sh` and `routes.sh` read it too.

```sh
cd infra/deploy
cp .env.example .env
```

### Find the NPM network and CIDR

```sh
docker network ls
docker network inspect <network name> --format '{{range .IPAM.Config}}{{.Subnet}}{{"\n"}}{{end}}'
```

Pick the network NPM's container is attached to (`docker inspect <npm container>` lists them). Use its name as `NPM_NETWORK` and its IPv4 subnet as `NPM_TRUSTED_CIDR`. If NPM is on several networks, use the one that will carry the traffic to Traefik.

`.env` holds no secrets. Only the variables listed below reach the worker; compose does not forward the file wholesale.

| Variable                          | Required | Notes                                                                                                                                                                |
| --------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_DOMAIN`                   | yes      | Base domain. The tasks module is served at `https://tasks.<ORRERY_DOMAIN>`, which is also its `PUBLIC_URL` and token audience (`https://tasks.<ORRERY_DOMAIN>/mcp`). |
| `NPM_NETWORK`                     | yes      | Name of NPM's Docker network. Traefik joins it with the alias `orrery-traefik`.                                                                                      |
| `NPM_TRUSTED_CIDR`                | yes      | CIDR of that network. Only sources in it may set `X-Forwarded-*` headers on Traefik.                                                                                 |
| `ORRERY_IMAGE`                    | no       | Worker image. Default `mahasamuha/orrery-worker:main`.                                                                                                               |
| `ORRERY_ASTERISM_ISSUER`          | yes      | Asterism's public issuer URL, https, a bare origin.                                                                                                                  |
| `TASKS_VIKUNJA_URL`               | yes      | Vikunja's public URL, https.                                                                                                                                         |
| `TASKS_VIKUNJA_OIDC_PROVIDER`     | yes      | The provider key from [Vikunja's OIDC provider](#vikunjas-oidc-provider), step 2. It is Vikunja's login provider, not Asterism.                                      |
| `ORRERY_LOG_LEVEL`                | no       | `debug`, `info` (default), `warn` or `error`.                                                                                                                        |
| `ORRERY_WORKER_ID`                | no       | `[A-Za-z0-9._-]{1,128}`. Default is generated on every start.                                                                                                        |
| `ORRERY_TASKS__TOKEN_TTL_DAYS`    | no       | Lifetime of the Vikunja API tokens Orrery mints, 1-365, default 90.                                                                                                  |
| `ORRERY_TASKS__IDENTITY_CLAIM`    | no       | The claim name from [Optional: identity binding](#optional-identity-binding). Set together with the next one, or neither.                                            |
| `ORRERY_TASKS__IDENTITY_LINK_KEY` | no       | The link key from the same section, e.g. `orrery` (not `uid`). Set together with the previous one.                                                                   |

The commented-out optional variables in `.env.example` are left unset on purpose: an empty value is not the same as unset.

## Secrets

```sh
./setup.sh
```

It creates `infra/deploy/secrets/` (mode 700, gitignored) and fills it in:

| File                      | What it is                                                                  |
| ------------------------- | --------------------------------------------------------------------------- |
| `valkey_traefik.password` | Traefik's Valkey user (read-only on `traefik/*`).                           |
| `valkey_routing.password` | The user `routes.sh` and Valkey's health check use.                         |
| `valkey_tasks.password`   | The `tasks` worker's own Valkey user.                                       |
| `valkey_console.password` | The `console` Valkey user, for the optional console (see below).            |
| `tasks.seal.key`          | The module's X25519 seal private key, made by `orrery-keygen` in the image. |
| `console_private_key.pem` | An EC P-256 signing key, used only by the optional console.                 |
| `users.acl`               | Valkey's ACL file, rendered from the four passwords (hashes only).          |

Things to know:

- **Back up `tasks.seal.key`.** Every stored Vikunja credential is sealed to it. If it is lost, no credential can be read and every user has to link again. It never leaves the host and nothing logs it. The script prints its fingerprint when it makes the key; note that down to recognise it later.
- **Ownership.** The worker runs as uid 1000 and Docker file secrets keep the host file's owner and mode. If you are not uid 1000, the script prints a `sudo chown 1000:1000 ...` command for the worker's two files (`valkey_tasks.password` and `tasks.seal.key`) and the console's two (`valkey_console.password` and `console_private_key.pem`; they only matter if you run the console). Run it before starting.
- **Idempotent.** Existing files are kept ("kept" in the output) and `users.acl` is rendered again each run. To rotate a password, delete its file and run the script again, then recreate the containers.
- There is deliberately no Valkey admin user in this setup.
- **The `console` user** can run `HGETALL` on exactly one key, the module registry `orrery/modules` (below), and nothing else. It has no `SCAN`, so it cannot even list other key names. Only the optional Orrery console uses it; you can ignore it otherwise.

## Start

Approving the resource server in Asterism comes after this, once the worker is reachable.

```sh
docker compose up -d
./routes.sh tasks
./routes.sh --show
```

`routes.sh tasks` writes the router and health-check keys for `tasks.<ORRERY_DOMAIN>` into Valkey, and Traefik picks them up within a few seconds. `--show` lists everything under `traefik/`: the router (`Host(...)` rule, service, entry point), the health check, and the worker's registration under `services/tasks/loadbalancer/servers/<workerId>/url` once it is up. `./routes.sh --remove tasks` deletes the router and health check; worker registrations are the worker's own and are not touched.

`routes.sh` also maintains the module registry, a Valkey hash `orrery/modules` with one field per module (`tasks`) whose value is the module's RFC 9728 metadata URL (`https://tasks.<ORRERY_DOMAIN>/.well-known/oauth-protected-resource/mcp`). `routes.sh <module>` sets the field, `--remove` deletes it, and `--show` prints it after the `traefik/` keys. It exists so the optional Orrery console can discover modules through the `console` user without being able to scan the key space.

Check that it is healthy:

```sh
docker compose ps                  # valkey, traefik and tasks should all be "healthy"
docker compose logs tasks          # look for "module started"
docker compose logs traefik
```

Then, from a container on NPM's network, request the worker through Traefik with the module's `Host`:

```sh
docker run --rm --network <NPM_NETWORK> curlimages/curl -si \
  -H 'Host: tasks.mcp.example.com' http://orrery-traefik/health
```

Expect `200`. The same request to `/mcp` without a token returns `401`. `404` means Traefik has no router for that host; `503` means no healthy worker is registered. See [Troubleshooting](#troubleshooting).

## NPM proxy host

Add one proxy host in NPM:

| Field                               | Value                            |
| ----------------------------------- | -------------------------------- |
| Domain names                        | `*.mcp.example.com`              |
| Scheme / host / port                | `http` / `orrery-traefik` / `80` |
| SSL certificate                     | the wildcard certificate         |
| Force SSL, HTTP/2                   | on                               |
| Cache assets, Block common exploits | off (nothing here is cacheable)  |
| Access list                         | none                             |

Do not put NPM's own authentication in front of it: clients authenticate to Orrery with Asterism tokens, and the link flow redirects a browser through several hosts. NPM keeps its default `Host` forwarding, which Orrery needs (a worker rejects any `Host` other than its public hostname).

### Keep link ids out of the access logs

`GET /link?s=<id>` and the callbacks put single-use link ids and OAuth codes in the query string, and NPM logs query strings. They are single use and short lived, so this is hygiene, not an emergency. The requirement is that no access log in the path records `/link*` query strings.

In NPM, add a custom location to the proxy host: path `/link`, scheme `http`, host `orrery-traefik`, port `80`, and in that location's gear icon (advanced) put:

```
access_log off;
```

NPM renders the custom location as its own `location /link { ... }` block with a `proxy_pass` to the same upstream. Nginx matches `/link` as a prefix, so `/link/start` and the callbacks are covered. To confirm, check the generated proxy host file in the NPM container after saving, then make a link request and check that nothing was logged.

Traefik's access log (enabled in the compose file, to the container's stdout) records the request path too; assume it includes the query string. Keep Docker's log retention short for the `traefik` service, or remove `--accesslog=true` from `compose.yaml` if you do not need it.

## Approve the resource server in Asterism

Asterism only issues tokens for resource servers an admin has approved. The identifier is the module's audience, `https://tasks.<ORRERY_DOMAIN>/mcp`. Run the command inside Asterism's container:

```sh
docker compose exec asterism asterism-cli resource-server approve https://tasks.mcp.example.com/mcp
```

(Run it from Asterism's own compose directory, and use its real service name.) With the [identity binding](#optional-identity-binding), release its claim in the same command, using the claim name you chose there:

```sh
docker compose exec asterism asterism-cli resource-server approve https://tasks.mcp.example.com/mcp --release-claims orrery_uid
```

On an already approved server, `resource-server set <identifier> --release-claims orrery_uid` does the same. Users who consented before the claim was released must consent again, which means revoking their grant at Asterism's `/grants`.

Asterism fetches the module's protected-resource metadata from that public URL and refuses the server if the fetch or the checks fail, so Orrery must already be up, routed and reachable through NPM before you approve. If that hostname resolves to a private address from Asterism's container (split DNS, or a hairpin that does not work), add `--internal`, which allows private addresses for this server only.

Asterism's checks: the metadata's `resource` equals the identifier exactly, and `authorization_servers` includes Asterism's own `ISSUER_URL`. Orrery sets both from `PUBLIC_URL` and `ORRERY_ASTERISM_ISSUER`.

The worker publishes each scope's name and description in its metadata (`asterism_scopes`), and Asterism reads them at approval and shows them on the consent page. There is nothing to set by hand. To override a description, use `asterism-cli resource-server policy <identifier> <scope> --description '...'`; an override wins over the published text.

The worker also lists `offline_access` in `scopes_supported`. Clients such as Claude.ai request exactly what is listed, so listing it is what gets them a refresh token and keeps them connected. Asterism treats it as a hint only; it does not appear among the scopes.

### Accept the link URL in Asterism

A worker that has linking configured publishes a `link_url` (`https://tasks.<ORRERY_DOMAIN>/link/hook`) in its metadata, and Asterism then sends users there right after they consent, so they link during Connect. This needs Asterism with claims in its link redeem response, and an Orrery build on `@mahasamuha/asterism-verify` 0.5.0 or later.

Asterism never follows a published link URL on its own. On a first approval, the preview shows it and approving stores it. On a server that is already approved, upgrading the worker makes the new `link_url` appear as a pending change on the server's page in Asterism's admin UI ("Link URL (where users are sent after consent to link an account) added"). Check that the address is your worker's, then accept it. Accepting means trusting the worker with the browser right after consent: it can redirect the user anywhere from `startLink`. Then choose the link policy on the same page:

- `optional` (the default): if linking fails or the user cancels, Asterism offers "continue without linking". The tool call then returns the usual link, as before.
- `required`: the user can only retry or cancel. This shapes the path through Asterism only; the module still answers an unlinked user with a link, because the outcome is not authenticated.

Before accepting, make sure the claim your identity binding reads is still released to the server (`--release-claims`, above): the hook path takes its claims from Asterism's redeem response, which carries what is released, not from an identity token.

## Connect a client

Add the connector URL in your MCP client. In Claude: Settings, Connectors, Add custom connector, URL `https://tasks.<ORRERY_DOMAIN>/mcp` (or your client's equivalent). The client signs in at Asterism and asks the user to consent.

With the link URL accepted, the client's first connection sends the user to Vikunja's sign-in straight after consent, and tool calls work from the first call. Without it (or if the user skipped linking), the first tool call has no stored credential, so it returns a link to `https://tasks.<ORRERY_DOMAIN>/link?s=<id>`. The user:

1. Opens the link and sees "Link your Vikunja account to Orrery tasks" with a Continue button.
2. Signs in at Asterism (a session there may skip the password prompt).
3. Signs in to Vikunja through its OIDC provider.
4. Sees "Linked. Go back to your assistant and retry."

After that, tool calls work until the minted token expires (`ORRERY_TASKS__TOKEN_TTL_DAYS`) or is revoked, when the user gets a fresh link. The flow is described in [Linking accounts](/orrery/guide/linking/#the-users-flow).

## Verify end to end

- `docker compose ps` shows `valkey`, `traefik` and `tasks` healthy.
- `./routes.sh --show` lists the router, health check and the worker's `servers/<id>/url`.
- The curl through Traefik returns `200` on `/health` and `401` on `/mcp`.
- `https://tasks.<ORRERY_DOMAIN>/mcp` from outside gets `401` over valid TLS.
- `asterism-cli resource-server show https://tasks.<ORRERY_DOMAIN>/mcp` shows the server approved, with both scopes and descriptions.
- A connector added in a client reaches Asterism's consent page.
- The first tool call returns a link, and the link flow ends in "Linked."
- A retried tool call returns your Vikunja data.
- With identity binding on, the "Orrery" link appears in Vikunja's settings.

## Optional: the console

The stack can also run the Orrery console, where users sign in and unlink their module accounts. It is off by default and enabled with `COMPOSE_PROFILES=console` plus `ORRERY_CONSOLE_URL` in `.env`. See [The console](/orrery/guide/console/) for the steps in Asterism and NPM.

## Troubleshooting

| Symptom                                                                                     | Cause                                                                                                                      | Fix                                                                                                                                                |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `404` from Traefik                                                                          | No router for that `Host`: `routes.sh` not run, or the request's `Host` is not `<module>.<ORRERY_DOMAIN>`.                 | Run `./routes.sh tasks`, check `--show`, and check the Host header in your test.                                                                   |
| `503` from Traefik                                                                          | The router exists but no worker is registered, or its `/health` check fails.                                               | `docker compose ps` and `logs tasks`. A worker that started registers itself; one that failed to start does not.                                   |
| `401 invalid_token`, audience mismatch                                                      | The token's audience is not the worker's `AUDIENCE` (default `https://tasks.<ORRERY_DOMAIN>/mcp`).                         | Approve in Asterism with exactly that identifier. A trailing slash or a different host makes a different resource.                                 |
| `resource-server approve` fails                                                             | Metadata unreachable from Asterism, `authorization_servers` does not include Asterism's issuer, or a private address.      | Make sure Orrery is up and routed, `ORRERY_ASTERISM_ISSUER` equals Asterism's `ISSUER_URL`, and use `--internal` for private addresses.            |
| Link page says it expired (`410`)                                                           | The link id is single use and lasts 15 minutes; it was opened twice or too late.                                           | Ask the assistant to retry the tool for a new link.                                                                                                |
| "Signed in as a different account" (`403`)                                                  | The Asterism sign-in in the link flow was a different user from the one who called the tool, or the identity check failed. | Use the same account; with identity binding on, check that the Vikunja user is the same person.                                                    |
| Link fails after the Vikunja sign-in; `tasks` log says `vikunja link identity check failed` | The identity binding's check failed; the log's `reason` says which side.                                                   | See the reason table under [Optional: identity binding](#optional-identity-binding).                                                               |
| Vikunja error about `redirect_uri` mismatch                                                 | `https://tasks.<ORRERY_DOMAIN>/link/callback/backend` is not an allowed redirect URI of Vikunja's provider.                | Add it exactly (strict match).                                                                                                                     |
| Worker exits at start saying `ORRERY_LINK_CLIENT_ID is no longer used`                      | The retired variable is still in `.env`.                                                                                   | Remove it. See [Upgrading from an earlier version](#upgrading-from-an-earlier-version).                                                            |
| Worker exits at start with a `ConfigError`                                                  | A variable is missing or invalid. All problems are listed together, with did-you-mean hints for mistyped names.            | `docker compose logs tasks` and fix `.env`. See [Startup order](/orrery/guide/running/#startup-order).                                             |
| `NOAUTH` or `WRONGPASS` in a log                                                            | A secret is unreadable or does not match `users.acl`.                                                                      | Check owners and modes (the `chown` note under [Secrets](#secrets)). If you changed a password file, run `./setup.sh` and recreate the containers. |
| Traefik logs `WatchTree channel is closed`                                                  | Traefik cannot read a key under `traefik/` (a key it is not allowed to read, or a malformed one).                          | `./routes.sh --show`; remove any stray key with `--remove`. Keys Orrery writes are all readable by Traefik's user.                                 |
| Users keep being asked to sign in again at the client                                       | Asterism's provider issues no refresh token, or the client does not request `offline_access`.                              | See [Asterism's upstream provider](#asterisms-upstream-provider); check the worker's metadata lists `offline_access`.                              |

## Upgrading and backups

To upgrade, pull the new image and recreate the worker:

```sh
docker compose pull
docker compose up -d
```

If you pin `ORRERY_IMAGE` to a tag, change it first. On stop the worker deregisters, waits to drain, aborts what is still running and exits (see [Shutdown and timeouts](/orrery/guide/running/#shutdown-and-timeouts)); compose gives it 45 seconds, more than the default 30 second limit. With one worker there is a short gap while it restarts, during which Traefik answers `503`.

### Upgrading from an earlier version

Deployments from before the link client became a served document (CIMD) and the worker began publishing scope descriptions need these one-time changes:

1. Remove `ORRERY_LINK_CLIENT_ID` from `.env`. Startup fails while it is set.
2. Once a link works through the new client, delete the "Orrery link" static client in Asterism's admin UI. Users see the link consent screen once more, because the client id changed.
3. Re-approve the module's resource server in Asterism once (the `resource-server approve` command above). A changed scope description waits for the operator.
4. Descriptions set earlier with `resource-server policy ... --description` are operator overrides and keep winning. Clear them to show the published text:

```sh
docker compose exec asterism asterism-cli resource-server policy https://tasks.mcp.example.com/mcp tasks.read --no-description
docker compose exec asterism asterism-cli resource-server policy https://tasks.mcp.example.com/mcp tasks.write --no-description
```

Back up two things:

- **The secrets directory**, above all `tasks.seal.key`. Keep a copy off the host. Without the seal key the Valkey data is useless.
- **The `valkey-data` volume.** It holds the sealed credentials, with append-only persistence (AOF, fsync every second). Routes and worker registrations are in it too, but they are cheap to recreate (`routes.sh`; workers re-register on start). Stopping the stack and copying the volume is the simplest consistent backup.

Neither is a secret in the clear: stored credentials are sealed to the key, so a volume backup is only as sensitive as the key backup beside it. Do not store them together.
