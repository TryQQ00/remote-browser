#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $# -ne 1 ]]; then
  echo "Usage: scripts/init-env.sh <public-domain>" >&2
  exit 1
fi

domain="$1"
if [[ ! "$domain" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$ ]]; then
  echo "Invalid domain: $domain" >&2
  exit 1
fi

if [[ -f .env ]]; then
  echo ".env already exists; refusing to overwrite it." >&2
  exit 1
fi

command -v openssl >/dev/null 2>&1 || {
  echo "openssl is required to generate secrets." >&2
  exit 1
}

umask 077
agent_secret="$(openssl rand -hex 32)"
internal_secret="$(openssl rand -hex 32)"

sed \
  -e "s|^PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=https://${domain}|" \
  -e "s|^AGENT_SHARED_SECRET=.*|AGENT_SHARED_SECRET=${agent_secret}|" \
  -e "s|^INTERNAL_API_SECRET=.*|INTERNAL_API_SECRET=${internal_secret}|" \
  .env.example > .env

chmod 600 .env

if grep -q "replace-with-64-hex-characters" .env; then
  echo "Failed to replace one or more secret placeholders in .env." >&2
  exit 1
fi

echo "Wrote .env for https://${domain} with fresh, non-printed secrets."
echo "Next: review START_URL and optional settings in .env, then start the Compose stack."
