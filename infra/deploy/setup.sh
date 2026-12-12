#!/usr/bin/env bash
# One-time (idempotent) setup: generates ./secrets (Valkey passwords, tasks seal key, users.acl).
# Never overwrites an existing secret. Delete a file yourself to regenerate it (and re-run to re-render users.acl).
set -euo pipefail
cd "$(dirname "$0")"

if [[ -f .env ]]; then
  set -a; . ./.env; set +a
fi
IMAGE="${ORRERY_IMAGE:-mahasamuha/orrery-worker:main}"
WORKER_UID=1000 # the worker image runs as uid 1000

umask 077
mkdir -p secrets
chmod 700 secrets # keeps other host users out of the directory

new_password() { # file
  if [[ -e "$1" ]]; then echo "kept     $1"; return; fi
  printf '%s' "$(openssl rand -hex 24)" > "$1"
  echo "created  $1"
}
new_password secrets/valkey_traefik.password
new_password secrets/valkey_routing.password
new_password secrets/valkey_tasks.password

if [[ -e secrets/tasks.seal.key ]]; then
  echo "kept     secrets/tasks.seal.key"
else
  # stdout is the private key, stderr the fingerprint and public key. Written under umask 077.
  docker run --rm --entrypoint orrery-keygen "$IMAGE" > secrets/tasks.seal.key.tmp
  mv secrets/tasks.seal.key.tmp secrets/tasks.seal.key
  echo "created  secrets/tasks.seal.key (fingerprint above; record it)"
fi

# users.acl: SHA-256 password hashes, rendered from the password files. Principals:
#   traefik  read-only; reads traefik/* and watches its keyspace events
#   routing  writes routers and health checks (routes.sh); can also read traefik/*; used by the Valkey healthcheck
#   mod-tasks  its own state (tasks:*) and its own worker registrations
# There is deliberately no admin user in production.
sha() { printf '%s' "$(<"$1")" | sha256sum | cut -d' ' -f1; }
cat > secrets/users.acl.tmp <<ACL
user default off
user traefik on #$(sha secrets/valkey_traefik.password) resetkeys ~traefik/* resetchannels &__keyspace*:traefik* -@all +get +mget +scan +exists +psubscribe +ping +hello +client|setinfo
user routing on #$(sha secrets/valkey_routing.password) resetkeys ~traefik/http/routers/* ~traefik/http/services/*/loadbalancer/healthCheck/* %R~traefik/* resetchannels -@all +set +del +get +scan +ping +hello +client|setinfo
user mod-tasks on #$(sha secrets/valkey_tasks.password) resetkeys ~tasks:* ~traefik/http/services/tasks/loadbalancer/servers/* -@all +get +set +getdel +del +exists +expire +ping +hello +client|setinfo
ACL
mv secrets/users.acl.tmp secrets/users.acl
echo "rendered secrets/users.acl"

# Permissions (Docker file-based secrets are bind mounts: the host file's owner and mode are what the
# container sees, and compose's uid/gid/mode options are ignored outside Swarm).
#  - users.acl: 0644. Valkey runs as uid 999 and must read it; it holds only password hashes, and the
#    0700 directory keeps other host users out.
#  - traefik and routing passwords: 0600. Traefik runs as root and the healthcheck and routes.sh exec
#    as root in the Valkey container; root reads them regardless of owner.
#  - mod-tasks password and seal key: 0600 and must be owned by uid ${WORKER_UID} (the worker's uid).
chmod 644 secrets/users.acl
chmod 600 secrets/valkey_traefik.password secrets/valkey_routing.password secrets/valkey_tasks.password secrets/tasks.seal.key

worker_files=(secrets/valkey_tasks.password secrets/tasks.seal.key)
if [[ "$(id -u)" == "$WORKER_UID" ]]; then
  echo "ok       you are uid $WORKER_UID, so the worker can read its secrets"
else
  cat <<MSG

Your uid is $(id -u), not $WORKER_UID: the worker cannot read its secrets until you run (needs root):
  sudo chown $WORKER_UID:$WORKER_UID ${worker_files[*]}
MSG
fi
