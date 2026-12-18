#!/usr/bin/env bash
set -euo pipefail

if [[ -x /opt/certbot/bin/certbot ]]; then
  certbot_bin=/opt/certbot/bin/certbot
elif command -v certbot >/dev/null 2>&1; then
  certbot_bin="$(command -v certbot)"
else
  echo "certbot not found" >&2
  exit 1
fi

exec "$certbot_bin" renew --quiet
