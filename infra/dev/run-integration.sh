#!/usr/bin/env bash
# Brings up Valkey and Vikunja under their own compose project (orrery-it) on their own ports,
# runs every *.integration.test.ts in the workspace, and tears down only that project
# (the dev stack is untouched).
set -euo pipefail
cd "$(dirname "$0")"
dev_dir="$PWD"
repo_root="$(cd ../.. && pwd)"

project=orrery-it
port=16380
vikunja_port=13457
compose() { docker compose -p "$project" "$@"; }

trap 'cd "$dev_dir" && ORRERY_VALKEY_PORT=$port ORRERY_VIKUNJA_PORT=$vikunja_port compose down -v' EXIT

./gen-acl.sh
export ORRERY_VALKEY_PORT=$port ORRERY_VIKUNJA_PORT=$vikunja_port
compose up -d --wait valkey
compose up -d vikunja

# The Vikunja image has no shell, so readiness is polled from the host.
vikunja_url="http://127.0.0.1:${vikunja_port}"
ready=0
for _ in $(seq 1 60); do
  if [[ "$(curl -s -o /dev/null -w '%{http_code}' "${vikunja_url}/api/v1/info" || true)" == "200" ]]; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  echo "Vikunja did not return 200 from ${vikunja_url}/api/v1/info within 60s" >&2
  compose logs vikunja >&2 || true
  exit 1
fi

set -a
. ./.env
set +a
export ORRERY_IT_VALKEY_URL="redis://127.0.0.1:${port}"
export ORRERY_IT_VALKEY_ADMIN_PASSWORD="$VALKEY_ADMIN_PASSWORD"
export ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD="$VALKEY_MOD_TASKS_PASSWORD"
export ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD="$VALKEY_MOD_CALENDAR_PASSWORD"
export ORRERY_IT_VIKUNJA_URL="$vikunja_url"

cd "$repo_root"
pnpm exec vitest run integration.test
