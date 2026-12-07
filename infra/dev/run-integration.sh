#!/usr/bin/env bash
# Brings up Valkey, runs the gated Valkey integration test, always tears the stack down.
set -euo pipefail
cd "$(dirname "$0")"
dev_dir="$PWD"
repo_root="$(cd ../.. && pwd)"

trap 'cd "$dev_dir" && docker compose down -v' EXIT

./gen-acl.sh
docker compose up -d --wait valkey

set -a
. ./.env
set +a
export ORRERY_IT_VALKEY_URL="redis://127.0.0.1:16379"
export ORRERY_IT_VALKEY_ADMIN_PASSWORD="$VALKEY_ADMIN_PASSWORD"
export ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD="$VALKEY_MOD_TASKS_PASSWORD"
export ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD="$VALKEY_MOD_CALENDAR_PASSWORD"

cd "$repo_root"
pnpm exec vitest run packages/orrery-kit/src/valkey/valkey.integration.test.ts
