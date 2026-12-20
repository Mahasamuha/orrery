# Orrery production stack

Docker Compose stack for a host that already runs Nginx Proxy Manager (NPM): Valkey, Traefik and one
worker running the `tasks` module. NPM terminates TLS and forwards `*.mcp.<domain>` to Traefik over
its Docker network. Vikunja and Asterism are reached by their public URLs.

- `compose.yaml`: the stack (images pinned by digest; secrets are Docker file secrets)
- `valkey.conf`: Valkey config (keyspace events, AOF, ACL file)
- `.env.example`: settings you edit (no secrets)
- `setup.sh`: generates `secrets/` (passwords, seal key, console signing key, `users.acl`); never overwrites
- `routes.sh`: writes the Traefik router and health check for a module, plus its entry in the module registry (hash `orrery/modules`: module name to its RFC 9728 metadata URL); `--show` lists keys and the registry
- Valkey user `console`: read-only on `orrery/modules` and nothing else, for the optional Orrery console
- `console` service (compose profile `console`, off by default): the optional console. Set `ORRERY_CONSOLE_URL` and `COMPOSE_PROFILES=console` in `.env`; setup in https://mahasamuha.github.io/orrery/guide/console/

Full guide: https://mahasamuha.github.io/orrery/guide/deploying/

Quick start. First do the guide's OIDC provider setup, because `.env` needs Vikunja's provider
key. Approve the resource server in Asterism last, once the module is reachable. The link client
needs no setup: each module serves its own at `/link/client.json`.

```sh
cp .env.example .env     # edit: domain, NPM network and CIDR, issuer, Vikunja
./setup.sh               # prints a chown command if you are not uid 1000
docker compose up -d
./routes.sh tasks        # then add the NPM wildcard proxy host -> orrery-traefik:80
```
