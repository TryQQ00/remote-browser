#!/usr/bin/env bash
# Run as root on the VPS. Accept only simple literals for IP and secret.
set -euo pipefail
umask 077
file=${1:-.env}
ip=$(sed -n 's/^WEBRTC_PUBLIC_IP=//p' "$file")
secret=$(sed -n 's/^TURN_SECRET=//p' "$file")
[[ $ip =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && $secret =~ ^[a-fA-F0-9]{64}$ ]] ||
  { echo "Expected WEBRTC_PUBLIC_IP and TURN_SECRET (32 bytes, hex)" >&2; exit 1; }
mkdir -p .secrets
chmod 700 .secrets
tmp=$(mktemp .secrets/turn-XXXXXX)
cat > "$tmp" <<CONF
listening-ip=$ip
relay-ip=$ip
external-ip=$ip
listening-port=3478
realm=$ip
min-port=49160
max-port=49191
fingerprint
use-auth-secret
static-auth-secret=$secret
no-tls
no-dtls
no-tcp-relay
no-cli
no-multicast-peers
denied-peer-ip=0.0.0.0-255.255.255.255
denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
allowed-peer-ip=$ip
total-quota=24
user-quota=6
max-bps=850000
bps-capacity=5000000
relay-threads=2
pidfile=/tmp/turnserver.pid
userdb=/tmp/turn.sqlite
simple-log
log-file=/dev/null
no-stdout-log
CONF
chown 65534:65534 "$tmp"
chmod 400 "$tmp"
mv "$tmp" .secrets/turnserver.conf
