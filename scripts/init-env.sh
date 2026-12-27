#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $# -ne 1 ]]; then
  echo "Usage: scripts/init-env.sh <public-ip-or-domain>" >&2
  exit 1
fi

public_host="$1"
domain_regex='^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$'
ipv4_regex='^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$'
if [[ ! "$public_host" =~ $domain_regex && ! "$public_host" =~ $ipv4_regex ]]; then
  echo "Invalid public IPv4 address or domain: $public_host" >&2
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
bot_secret="$(openssl rand -hex 32)"

sed \
  -e "s|^PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=https://${public_host}|" \
  -e "s|^AGENT_SHARED_SECRET=.*|AGENT_SHARED_SECRET=${agent_secret}|" \
  -e "s|^INTERNAL_API_SECRET=.*|INTERNAL_API_SECRET=${internal_secret}|" \
  -e "s|^BOT_INTERNAL_SECRET=.*|BOT_INTERNAL_SECRET=${bot_secret}|" \
  .env.example > .env

chmod 600 .env

if grep -q "replace-with-64-hex-characters" .env; then
  echo "Failed to replace one or more secret placeholders in .env." >&2
  exit 1
fi

bash scripts/render-slot-secrets.sh

echo "Wrote .env for https://${public_host} with fresh, non-printed secrets."
echo "Fill TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME and TELEGRAM_ADMIN_ID (optional TELEGRAM_ADMIN_USERNAME) before enabling the Telegram bot."
echo "Next: review START_URL and optional settings in .env, then start the Compose stack."
