#!/bin/sh
# Container entrypoint dispatcher for the isolated WebRTC PoC.
set -eu

case "${POC_ROLE:-sender}" in
  sender)
    exec /opt/webrtc-poc/scripts/sender-entrypoint.sh
    ;;
  receiver)
    exec /opt/webrtc-poc/scripts/receiver-entrypoint.sh "$@"
    ;;
  shell)
    exec /bin/sh
    ;;
  *)
    echo "Unknown POC_ROLE: ${POC_ROLE:-}" >&2
    exit 2
    ;;
esac
