#!/bin/sh
set -eu

# The deployment-wide masters are only used to derive this slot's credentials.
# After deriving, exec Node with the masters removed from the process
# environment so a compromised browser cannot read the masters and impersonate
# another slot.
if [ -z "${AGENT_ID:-}" ]; then
  echo "AGENT_ID is required" >&2
  exit 1
fi
if [ -z "${AGENT_MASTER_SHARED_SECRET:-}" ] || [ -z "${AGENT_MASTER_INTERNAL_SECRET:-}" ]; then
  echo "AGENT_MASTER_SHARED_SECRET and AGENT_MASTER_INTERNAL_SECRET are required" >&2
  exit 1
fi

AGENT_SHARED_SECRET="$(node -e 'const c=require("node:crypto"); process.stdout.write(c.createHmac("sha256", process.env.AGENT_MASTER_SHARED_SECRET).update("agent-shared:"+process.env.AGENT_ID).digest("hex"))')"
INTERNAL_API_SECRET="$(node -e 'const c=require("node:crypto"); process.stdout.write(c.createHmac("sha256", process.env.AGENT_MASTER_INTERNAL_SECRET).update("agent-internal:"+process.env.AGENT_ID).digest("hex"))')"
export AGENT_SHARED_SECRET INTERNAL_API_SECRET
unset AGENT_MASTER_SHARED_SECRET AGENT_MASTER_INTERNAL_SECRET

exec "$@"
