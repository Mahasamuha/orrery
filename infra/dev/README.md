# infra/dev: routing spike

Throwaway environment verifying Orrery's routing design: Traefik v3.8 (Redis KV provider) reading dynamic config from Valkey 9.2;
workers write their own server keys, an admin writes routers/middlewares. `check-routing.sh` runs the checks and prints
PASS/FAIL/OBSERVED lines with measured timings. Takes about 2 minutes.

Run:

    ./gen-acl.sh && docker compose up -d && ./check-routing.sh

- `gen-acl.sh` creates `.env` (random passwords) if missing, then renders `users.acl` and `traefik.yml` (both gitignored;
  Traefik reads Valkey credentials from the static file only, since file and env sources are mutually exclusive).
- The `admin` ACL user has all keys/commands (spike only). Proxy listens on `127.0.0.1:18080` only; Valkey is not published.

Teardown: `docker compose down -v`
