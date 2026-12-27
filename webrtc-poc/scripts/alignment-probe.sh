#!/bin/bash
# Viewport-alignment probe for the follow-up experiments (runs inside the
# sender container, with Chrome launched with POC_START_PAGE=...align=1).
#
# Captures:
#   capture-root-<label>.png   X root (desktop + xlogo + Chrome) -> isolation
#   win-<label>-before.png     Chrome XID window (no clicks yet)
#   cdp-page-<label>.png       Page.captureScreenshot (page only, 1280x800)
#   cdp clicks at known page coordinates through Input.dispatchMouseEvent
#   win-<label>-after.png      Chrome XID window with the click dots drawn
#   align-cdp-<label>.json     viewport/layout/click summary from cdp_control.py
#
# The host-side scripts/analyze_alignment.py finds the page rectangle from the
# fiducial strips, matches click dots to page coordinates and diffs the cropped
# window against the CDP page screenshot.
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
RESULTS="${POC_RESULTS_DIR:-/results}"
XID_FILE="${POC_XID_FILE:-/tmp/poc-chrome-xid}"
POC_DIR="${POC_DIR:-/opt/webrtc-poc}"
LABEL="${POC_ALIGN_LABEL:-align}"
CLICKS="${POC_ALIGN_CLICKS:-100,100;320,240;640,400;960,400;1200,700}"

mkdir -p "$RESULTS"
if [ ! -s "$XID_FILE" ]; then
  echo "No Chrome XID file at $XID_FILE; is the sender container ready?" >&2
  exit 1
fi
XID="$(tr -d '[:space:]' <"$XID_FILE")"
echo "[align] label=$LABEL xid=$XID clicks=$CLICKS"

capture_root() {
  gst-launch-1.0 -q \
    ximagesrc use-damage=false show-pointer=false num-buffers=1 \
    ! videoconvert ! pngenc snapshot=true \
    ! filesink location="$1"
}

capture_window() {
  gst-launch-1.0 -q \
    ximagesrc xid="$XID" use-damage=false show-pointer=false num-buffers=1 \
    ! videoconvert ! pngenc snapshot=true \
    ! filesink location="$1"
}

# Desktop + Chrome, to show that the desktop and xlogo stay outside the window.
capture_root "$RESULTS/capture-root-$LABEL.png"
# Chrome window before any clicks (fiducial strips mark the page rectangle).
capture_window "$RESULTS/win-$LABEL-before.png"

args=()
IFS=';' read -ra pairs <<<"$CLICKS"
for pair in "${pairs[@]}"; do
  args+=(--click "$pair")
done

emulate_args=()
if [ "${POC_PROBE_APPLY_EMULATION:-0}" = "1" ] && [ -n "${POC_EMULATE_VIEWPORT:-}" ]; then
  # Normally the sender entrypoint holds a long-lived CDP session with the
  # emulation override (like the production agent's Playwright CDPSession), so
  # this probe only attaches for clicks/screenshot. Setting this flag applies
  # the override in the probe session too (useful for a standalone run; note
  # that clearing a session can reset emulation).
  emulate_args=(--emulate "$POC_EMULATE_VIEWPORT" --reload)
fi

python3 "$POC_DIR/scripts/cdp_control.py" \
  "${emulate_args[@]}" \
  "${args[@]}" \
  --metrics \
  --wait-ready-ms 8000 \
  --screenshot "$RESULTS/cdp-page-$LABEL.png" \
  --json-out "$RESULTS/align-cdp-$LABEL.json" \
  >"$RESULTS/align-cdp-$LABEL.log" 2>&1

# Window after the clicks: dots must sit at the click coordinates inside the
# page rectangle, not at the Chrome UI or at a shifted position.
capture_window "$RESULTS/win-$LABEL-after.png"

# Independent geometry evidence for this window size.
xdotool getwindowgeometry --shell "$XID" >"$RESULTS/win-$LABEL-geometry.txt" 2>&1 || true
xwininfo -id "$XID" >"$RESULTS/win-$LABEL-xwininfo.txt" 2>&1 || true

ls -l "$RESULTS"/win-"$LABEL"-*.png "$RESULTS"/cdp-page-"$LABEL".png "$RESULTS"/align-cdp-"$LABEL".json
echo "[align] probe done: $LABEL"
