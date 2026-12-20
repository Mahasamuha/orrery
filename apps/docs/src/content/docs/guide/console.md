---
title: The console
description: The optional Orrery console, where users sign in through Asterism and unlink their module accounts. What it does, how to deploy it, and what each card state means.
---

The console is a small web app for the people who use Orrery, not for the assistants. A user signs in through Asterism and sees one card per module, with the account they linked. They can unlink it. Linking itself still happens from the assistant, the first time a tool needs it.

It is optional. Without it, workers behave as before and nothing else changes.

## What it does and does not do

- It has one role, **account**: show a user's link state per module, and remove a link. The role is `CONSOLE_ROLE=account`, which is also the default. An `admin` role (operator tasks) is planned and not built; setting it is a startup error.
- It never holds a user's backend credential. For each action it asks Asterism for a short-lived token scoped to one module and calls that module's [account API](/orrery/guide/account/). The module reads and deletes the credential.
- It stores nothing. Sessions live in the console's memory.
- It cannot be used by an assistant: the tokens it obtains are delegated to the console and carry the `account` scope, which no MCP client is ever granted.

## How it finds modules

`routes.sh` writes each module's entry into the registry, the Valkey hash `orrery/modules` (module name to its RFC 9728 metadata URL). The console reads that hash, fetches each module's metadata, and shows the modules that publish an `orrery_account_endpoint`. A module whose worker has no `ORRERY_CONSOLE_URL` has no such endpoint and shows as not offering account management.

The console connects to Valkey as the `console` user, which `setup.sh` creates. That user may run `HGETALL` on `orrery/modules` and nothing else: no `SCAN`, no other key. This is deliberate. Key names under the module state include which users linked which module, and a scan would reveal them.

## Signing in

The console is an OAuth client of Asterism and also a resource server of its own.

- **Client.** Its client ID is `<console origin>/client.json`, a client ID metadata document (CIMD) that the console serves itself. It authenticates with `private_key_jwt`, signing with the key in `CONSOLE_PRIVATE_KEY_FILE`. The public half is published in the same document.
- **Resource.** The user's access token is issued for the console's own origin, with the scope `console`. The console publishes its metadata at `<console origin>/.well-known/oauth-protected-resource`, and Asterism must approve it as a resource server (below).
- **Per module.** To act on a module, the console exchanges the user's token (RFC 8693) for one whose audience is that module and whose scope is `account`. Asterism only does this where an operator added an exchange policy.
- **Sessions.** The browser holds an opaque cookie; tokens stay on the server. Sessions are in memory, so restarting the console signs everyone out. Signing in again shows Asterism's consent page once more, because Asterism never skips consent, and the user clicks Approve. With a live Asterism session that is a redirect and one click.

## Configuration

Set on the `console` service. The compose file fills in everything except the public URL and the optional log level.

| Variable                       | Default   | Meaning                                                                                                                                       |
| ------------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONSOLE_PUBLIC_URL`           | required  | The console's public URL, absolute https (http only on a loopback host). Reduced to its origin. Must equal the workers' `ORRERY_CONSOLE_URL`. |
| `CONSOLE_ASTERISM_ISSUER`      | required  | Asterism's issuer URL, absolute https (http only on loopback). Trailing slashes are removed.                                                  |
| `CONSOLE_PRIVATE_KEY_FILE`     | required  | Path to the signing key: EC P-256, PKCS#8 PEM. `setup.sh` generates it.                                                                       |
| `CONSOLE_VALKEY_URL`           | required  | `redis://` or `rediss://` URL of Valkey, without credentials.                                                                                 |
| `CONSOLE_VALKEY_USER`          | `console` | Valkey user.                                                                                                                                  |
| `CONSOLE_VALKEY_PASSWORD_FILE` | required  | Path to a file holding that user's password.                                                                                                  |
| `CONSOLE_PORT`                 | `8080`    | Port to listen on, 1 to 65535.                                                                                                                |
| `CONSOLE_HOST`                 | `0.0.0.0` | Address to bind.                                                                                                                              |
| `CONSOLE_LOG_LEVEL`            | `info`    | `debug`, `info`, `warn` or `error`.                                                                                                           |
| `CONSOLE_ROLE`                 | `account` | Only `account` exists.                                                                                                                        |

Like the worker, the console lists every problem in one startup error and never prints a secret.

## Deploying

The console image is `mahasamuha/orrery-console`, built by the same kind of workflow as the worker's, with the same tags. Compose runs it only under the `console` profile. You need the [stack from Deploying](/orrery/guide/deploying/) running first, and `setup.sh` already run (it creates the console's signing key and Valkey user). If the stack was set up before the console existed, do [Upgrading an existing deployment](#upgrading-an-existing-deployment) first.

1. **Enable it.** In `infra/deploy/.env`, set the console's public URL and the profile:

   ```sh
   ORRERY_CONSOLE_URL=https://console.example.com
   COMPOSE_PROFILES=console
   ```

   `ORRERY_CONSOLE_URL` serves both sides: the console's own public URL and the value the workers use to accept the console. They must be identical. Then `docker compose up -d`. If the variable is missing, the console exits at start and says so in `docker compose logs console`.

2. **NPM proxy host.** Add a proxy host for the console's hostname, forwarding to `orrery-console` port `8080` (the alias on NPM's network), with a TLS certificate. It is a separate host from the `*.mcp` wildcard, because the wildcard goes to Traefik.

3. **Approve the console in Asterism.** The identifier is the console's origin exactly, with no path and no trailing slash. Asterism fetches `<origin>/.well-known/oauth-protected-resource` and checks it, so the console must already be running and reachable.

   ```sh
   docker compose exec asterism asterism-cli resource-server approve https://console.example.com
   ```

4. **Allow the console to act on each module.** In Asterism's admin UI, open the console's resource server (the one approved in step 3, the actor) and add a policy in its Token exchange section:

   | Field           | Value                                                                  |
   | --------------- | ---------------------------------------------------------------------- |
   | Target          | the module's resource, for example `https://tasks.mcp.example.com/mcp` |
   | Actor client ID | `https://console.example.com/client.json`                              |
   | Scope           | `account`                                                              |

   Repeat for every module you want the console to manage.

5. **Restart the workers** so they pick up `ORRERY_CONSOLE_URL` (`docker compose up -d` recreates `tasks` when the variable changed). The module's metadata now lists the `account` scope in `asterism_scopes` and an `orrery_account_endpoint`. Asterism holds changed metadata until an operator accepts it, so accept the change on the resource server's page.

6. **Sign in.** Users open the console URL, sign in through Asterism, and approve the console on the consent page.

### Upgrading an existing deployment

A stack set up before the console existed has no console secrets, no `console` Valkey user and an empty module registry. Do this once, from `infra/deploy/` with the updated files checked out, before step 1 above:

1. **Run `./setup.sh` again.** It keeps every existing secret, creates `valkey_console.password` and `console_private_key.pem`, and renders `users.acl` again with the `console` user.
2. **Fix ownership.** If you are not uid 1000, run the `sudo chown 1000:1000 ...` command the script prints. It now lists the console's two files as well as the worker's.
3. **Restart Valkey** so it reads the new `users.acl`. Valkey only loads the ACL file at start, and the stack has no admin user to run `ACL LOAD`. Data persists in the `valkey-data` volume. Expect a short outage; afterwards check `docker compose ps` shows the worker healthy again.

   ```sh
   docker compose restart valkey
   ```

4. **Fill the module registry.** Run `./routes.sh <module>` for every module already deployed, for example `./routes.sh tasks`. Existing routes are rewritten unchanged and the registry entry is added. `./routes.sh --show` should list the module under `orrery/modules`. Skipping this leaves the console showing "No modules are registered."

Then continue with step 1.

Local development has one limit: Asterism only accepts an https client ID, so a console on `http://localhost` cannot sign in against a real Asterism. It starts and serves its pages, and its tests run, but the sign-in round trip needs an https origin.

## What users see

One card per module, titled with the module's display name.

| Card                                                            | Meaning                                                                                                                                 |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| The link's label, an expiry date and **Unlink**                 | Linked. Unlink removes the stored credential. If the module cannot revoke at the backend, the card says to also delete the token there. |
| "Not linked." and "Linking happens from your assistant"         | No credential is stored for this user.                                                                                                  |
| "Grant the console access to this module." and **Grant access** | Asterism needs the user's consent for the console to act on this module. The button signs in again.                                     |
| "Your session needs to be renewed." and **Sign in again**       | The session's token is too close to expiry to exchange.                                                                                 |
| "Not set up for the console yet"                                | No exchange policy for this module.                                                                                                     |
| "This module doesn't accept the console"                        | The module refused the console's token.                                                                                                 |
| "This module doesn't offer account management."                 | The module publishes no account endpoint.                                                                                               |
| "Unavailable right now."                                        | The module, Asterism or Valkey could not be reached, or the module's metadata is invalid. Retried on the next page view.                |

"No modules are registered." means the `orrery/modules` hash is empty: run `./routes.sh <module>`.

## Troubleshooting

| Symptom                                               | Cause                                                                                                       | Fix                                                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Console exits at start with a `ConfigError`           | `ORRERY_CONSOLE_URL` unset (or another variable invalid). All problems are listed together.                 | `docker compose logs console`, fix `.env`.                                                                                       |
| Console restarts or logs `valkey client error`        | Valkey unreachable, or the `console` user's password does not match `secrets/users.acl`.                    | Check that `valkey` is healthy; re-run `setup.sh` after changing the password so `users.acl` is re-rendered, and restart Valkey. |
| Permission denied reading a secret                    | The key or password file is not readable by uid 1000, the image's user.                                     | `sudo chown 1000:1000 secrets/console_private_key.pem secrets/valkey_console.password`.                                          |
| Sign-in fails right after redirecting to Asterism     | The console is not approved as a resource server, or approved under a different identifier.                 | Approve exactly the console's origin (step 3).                                                                                   |
| Consent page appears on every sign-in                 | Expected. Asterism never skips consent, and sessions are in memory, so a restart signs everyone out.        | Nothing to fix.                                                                                                                  |
| Card: "Not set up for the console yet"                | No exchange policy for that module, or one whose actor, target, client ID or scope does not match.          | Add or correct the rule (step 4). The client ID must be `<console origin>/client.json`.                                          |
| Card: "This module doesn't accept the console"        | The worker's `ORRERY_CONSOLE_URL` differs from the console's origin, or the worker was not restarted.       | Use one value for both and recreate the workers.                                                                                 |
| Card: "This module doesn't offer account management." | The worker has no `ORRERY_CONSOLE_URL`, or Asterism still holds the old metadata.                           | Set it, restart, and accept the metadata change.                                                                                 |
| Card: "Grant the console access to this module."      | The user has not consented to the console acting on that module.                                            | Click Grant access and approve.                                                                                                  |
| Card: "Unavailable right now."                        | Module down or unreachable from the console, Asterism's token endpoint failing, or invalid module metadata. | `docker compose logs console`: a refused exchange or failed call is logged with the module name.                                 |
