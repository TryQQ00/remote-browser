#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

COMPOSE=(docker compose -f docker-compose.e2e.yml)
ADMIN_TEMP_PASSWORD="${E2E_ADMIN_TEMP_PASSWORD:-E2eAdminTemp1!}"
export E2E_ADMIN_TEMP_PASSWORD="$ADMIN_TEMP_PASSWORD"
export E2E_BASE_URL="${E2E_BASE_URL:-http://localhost:3100}"
export E2E_TEST_PAGE_URL="${E2E_TEST_PAGE_URL:-http://page.test/}"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    "${COMPOSE[@]}" logs --tail=150 app browser-1 egress-proxy 2>/dev/null || true
  fi
  if [ "${E2E_KEEP_STACK:-0}" != "1" ]; then
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --build

health_url="${E2E_BASE_URL}/healthz"
for _ in $(seq 1 180); do
  if curl -fsS "$health_url" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS "$health_url" >/dev/null

printf '%s' "$ADMIN_TEMP_PASSWORD" | "${COMPOSE[@]}" exec -T app \
  node apps/server/dist/cli.js create-admin \
  --username "${E2E_ADMIN_USERNAME:-e2e_admin}" \
  --display-name "E2E Admin" \
  --password-stdin

if [ "${E2E_INSTALL_BROWSER:-0}" = "1" ]; then
  npx playwright install --with-deps chromium
fi

node scripts/testing/e2e.mjs
