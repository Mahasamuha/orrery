# @mahasamuha/orrery-module-tasks

Orrery module that fronts a Vikunja instance (tested against v2.8.0). Library only: it exports
the `tasksModule` manifest, which a worker app lists in `startOrrery({ available: [tasksModule] })`
and enables with `ORRERY_MODULES=tasks`.

Each user links their own Vikunja account (OIDC login, then a scoped API token minted on their
behalf). Tools act with that token.

## Settings

Environment variables read by the module (the kit owns the generic `ORRERY_TASKS__*` runtime keys).

| Variable                              | Required | Default | Meaning                                                                                                                                              |
| ------------------------------------- | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORRERY_TASKS__VIKUNJA_URL`           | yes      |         | Vikunja base URL, optionally with a path prefix. Must be `https:`; `http:` only for loopback or with `VIKUNJA_ALLOW_HTTP`. No query or fragment.     |
| `ORRERY_TASKS__VIKUNJA_OIDC_PROVIDER` | yes      |         | Key of the OIDC provider in Vikunja's `/api/v1/info` that Orrery drives for linking: Vikunja's own login provider (e.g. Authentik), not Asterism.    |
| `ORRERY_TASKS__VIKUNJA_ALLOW_HTTP`    | no       | unset   | Exactly `true` permits a plain-http, non-loopback URL (e.g. `http://vikunja:3456` on an internal Docker network). Any other value is a config error. |
| `ORRERY_TASKS__TOKEN_TTL_DAYS`        | no       | `90`    | Lifetime of the minted API token, integer 1-365. After expiry the user is asked to link again.                                                       |
| `ORRERY_TASKS__IDENTITY_CLAIM`        | no       | unset   | Asterism identity-token claim holding the user's stable id. Set together with `IDENTITY_LINK_KEY`.                                                   |
| `ORRERY_TASKS__IDENTITY_LINK_KEY`     | no       | unset   | Key under the Vikunja user's `extra_settings_links`, e.g. `orrery`. Not `uid`, which is the fixed URL parameter. Set together with `IDENTITY_CLAIM`. |

Invalid settings are all reported in one config error; values are never echoed. Declared as a per-key zod spec plus two rules (`tasksSettings` and `settingsRules` in `src/module.ts`). A mistyped `ORRERY_TASKS__*` variable produces a startup warning with a suggestion.

**Identity binding.** When both identity settings are set, linking checks that the Vikunja account
that logged in is the same person as the Orrery user: the account's
`settings.extra_settings_links[<IDENTITY_LINK_KEY>].url` must carry a `uid` query parameter equal
to the Asterism claim named by `IDENTITY_CLAIM`. A mismatch aborts the link. When both are unset
there is no check.

## Tools

| Tool            | Scope         | Purpose                                                          |
| --------------- | ------------- | ---------------------------------------------------------------- |
| `list_projects` | `tasks.read`  | Projects the user can access (pseudo-projects excluded).         |
| `list_tasks`    | `tasks.read`  | Tasks filtered by project, done state, text, due range.          |
| `get_task`      | `tasks.read`  | One task by numeric id.                                          |
| `create_task`   | `tasks.write` | Create a task in a project.                                      |
| `update_task`   | `tasks.write` | Partial update (read-then-write of the whole task).              |
| `complete_task` | `tasks.write` | Mark done or reopen; repeating tasks roll forward and stay open. |

Output timestamps are ISO 8601 UTC (`YYYY-MM-DDTHH:mm:ssZ`); inputs accept `Z` or an offset.

## Deployment

- `https://<host>/link/callback/backend` (the Orrery host) must be a registered redirect URI on
  the OIDC provider named by `VIKUNJA_OIDC_PROVIDER`.
- The minted API token carries `projects: [read_all]` and
  `tasks: [read_all, read_one, create, update]` (see `TOKEN_PERMISSIONS` in `src/link.ts`). It
  cannot delete tasks or touch other resources. Vikunja answers a missing permission with 401
  (code 11), which Orrery treats as a rejected credential and re-links.
- Re-linking mints a new token titled `Orrery Tasks` and leaves earlier ones in place: an API token
  can't manage tokens, and the login session used for minting is logged out straight away. Old
  tokens stop working when their TTL runs out; users can delete them sooner under Vikunja's
  settings → API tokens.

## Unlinking

The Orrery console can show and remove a user's link (kit account API). The stored credential
carries the Vikunja username, shown as "Vikunja account <username>"; links made before it was
recorded show "Vikunja account". The module has no `revoke` hook: a Vikunja API token cannot delete
tokens. Unlinking makes Orrery forget the token, but the token itself stays valid until it expires.
To cut access sooner, delete the "Orrery Tasks" token in Vikunja's settings → API tokens.

## Testing

- Unit tests (mocked): `pnpm exec vitest run --project tasks`
- Integration (real Vikunja and Valkey in Docker): `./infra/dev/run-integration.sh`
