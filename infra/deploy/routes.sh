#!/usr/bin/env bash
# Writes (or lists) Traefik routing keys in Valkey as the least-privileged `routing` user.
#   ./routes.sh <module>          create/refresh router + health check for <module> at <module>.<ORRERY_DOMAIN>,
#                                 and its entry in the module registry (hash orrery/modules)
#   ./routes.sh --remove <module> delete them
#   ./routes.sh --show            list keys (and values) under traefik/, then the module registry
# Worker registrations (servers/<id>/url) are written by the workers themselves.
set -euo pipefail
cd "$(dirname "$0")"
if [[ -f .env ]]; then
  set -a; . ./.env; set +a
fi

# The password is read from the secret file inside the container and handed to valkey-cli through
# REDISCLI_AUTH, so it appears in no argv. Commands arrive on stdin.
vk() { docker compose exec -T valkey sh -c \
  'REDISCLI_AUTH="$(cat /run/secrets/valkey_routing_password)" exec valkey-cli --user routing --no-auth-warning "$@"' sh "$@"; }

usage() { sed -n '2,7p' "$0" | sed 's/^# \?//' >&2; exit 2; }
valid_module() { [[ "${1:-}" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || { echo "invalid module name: ${1:-}" >&2; exit 2; }; }

case "${1:-}" in
  --show)
    vk --scan --pattern 'traefik/*' | sort | while IFS= read -r key; do
      printf '%s = %s\n' "$key" "$(vk GET "$key" </dev/null)"
    done
    echo "-- module registry (orrery/modules)"
    vk HGETALL orrery/modules </dev/null | while IFS= read -r field && IFS= read -r value; do
      printf '%s = %s\n' "$field" "$value"
    done
    ;;
  --remove)
    valid_module "${2:-}"; m="$2"
    vk DEL "traefik/http/routers/$m/rule" "traefik/http/routers/$m/service" "traefik/http/routers/$m/entryPoints/0" \
      "traefik/http/services/$m/loadbalancer/healthCheck/path" "traefik/http/services/$m/loadbalancer/healthCheck/interval" \
      "traefik/http/services/$m/loadbalancer/healthCheck/timeout"
    vk HDEL orrery/modules "$m"
    ;;
  ""|-*) usage ;;
  *)
    valid_module "$1"; m="$1"
    : "${ORRERY_DOMAIN:?set ORRERY_DOMAIN in .env}"
    vk >/dev/null <<CMDS
SET "traefik/http/routers/$m/rule" "Host(\`$m.$ORRERY_DOMAIN\`)"
SET "traefik/http/routers/$m/service" "$m"
SET "traefik/http/routers/$m/entryPoints/0" "web"
SET "traefik/http/services/$m/loadbalancer/healthCheck/path" "/health"
SET "traefik/http/services/$m/loadbalancer/healthCheck/interval" "10s"
SET "traefik/http/services/$m/loadbalancer/healthCheck/timeout" "2s"
HSET orrery/modules "$m" "https://$m.$ORRERY_DOMAIN/.well-known/oauth-protected-resource/mcp"
CMDS
    echo "routes for $m written: https://$m.$ORRERY_DOMAIN"
    ;;
esac
