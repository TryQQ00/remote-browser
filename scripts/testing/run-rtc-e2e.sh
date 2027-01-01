#!/usr/bin/env bash
# Run with BROWSER_ENGINE=chrome-headed E2E_EXPECT_WEBRTC=1 npm run e2e.
# The viewer joins only the test edge. Never expose a port on the host.
set -euo pipefail
project=rb-e2e-rtc-$(date +%s)-$$
override=$(mktemp)
compose=(docker compose -p "$project" -f docker-compose.e2e.yml -f "$override")
cleanup() {
  "${compose[@]}" stop > /dev/null 2>&1 || true
  unlink "$override"
}
trap cleanup EXIT
cat >"$override" <<'YAML'
services:
  app:
    ports: !reset []
    image: remote-browser-app:${E2E_TAG:-e2e}
    environment:
      STREAM_TRANSPORT: webrtc
  browser-1:
    image: remote-browser-agent:${E2E_TAG:-e2e}
    environment:
      WEBRTC_UDP_PORT: "42001"
      WEBRTC_PUBLIC_IP: ${E2E_TEST_IP:-127.0.0.1}
    cpus: 1.15
    mem_limit: 1200m
  egress-proxy:
    image: remote-browser-egress:${E2E_EGRESS_TAG:-e2e}
YAML
if [[ -z ${E2E_TAG:-} ]]; then "${compose[@]}" build; fi
"${compose[@]}" up -d --no-build --wait app page egress-proxy
network=${project}_edge
E2E_TEST_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$network\").IPAddress}}" "${project}-app-1")
test -n "$E2E_TEST_IP"
export E2E_TEST_IP
"${compose[@]}" up -d --no-deps --no-build --wait browser-1
"${compose[@]}" exec -T browser-1 sh -ec '
  ! tr "\0" "\n" < /proc/1/environ | grep -q "^AGENT_MASTER_"
  for name in AGENT_SHARED_SECRET INTERNAL_API_SECRET; do
    tr "\0" "\n" < /proc/1/environ | grep -q "^${name}="
  done
'
printf '%s' "$E2E_ADMIN_TEMP_PASSWORD" | "${compose[@]}" exec -T app \
  node apps/server/dist/cli.js create-admin --username "${E2E_ADMIN_USERNAME:-e2e_admin}" \
  --display-name "E2E Admin" --password-stdin
docker run --rm --init --network "$network" --shm-size=512m --cap-drop=ALL \
  --security-opt=no-new-privileges:true -v "$PWD/scripts/testing:/app/scripts/testing:ro" \
  -v "$PWD/package.json:/app/package.json:ro" -e E2E_ISOLATED_RECEIVER=1 -e E2E_EXPECT_WEBRTC=1 \
  -e E2E_ADMIN_USERNAME -e E2E_ADMIN_TEMP_PASSWORD -e E2E_ADMIN_PASSWORD -e E2E_LONG_COMPUTE_MS \
  -e E2E_MOBILE="${E2E_MOBILE:-1}" --entrypoint node "remote-browser-agent:${E2E_TAG:-e2e}" \
  scripts/testing/viewer.mjs
