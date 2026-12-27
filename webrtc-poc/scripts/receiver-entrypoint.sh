#!/bin/bash
# Headless Google Chrome that loads receiver.html and runs the WebRTC test.
# The page posts its report to the signalling server; the host harness waits
# for /results/report-<label>.json and then stops this container.
set -euo pipefail

URL="${POC_RECEIVER_URL:?POC_RECEIVER_URL must be set}"
LABEL="${POC_LABEL:-receiver}"
PROFILE="/tmp/chrome-receiver-${LABEL}"
rm -rf "$PROFILE"
mkdir -p "$PROFILE"

echo "[receiver] label=${LABEL}"
echo "[receiver] url=${URL%%#*} (token in fragment omitted)"

# --headless=new keeps Chrome's real WebRTC stack and proprietary H.264 decoder
# (Google Chrome, not Playwright's Chromium build). --no-sandbox is acceptable
# only in this isolated local test container.
exec google-chrome-stable \
  --headless=new \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --disable-features=WebRtcHideLocalIpsWithMdns \
  --autoplay-policy=no-user-gesture-required \
  --disable-component-update \
  --disable-background-networking \
  --disable-sync \
  --disable-default-apps \
  --disable-background-timer-throttling \
  --disable-renderer-backgrounding \
  --disable-backgrounding-occluded-windows \
  --window-size=1280,800 \
  --no-first-run \
  --no-default-browser-check \
  --user-data-dir="$PROFILE" \
  "$URL"
