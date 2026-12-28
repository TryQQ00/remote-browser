#!/usr/bin/env bash
# Independent headed-agent measurements. No service networks or live profiles.
set -euo pipefail
cd "$(dirname "$0")/../.."
for quota in 0.75 1 1.25 1.5 2 unlimited; do
  limits=()
  if [[ $quota != unlimited ]]; then limits=(--cpus "$quota"); fi
  id=$(docker run --rm -d --init --network none --add-host=page.test:127.0.0.1 \
    "${limits[@]}" --memory=1g --cap-drop=ALL --security-opt=no-new-privileges \
    --security-opt=seccomp=deploy/docker/chromium-seccomp.json --shm-size=256m \
    -e BROWSER_ENGINE=chrome-headed -e AGENT_SHARED_SECRET="$(openssl rand -hex 32)" \
    -e INTERNAL_API_SECRET="$(openssl rand -hex 32)" -e APP_INTERNAL_URL=http://app:3000 \
    -v "$PWD/scripts/testing/test-site:/site:ro" "${BENCH_IMAGE:-remote-browser-agent:local}")
  trap 'docker stop "$id" >/dev/null' EXIT
  sleep 2
  docker exec -i -e QUOTA="$quota" "$id" node --input-type=module < scripts/testing/cpu-sweep.mjs
  docker stop "$id" >/dev/null
  trap - EXIT
done
