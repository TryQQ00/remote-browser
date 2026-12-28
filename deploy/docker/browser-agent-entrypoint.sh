#!/bin/sh
set -eu

# The per-slot secret pair is generated on the host from the deployment masters
# by scripts/render-slot-secrets.sh and injected through a dedicated env_file.
# The browser container never receives the deployment-wide masters.
if [ -z "${AGENT_SHARED_SECRET:-}" ] || [ -z "${INTERNAL_API_SECRET:-}" ]; then
  echo "Per-slot AGENT_SHARED_SECRET and INTERNAL_API_SECRET are required" >&2
  exit 1
fi

# The headed variant needs a real X display in addition to Chromium's CDP
# endpoint. Chromium (the default engine) stays headless and starts no Xvfb.
case "${BROWSER_ENGINE:-chromium}" in
  chrome-headed)
    export DISPLAY="${DISPLAY:-:99}"
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime}"
    mkdir -p /tmp/.X11-unix "$XDG_RUNTIME_DIR"
    chmod 700 "$XDG_RUNTIME_DIR"

    # Leave room for Chrome's frame around a full 1920x1200 logical viewport.
    Xvfb "$DISPLAY" -screen 0 2048x1360x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
    xvfb_pid=$!
    display_number="${DISPLAY#:}"
    ready=0
    i=0
    while [ "$i" -lt 100 ]; do
      if [ -S "/tmp/.X11-unix/X${display_number}" ]; then
        ready=1
        break
      fi
      if ! kill -0 "$xvfb_pid" 2>/dev/null; then
        echo "Xvfb exited before display ${DISPLAY} became ready" >&2
        exit 1
      fi
      i=$((i + 1))
      sleep 0.1
    done
    if [ "$ready" -ne 1 ]; then
      echo "Xvfb did not become ready on ${DISPLAY}" >&2
      exit 1
    fi

    fluxbox >/tmp/fluxbox.log 2>&1 &
    ;;
esac

exec "$@"
