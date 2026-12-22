#!/bin/sh
set -eu

# The per-slot secret pair is generated on the host from the deployment masters
# by scripts/render-slot-secrets.sh and injected through a dedicated env_file.
# The browser container never receives the deployment-wide masters.
if [ -z "${AGENT_SHARED_SECRET:-}" ] || [ -z "${INTERNAL_API_SECRET:-}" ]; then
  echo "Per-slot AGENT_SHARED_SECRET and INTERNAL_API_SECRET are required" >&2
  exit 1
fi
exec "$@"
