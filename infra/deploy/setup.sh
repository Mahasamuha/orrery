#!/usr/bin/env bash
# One-time (idempotent) setup: generates ./secrets (Valkey passwords, tasks seal key, users.acl).
# Never overwrites an existing secret. Delete a file yourself to regenerate it (and re-run to re-render users.acl).
set -euo pipefail
cd "$(dirname "$0")"

if [[ -f .env ]]; then
  set -a; . ./.env; set +a
fi
IMAGE="${ORRERY_IMAGE:-mahasamuha/orrery-worker:main}"
WORKER_UID=1000 # the worker and console images run as uid 1000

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
new_password secrets/valkey_console.password

if [[ -e secrets/tasks.seal.key ]]; then
  echo "kept     secrets/tasks.seal.key"
else
  # stdout is the private key, stderr the fingerprint and public key. Written under umask 077.
  docker run --rm --entrypoint orrery-keygen "$IMAGE" > secrets/tasks.seal.key.tmp
  mv secrets/tasks.seal.key.tmp secrets/tasks.seal.key
  echo "created  secrets/tasks.seal.key (fingerprint above; record it)"
fi

# Signing key for the optional Orrery console (EC P-256, PKCS#8 PEM). Only used if you run the console.
if [[ -e secrets/console_private_key.pem ]]; then
  echo "kept     secrets/console_private_key.pem"
else
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out secrets/console_private_key.pem.tmp
  mv secrets/console_private_key.pem.tmp secrets/console_private_key.pem
  echo "created  secrets/console_private_key.pem"
fi

# users.acl: SHA-256 password hashes, rendered from the password files. Principals:
#   traefik  read-only; reads traefik/* and watches its keyspace events
#   routing  writes routers and health checks (routes.sh); can also read traefik/*; used by the Valkey healthcheck
#   mod-tasks  its own state (tasks:*) and its own worker registrations
#   console  (optional console only) reads exactly one key, the module registry hash orrery/modules; it has
#            no SCAN, so it cannot see any other key name (e.g. which users linked which module)
# There is deliberately no admin user in production.
sha() { printf '%s' "$(<"$1")" | sha256sum | cut -d' ' -f1; }
cat > secrets/users.acl.tmp <<ACL
user default off
user traefik on #$(sha secrets/valkey_traefik.password) resetkeys ~traefik/* resetchannels &__keyspace*:traefik* -@all +get +mget +scan +exists +psubscribe +ping +hello +client|setinfo
user routing on #$(sha secrets/valkey_routing.password) resetkeys ~traefik/http/routers/* ~traefik/http/services/*/loadbalancer/healthCheck/* %R~traefik/* ~orrery/modules resetchannels -@all +set +del +get +scan +hset +hdel +hgetall +ping +hello +client|setinfo
user mod-tasks on #$(sha secrets/valkey_tasks.password) resetkeys ~tasks:* ~traefik/http/services/tasks/loadbalancer/servers/* -@all +get +set +getdel +del +exists +expire +ping +hello +client|setinfo
user console on #$(sha secrets/valkey_console.password) resetkeys %R~orrery/modules resetchannels -@all +hgetall +ping +hello +client|setinfo
ACL
mv secrets/users.acl.tmp secrets/users.acl
echo "rendered secrets/users.acl"

# Permissions (Docker file-based secrets are bind mounts: the host file's owner and mode are what the
# container sees, and compose's uid/gid/mode options are ignored outside Swarm).
#  - users.acl: 0644. Valkey runs as uid 999 and must read it; it holds only password hashes, and the
#    0700 directory keeps other host users out.
#  - traefik and routing passwords: 0600. Traefik runs as root and the healthcheck and routes.sh exec
#    as root in the Valkey container; root reads them regardless of owner.
#  - mod-tasks password and seal key, console password and signing key: 0600 and must be owned by
#    uid ${WORKER_UID}, which both images run as (the console's only matter with the console profile).
chmod 644 secrets/users.acl
chmod 600 secrets/valkey_traefik.password secrets/valkey_routing.password secrets/valkey_tasks.password secrets/valkey_console.password secrets/tasks.seal.key secrets/console_private_key.pem

worker_files=(secrets/valkey_tasks.password secrets/tasks.seal.key secrets/valkey_console.password secrets/console_private_key.pem)
if [[ "$(id -u)" == "$WORKER_UID" ]]; then
  echo "ok       you are uid $WORKER_UID, so the worker and console can read their secrets"
else
  cat <<MSG

Your uid is $(id -u), not $WORKER_UID: the worker and console cannot read their secrets until you run (needs root):
  sudo chown $WORKER_UID:$WORKER_UID ${worker_files[*]}
MSG
fi
