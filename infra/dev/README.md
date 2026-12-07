# infra/dev: routing spike

Throwaway environment verifying Orrery's routing design: Traefik v3.8 (Redis KV provider) reading dynamic config from Valkey 9.2;
workers write their own server keys, an admin writes routers/middlewares. `check-routing.sh` runs the checks and prints
PASS/FAIL/OBSERVED lines with measured timings. Takes about 2 minutes.

Run:

    ./gen-acl.sh && docker compose up -d && ./check-routing.sh

- `gen-acl.sh` creates `.env` (random passwords) if missing, then renders `users.acl` and `traefik.yml` (both gitignored;
  Traefik reads Valkey credentials from the static file only, since file and env sources are mutually exclusive).
- The `admin` ACL user has all keys/commands (spike only). Proxy listens on `127.0.0.1:18080` only; Valkey is published on `127.0.0.1:16379` only (for the integration tests).

Teardown: `docker compose down -v`

## Integration tests

`packages/orrery-kit/src/valkey/valkey.integration.test.ts` runs the Valkey adapters, ACLs and `startOrrery` against the
real stack. It skips unless `ORRERY_IT_VALKEY_URL` is set, so `pnpm test` stays Docker-free.

    ./run-integration.sh

The script generates the ACL, starts Valkey, exports the env below from `.env`, runs the test from the repo root, and
always runs `docker compose down -v` on exit.

- `ORRERY_IT_VALKEY_URL` (`redis://127.0.0.1:16379`)
- `ORRERY_IT_VALKEY_ADMIN_PASSWORD`
- `ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD`
- `ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD`
