#!/bin/bash
# Starts the sender side of the isolated WebRTC PoC:
#   Xvfb :99 -> fluxbox -> desktop-only xlogo -> Google Chrome (1600x1000)
#   plus the local signalling harness (signal_server.py).
#
# The Xvfb/fluxbox/Chrome flags mirror deploy/docker/browser-agent-entrypoint.sh
# and services/browser-agent/src/externalChrome.ts where practical. The PoC
# runs Chrome as root with --no-sandbox because it is a local test container;
# production keeps its user-namespace sandbox + seccomp profile and must NOT
# copy this flag.
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime}"
export POC_PORT="${POC_PORT:-8080}"
export POC_RESULTS_DIR="${POC_RESULTS_DIR:-/results}"
export POC_XID_FILE="${POC_XID_FILE:-/tmp/poc-chrome-xid}"
export POC_DIR="${POC_DIR:-/opt/webrtc-poc}"
# Follow-up experiment knobs (production parity by default):
#   POC_WINDOW_SIZE       Chrome --window-size (default 1600,1000 like production)
#   POC_EMULATE_VIEWPORT  if set (e.g. 1280x800), apply the production agent's
#                         Emulation.setDeviceMetricsOverride via CDP after launch
#   POC_START_PAGE        page/path loaded in Chrome (default sender page)
POC_WINDOW_SIZE="${POC_WINDOW_SIZE:-1600,1000}"
POC_EMULATE_VIEWPORT="${POC_EMULATE_VIEWPORT:-}"
POC_START_PAGE="${POC_START_PAGE:-sender.html?animation=1&marker=1&markerMs=${POC_MARKER_MS:-700}}"
case "$POC_START_PAGE" in
  http://* | https://*) START_URL="$POC_START_PAGE" ;;
  *) START_URL="http://127.0.0.1:${POC_PORT}/${POC_START_PAGE}" ;;
esac
POC_TOKEN="${POC_TOKEN:?POC_TOKEN must be set}"

mkdir -p "$POC_RESULTS_DIR" /tmp/.X11-unix "$XDG_RUNTIME_DIR"
chmod 1777 /tmp/.X11-unix
chmod 700 "$XDG_RUNTIME_DIR"
rm -f "$POC_XID_FILE" /tmp/poc-ready /tmp/poc-chrome.pid

echo "[sender] starting Xvfb ${DISPLAY} (1920x1080x24)"
Xvfb "$DISPLAY" -screen 0 1920x1080x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

display_number="${DISPLAY#:}"
i=0
while [ ! -S "/tmp/.X11-unix/X${display_number}" ] && [ "$i" -lt 100 ]; do
  i=$((i + 1))
  sleep 0.1
done
if [ ! -S "/tmp/.X11-unix/X${display_number}" ]; then
  echo "[sender] Xvfb did not become ready" >&2
  cat /tmp/xvfb.log >&2 || true
  exit 1
fi

# A window manager is required for Chrome's normal (non-kiosk) window to map
# and for production parity (browser-agent-entrypoint.sh starts fluxbox too).
fluxbox >/tmp/fluxbox.log 2>&1 &
FLUXBOX_PID=$!
sleep 0.5

# Make the desktop visually distinct so the capture-isolation screenshots are
# unambiguous: everything magenta/green belongs to the desktop, not to Chrome.
xsetroot -solid '#ff00ff' >/dev/null 2>&1 || true

# A non-Chrome window sitting on the desktop, outside the 1600x1000 Chrome
# window. It must never appear in the window-only WebRTC capture.
xlogo -geometry 260x200+1630+40 -bg '#00ff00' -fg '#000000' >/tmp/xlogo.log 2>&1 &
XLOGO_PID=$!

# Start the local signalling harness / test page server before Chrome.
POC_TOKEN="$POC_TOKEN" POC_PORT="$POC_PORT" POC_RESULTS_DIR="$POC_RESULTS_DIR" \
POC_XID_FILE="$POC_XID_FILE" POC_DIR="$POC_DIR" \
  python3 "$POC_DIR/signal_server.py" >/tmp/signal-server.log 2>&1 &
SIGNAL_PID=$!

i=0
until curl -fsS "http://127.0.0.1:${POC_PORT}/healthz" >/dev/null 2>&1 || [ "$i" -ge 100 ]; do
  i=$((i + 1))
  sleep 0.1
done
if ! curl -fsS "http://127.0.0.1:${POC_PORT}/healthz" >/dev/null 2>&1; then
  echo "[sender] signal server did not become ready" >&2
  cat /tmp/signal-server.log >&2 || true
  exit 1
fi

# Launch headed Google Chrome with the same window geometry and minimal flags
# as the production browser-agent.
PROFILE=/tmp/poc-chrome-profile
rm -rf "$PROFILE"
mkdir -p "$PROFILE"
export POC_TOKEN
google-chrome-stable \
  --user-data-dir="$PROFILE" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --remote-allow-origins='*' \
  --window-position=0,0 \
  --window-size="$POC_WINDOW_SIZE" \
  --no-first-run \
  --no-default-browser-check \
  --password-store=basic \
  --disable-dev-shm-usage \
  --no-sandbox \
  --test-type \
  "$START_URL" \
  >/tmp/chrome.log 2>&1 &
CHROME_PID=$!
echo "$CHROME_PID" >/tmp/poc-chrome.pid

# Wait for the Chrome DevTools endpoint.
i=0
until curl -fsS http://127.0.0.1:9222/json/version >/dev/null 2>&1 || [ "$i" -ge 300 ]; do
  i=$((i + 1))
  sleep 0.1
done
if ! curl -fsS http://127.0.0.1:9222/json/version >/dev/null 2>&1; then
  echo "[sender] Chrome DevTools endpoint did not become ready" >&2
  tail -40 /tmp/chrome.log >&2 || true
  exit 1
fi

# Production parity: the agent pins the page viewport to 1280x800 inside the
# larger Chrome window. Emulation is applied before any signalling so the
# alignment/crop experiment sees the same layout as production.
if [ -n "$POC_EMULATE_VIEWPORT" ]; then
  echo "[sender] applying CDP Emulation.setDeviceMetricsOverride=$POC_EMULATE_VIEWPORT"
  # Emulation.setDeviceMetricsOverride is scoped to the CDP session that set
  # it: when that session closes, Chrome drops the override and the page
  # reverts to the natural window viewport. Production keeps a Playwright
  # CDPSession open per tab, so hold a helper session open for the lifetime of
  # this PoC container (like the agent holding its session).
  rm -f "$POC_RESULTS_DIR/cdp-viewport.json"
  python3 "$POC_DIR/scripts/cdp_control.py" \
    --emulate "$POC_EMULATE_VIEWPORT" \
    --metrics \
    --wait-ms 300 \
    --wait-ready-ms 8000 \
    --hold-seconds -1 \
    --json-out "$POC_RESULTS_DIR/cdp-viewport.json" \
    >/tmp/cdp-viewport.log 2>&1 &
  CDP_HOLD_PID=$!
  i=0
  while [ "$i" -lt 80 ] && [ ! -s "$POC_RESULTS_DIR/cdp-viewport.json" ]; do
    i=$((i + 1))
    sleep 0.2
    if ! kill -0 "$CDP_HOLD_PID" 2>/dev/null; then
      break
    fi
  done
  if [ ! -s "$POC_RESULTS_DIR/cdp-viewport.json" ]; then
    echo "[sender] CDP viewport emulation failed" >&2
    cat /tmp/cdp-viewport.log >&2 || true
    exit 1
  fi
  cp /tmp/cdp-viewport.log "$POC_RESULTS_DIR/cdp-viewport.log" 2>/dev/null || true
  echo "[sender] viewport emulation held open (pid=${CDP_HOLD_PID})"
fi

# Resolve the visible Chrome top-level window (XID). Capturing this window is
# what enforces "Chrome window only, no Xvfb desktop".
XID=""
i=0
while [ "$i" -lt 40 ] && [ -z "$XID" ]; do
  XID="$(python3 "$POC_DIR/scripts/find_chrome_window.py" --pid "$CHROME_PID" --title 'RB-WEBRTC-POC' --wait-seconds 5 2>/tmp/find-window.log || true)"
  i=$((i + 1))
done
if [ -z "$XID" ] || ! [[ "$XID" =~ ^[0-9]+$ ]]; then
  echo "[sender] could not resolve Chrome window XID" >&2
  cat /tmp/find-window.log >&2 || true
  xwininfo -root -tree >&2 || true
  exit 1
fi
printf '%s\n' "$XID" >"$POC_XID_FILE"
echo "[sender] chrome pid=${CHROME_PID} xid=${XID}"

# Wait until the sender page is alive (the marker loop posts to /api/marker)
# so capture tests start on rendered content rather than about:blank.
if [ "${POC_SKIP_MARKER_READY:-0}" != "1" ]; then
  i=0
  while [ "$i" -lt 100 ]; do
    if curl -fsS -H "x-poc-token: ${POC_TOKEN}" "http://127.0.0.1:${POC_PORT}/api/markers" 2>/dev/null | grep -q '"state"'; then
      break
    fi
    i=$((i + 1))
    sleep 0.2
  done
fi
sleep 1
touch /tmp/poc-ready

{
  echo "xvfb_pid=${XVFB_PID}"
  echo "fluxbox_pid=${FLUXBOX_PID}"
  echo "xlogo_pid=${XLOGO_PID}"
  echo "signal_pid=${SIGNAL_PID}"
  echo "chrome_pid=${CHROME_PID}"
  echo "chrome_xid=${XID}"
  echo "window_size=${POC_WINDOW_SIZE}"
  echo "emulate_viewport=${POC_EMULATE_VIEWPORT:-none}"
  echo "cdp_hold_pid=${CDP_HOLD_PID:-none}"
  echo "start_page=${POC_START_PAGE}"
} >"$POC_RESULTS_DIR/sender-pids.txt"
cp /tmp/poc-chrome.pid "$POC_RESULTS_DIR/chrome.pid" 2>/dev/null || true
python3 "$POC_DIR/scripts/find_chrome_window.py" --pid "$CHROME_PID" --title 'RB-WEBRTC-POC' --wait-seconds 2 --json \
  >"$POC_RESULTS_DIR/chrome-window-candidates.json" 2>/dev/null || true
xwininfo -root -tree >"$POC_RESULTS_DIR/window-tree.txt" 2>&1 || true
xdotool getwindowgeometry --shell "$XID" >"$POC_RESULTS_DIR/chrome-window-geometry.txt" 2>&1 || true
xdotool getwindowname "$XID" >"$POC_RESULTS_DIR/chrome-window-name.txt" 2>&1 || true
xwininfo -id "$XID" >"$POC_RESULTS_DIR/chrome-window-xwininfo.txt" 2>&1 || true

echo "[sender] ready (xid=${XID})"

cleanup() {
  kill "${CDP_HOLD_PID:-}" "$SIGNAL_PID" "$CHROME_PID" "$XLOGO_PID" "$FLUXBOX_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup TERM INT

# Stay alive while the test harness / Chrome is running.
while kill -0 "$SIGNAL_PID" 2>/dev/null; do
  sleep 2
done
echo "[sender] signal server exited" >&2
