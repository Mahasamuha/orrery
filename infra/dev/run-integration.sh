#!/usr/bin/env bash
# Brings up Valkey under its own compose project (orrery-it) on its own port, runs the gated
# Valkey integration test, and tears down only that project (the dev stack is untouched).
set -euo pipefail
cd "$(dirname "$0")"
dev_dir="$PWD"
repo_root="$(cd ../.. && pwd)"

project=orrery-it
port=16380
compose() { docker compose -p "$project" "$@"; }

trap 'cd "$dev_dir" && ORRERY_VALKEY_PORT=$port compose down -v' EXIT

./gen-acl.sh
ORRERY_VALKEY_PORT=$port compose up -d --wait valkey

set -a
. ./.env
set +a
export ORRERY_IT_VALKEY_URL="redis://127.0.0.1:${port}"
export ORRERY_IT_VALKEY_ADMIN_PASSWORD="$VALKEY_ADMIN_PASSWORD"
export ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD="$VALKEY_MOD_TASKS_PASSWORD"
export ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD="$VALKEY_MOD_CALENDAR_PASSWORD"

cd "$repo_root"
pnpm exec vitest run packages/orrery-kit/src/valkey/valkey.integration.test.ts
