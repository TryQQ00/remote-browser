#!/bin/bash
# Capture the X root window (includes the fluxbox desktop + xlogo) and the
# Chrome window alone (ximagesrc xid=...), then record the evidence files.
#
# Run inside the sender container:
#   docker exec rb-webrtc-poc-sender /opt/webrtc-poc/scripts/capture-isolation.sh
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
RESULTS="${POC_RESULTS_DIR:-/results}"
XID_FILE="${POC_XID_FILE:-/tmp/poc-chrome-xid}"

mkdir -p "$RESULTS"
if [ ! -s "$XID_FILE" ]; then
  echo "No Chrome XID file at $XID_FILE; is the sender container ready?" >&2
  exit 1
fi
XID="$(tr -d '[:space:]' <"$XID_FILE")"
echo "Capturing XID=$XID (window only) and root window (desktop) into $RESULTS"

# Root window: 1920x1080 Xvfb desktop, Chrome, xlogo and fluxbox toolbar.
gst-launch-1.0 -q \
  ximagesrc use-damage=false show-pointer=false num-buffers=1 \
  ! videoconvert ! pngenc snapshot=true \
  ! filesink location="$RESULTS/capture-root.png"

# Chrome window only: must be exactly the Chrome client window, no desktop.
gst-launch-1.0 -q \
  ximagesrc xid="$XID" use-damage=false show-pointer=false num-buffers=1 \
  ! videoconvert ! pngenc snapshot=true \
  ! filesink location="$RESULTS/capture-window.png"

# Also grab the window via XGetImage directly for a second, independent check
# of the geometry (uses the same XID we pass to ximagesrc).
if command -v xwd >/dev/null 2>&1; then
  xwd -id "$XID" -silent -out "$RESULTS/chrome-window.xwd" 2>/dev/null || true
fi

printf '%s\n' "$XID" >"$RESULTS/captured-xid.txt"
ls -l "$RESULTS"/capture-*.png >"$RESULTS/capture-files.txt"
echo "done"
