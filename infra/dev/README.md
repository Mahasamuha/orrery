# infra/dev: routing spike

Throwaway environment verifying Orrery's routing design: Traefik v3.8 (Redis KV provider) reading dynamic config from Valkey 9.2;
workers write their own server keys, an admin writes routers/middlewares. `check-routing.sh` runs the checks and prints
PASS/FAIL/OBSERVED lines with measured timings. Takes about 2 minutes.

Run:

    ./gen-acl.sh && docker compose up -d && ./check-routing.sh

- `gen-acl.sh` creates `.env` (random passwords) if missing, then renders `users.acl` and `traefik.yml` (both gitignored;
  Traefik reads Valkey credentials from the static file only, since file and env sources are mutually exclusive).
- `gen-acl.sh` also adds a `console` user (`VALKEY_CONSOLE_PASSWORD`; appended to an existing `.env`): `HGETALL` on the `orrery/modules` hash only. `check-routing.sh` verifies it is refused `SCAN`, other keys and writes.
- The `admin` ACL user has all keys/commands (spike only). Proxy listens on `127.0.0.1:18080` only; Valkey is published on `127.0.0.1:${ORRERY_VALKEY_PORT:-16379}` only (for the integration tests).

Teardown: `docker compose down -v`

## Integration tests

Every `*.integration.test.ts` in the workspace runs against the real stack:

- `packages/orrery-kit/src/valkey/valkey.integration.test.ts`: the Valkey adapters, ACLs and `startOrrery`.
- `modules/tasks/src/vikunja.integration.test.ts`: token minting, least privilege, identity binding and every tool
  against Vikunja (see below).

Each skips unless its URL variable is set, so `pnpm test` stays Docker-free.

    ./run-integration.sh

The script runs under its own compose project (`orrery-it`) on host ports 16380 (Valkey, `ORRERY_VALKEY_PORT`; the dev
stack defaults to 16379) and 13457 (Vikunja, `ORRERY_VIKUNJA_PORT`; dev 13456), so it can run alongside a live dev
stack. It generates the ACL (reusing `.env`), starts Valkey and Vikunja, waits up to 60 s for Vikunja's `/api/v1/info`,
exports the env below, runs `vitest run integration.test` from the repo root, and on exit runs
`docker compose -p orrery-it down -v`, which removes only its own containers and volumes.

- `ORRERY_IT_VALKEY_URL` (`redis://127.0.0.1:16380`)
- `ORRERY_IT_VALKEY_ADMIN_PASSWORD`
- `ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD`
- `ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD`
- `ORRERY_IT_VIKUNJA_URL` (`http://127.0.0.1:13457`)

`ORRERY_IT_REQUIRED=1` turns a missing `ORRERY_IT_VALKEY_URL` or `ORRERY_IT_VIKUNJA_URL` into a failure instead of a
skip. CI sets it.

CI: `.github/workflows/integration.yml` installs dependencies, builds and runs
`./infra/dev/run-integration.sh` with `ORRERY_IT_REQUIRED=1`, only when the kit, a module, the worker,
`infra/dev` or a root build file changes.

## Vikunja

A dev/integration Vikunja (`vikunja/vikunja:2.8.0`, digest-pinned) backs the tasks module tests. SQLite on the named
volume `vikunja-db`, registration enabled, published on `127.0.0.1:${ORRERY_VIKUNJA_PORT:-13456}` only (container port 3456);
`VIKUNJA_SERVICE_PUBLICURL` follows that port.

- `VIKUNJA_SECRET` in `.env` (the JWT signing secret, passed as `VIKUNJA_SERVICE_SECRET`). `gen-acl.sh` creates it, or
  appends it to an existing `.env` that lacks it.
- The image has no shell, so there is no in-container healthcheck; poll `http://127.0.0.1:13456/api/v1/info` for 200.
- The compose file runs it as root (`user: '0:0'`): the image runs as uid 1000 but its data directories are root-owned, so
  fresh named volumes are unwritable otherwise. Dev only.

`run-integration.sh` also starts Vikunja (project `orrery-it`, host port 13457 via `ORRERY_VIKUNJA_PORT`), waits up to 60 s
for `/api/v1/info`, exports `ORRERY_IT_VIKUNJA_URL` (`http://127.0.0.1:13457`), and runs every `*.integration.test.ts` in
the workspace (`vitest run integration.test`). Both services are removed on exit.
