#!/usr/bin/env bash
# Generates users.acl from .env (creates .env with random passwords if missing).
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -f .env ]]; then
  for v in ADMIN TRAEFIK MOD_TASKS MOD_CALENDAR CONSOLE; do
    echo "VALKEY_${v}_PASSWORD=$(openssl rand -hex 24)"
  done > .env
  echo "VIKUNJA_SECRET=$(openssl rand -hex 32)" >> .env
  chmod 600 .env
  echo "created .env"
fi
if ! grep -q '^VALKEY_CONSOLE_PASSWORD=.' .env; then
  if [[ -s .env && -n "$(tail -c1 .env)" ]]; then echo >> .env; fi
  echo "VALKEY_CONSOLE_PASSWORD=$(openssl rand -hex 24)" >> .env
  echo "appended VALKEY_CONSOLE_PASSWORD to .env"
fi
if ! grep -q '^VIKUNJA_SECRET=' .env; then
  # Keep a last line without a trailing newline intact.
  if [[ -s .env && -n "$(tail -c1 .env)" ]]; then echo >> .env; fi
  echo "VIKUNJA_SECRET=$(openssl rand -hex 32)" >> .env
  echo "appended VIKUNJA_SECRET to .env"
fi
set -a; . ./.env; set +a
: "${VALKEY_ADMIN_PASSWORD:?}" "${VALKEY_TRAEFIK_PASSWORD:?}" "${VALKEY_MOD_TASKS_PASSWORD:?}" "${VALKEY_MOD_CALENDAR_PASSWORD:?}" "${VALKEY_CONSOLE_PASSWORD:?}"
sha() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
umask 077
cat > users.acl <<EOF
user default off
user admin on #$(sha "$VALKEY_ADMIN_PASSWORD") ~* &* +@all
user traefik on #$(sha "$VALKEY_TRAEFIK_PASSWORD") resetkeys ~traefik/* resetchannels &__keyspace*:traefik* -@all +get +mget +scan +exists +psubscribe +ping +hello +client|setinfo
user mod-tasks on #$(sha "$VALKEY_MOD_TASKS_PASSWORD") resetkeys ~tasks:* ~traefik/http/services/tasks/loadbalancer/servers/* -@all +get +set +getdel +del +exists +expire +ping +hello +client|setinfo
user mod-calendar on #$(sha "$VALKEY_MOD_CALENDAR_PASSWORD") resetkeys ~calendar:* ~traefik/http/services/calendar/loadbalancer/servers/* -@all +get +set +getdel +del +exists +expire +ping +hello +client|setinfo
user console on #$(sha "$VALKEY_CONSOLE_PASSWORD") resetkeys %R~orrery/modules resetchannels -@all +hgetall +ping +hello +client|setinfo
EOF
chmod 644 users.acl
echo "wrote users.acl (admin: all keys/commands - spike only)"
sed "s|__TRAEFIK_PASSWORD__|${VALKEY_TRAEFIK_PASSWORD}|" traefik.yml.tmpl > traefik.yml
chmod 644 traefik.yml
echo "wrote traefik.yml"
