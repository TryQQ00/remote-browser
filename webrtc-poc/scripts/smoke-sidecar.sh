#!/bin/bash
# Quick sidecar check: start a pipeline, print the offer, then stop after a few
# seconds. Useful for debugging the GStreamer/webrtcbin side without a viewer.
# Usage: docker exec rb-webrtc-poc-sender /opt/webrtc-poc/scripts/smoke-sidecar.sh [h264|vp8]
set -u
export DISPLAY="${DISPLAY:-:99}"
CODEC="${1:-h264}"
XID="${POC_XID:-$(cat /tmp/poc-chrome-xid 2>/dev/null || echo 0)}"
echo "[smoke] codec=$CODEC xid=$XID" >&2
{
  printf '{"cmd":"start","xid":%s,"codec":"%s","width":1280,"height":800,"fps":15,"bitrate_kbps":1500,"capture":"window","use_damage":true,"ice_transport_policy":"all"}\n' "$XID" "$CODEC"
  sleep "${SMOKE_SECONDS:-6}"
  printf '{"cmd":"stop"}\n'
  sleep 1
} | timeout 15 python3 -u /opt/webrtc-poc/webrtc_sender.py
echo "[smoke] exit=$?" >&2
