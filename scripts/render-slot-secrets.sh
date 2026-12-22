#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $# -gt 1 ]]; then
  echo "Usage: scripts/render-slot-secrets.sh [slot-count]" >&2
  exit 1
fi
slot_count="${1:-32}"
if [[ ! "$slot_count" =~ ^[0-9]+$ ]] || (( slot_count < 1 || slot_count > 32 )); then
  echo "Slot count must be an integer from 1 to 32." >&2
  exit 1
fi
if [[ ! -f .env ]]; then
  echo ".env is missing; run scripts/init-env.sh first." >&2
  exit 1
fi
command -v openssl >/dev/null 2>&1 || {
  echo "openssl is required for per-slot secret derivation." >&2
  exit 1
}

shared_master="$(sed -n 's/^AGENT_SHARED_SECRET=//p' .env | head -1)"
internal_master="$(sed -n 's/^INTERNAL_API_SECRET=//p' .env | head -1)"
if [[ ${#shared_master} -lt 32 || ${#internal_master} -lt 32 ]]; then
  echo "AGENT_SHARED_SECRET or INTERNAL_API_SECRET is missing/too short in .env." >&2
  exit 1
fi

umask 077
install -d -m 700 .secrets
for number in $(seq 1 "$slot_count"); do
  shared="$(printf '%s' "agent-shared:slot-${number}" \
    | openssl dgst -sha256 -hmac "$shared_master" -hex | awk '{print $NF}')"
  internal="$(printf '%s' "agent-internal:slot-${number}" \
    | openssl dgst -sha256 -hmac "$internal_master" -hex | awk '{print $NF}')"
  if [[ ! "$shared" =~ ^[0-9a-f]{64}$ || ! "$internal" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Unexpected derivation output for slot ${number}." >&2
    exit 1
  fi
  target=".secrets/agent-slot-${number}.env"
  temporary=".secrets/.agent-slot-${number}.env.tmp"
  printf 'AGENT_SHARED_SECRET=%s\nINTERNAL_API_SECRET=%s\n' "$shared" "$internal" > "$temporary"
  mv "$temporary" "$target"
done
chmod 600 .secrets/*.env

echo "Wrote .secrets/agent-slot-*.env for ${slot_count} slots (secrets not printed)."
