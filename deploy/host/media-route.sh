#!/usr/bin/env bash
# Optional for a host where Docker egress uses a tunnel. Only the app's
# WebRTC replies and the local coturn-to-app path need special routing.
set -euo pipefail
state=/run/rb-media-routing
remove_routes() {
  [[ -f $state ]] || return 0
  read -r edge public ports table < "$state"
  ip -4 rule del priority 92 from "$public" to "$edge" ipproto udp sport 49160-49191 dport "$ports" lookup main || true
  ip -4 rule del priority 121 from "$edge" ipproto udp sport "$ports" lookup "$table" || true
  unlink "$state"
}
if [[ ${1:-} == stop ]]; then remove_routes; exit; fi
cd /opt/remote-browser
public=$(sed -n 's/^WEBRTC_PUBLIC_IP=//p' .env)
table=${MEDIA_ROUTE_TABLE:-2026}
[[ $public =~ ^[0-9.]+$ && $table =~ ^[0-9]+$ ]]
ip -4 route show table "$table" | grep -q '^default '
count=$(docker compose config --services | grep -c '^browser-[0-9]\+$')
(( count > 0 && count <= 32 ))
ports=42001-$((42000 + count))
for i in {1..30}; do
  edge=$(docker inspect -f '{{(index .NetworkSettings.Networks "remote-browser_edge").IPAddress}}' remote-browser-app-1 2>/dev/null || :)
  if [[ $edge =~ ^[0-9.]+$ ]]; then break; fi
  sleep 1
done
[[ $edge =~ ^[0-9.]+$ ]]
if [[ -f $state ]]; then (remove_routes); fi
if ip -4 rule list | grep -qE '^(92|121):'; then echo 'Policy routing priority occupied' >&2; exit 1; fi
umask 077
echo "$edge $public $ports $table" > "$state"
trap remove_routes ERR
ip -4 rule add priority 92 from "$public" to "$edge" ipproto udp sport 49160-49191 dport "$ports" lookup main
ip -4 rule add priority 121 from "$edge" ipproto udp sport "$ports" lookup "$table"
