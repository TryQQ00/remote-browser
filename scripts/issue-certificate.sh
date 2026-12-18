#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: sudo scripts/issue-certificate.sh <public-ip-or-domain> [account-email]" >&2
  exit 1
fi
if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run this script as root (it installs the Certbot deploy hook)." >&2
  exit 1
fi

host="$1"
email="${2:-}"
ipv4_regex='^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$'
domain_regex='^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$'
if [[ ! "$host" =~ $ipv4_regex && ! "$host" =~ $domain_regex ]]; then
  echo "Invalid public IPv4 address or domain: $host" >&2
  exit 1
fi

certbot_bin="${CERTBOT_BIN:-}"
if [[ -z "$certbot_bin" ]]; then
  if [[ -x /opt/certbot/bin/certbot ]]; then
    certbot_bin=/opt/certbot/bin/certbot
  elif command -v certbot >/dev/null 2>&1; then
    certbot_bin="$(command -v certbot)"
  else
    echo "Certbot 5.4+ is required. Install it first; see docs/deployment.md." >&2
    exit 1
  fi
fi

version="$("$certbot_bin" --version | awk '{print $2}')"
major="${version%%.*}"
minor="${version#*.}"
minor="${minor%%.*}"
if (( 10#${major:-0} < 5 || (10#${major:-0} == 5 && 10#${minor:-0} < 4) )); then
  echo "Certbot ${version} is too old for IP certificates over webroot; need >= 5.4." >&2
  exit 1
fi

mkdir -p /etc/letsencrypt/renewal-hooks/deploy
install -m 0755 deploy/letsencrypt/reload-nginx.sh \
  /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh

args=(
  certonly
  --non-interactive
  --agree-tos
  --webroot
  --webroot-path /var/www/html
)
if [[ -n "$email" ]]; then
  args+=(--email "$email")
else
  args+=(--register-unsafely-without-email)
fi
if [[ "$host" =~ $ipv4_regex ]]; then
  args+=(--preferred-profile shortlived --ip-address "$host")
else
  args+=(-d "$host")
fi

echo "Requesting a certificate for ${host} using an already-running HTTP ACME bootstrap."
"$certbot_bin" "${args[@]}"

echo "Certificate issued. Install the final HTTPS Nginx config for ${host}."
echo "Certbot deploy hook installed at /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh."
