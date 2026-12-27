#!/bin/bash
# Print the versions and GStreamer capability surface used by the PoC.
# Run inside the PoC image: docker run --rm --entrypoint bash remote-browser-webrtc-poc:local /opt/webrtc-poc/scripts/inspect-env.sh
set -u

echo "== OS =="
. /etc/os-release && echo "$PRETTY_NAME"
uname -a

echo
echo "== Chrome / Node / Python =="
google-chrome-stable --version 2>&1 || true
python3 --version 2>&1 || true
node --version 2>&1 || true

echo
echo "== Relevant apt package versions =="
dpkg-query -W -f='${Package} ${Version}\n' \
  google-chrome-stable \
  gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-nice \
  libgstreamer1.0-0 libgstreamer-plugins-bad1.0-0 libnice10 \
  libx264-164 libvpx9 libopenh264-7 libsrtp2-1 \
  python3-gi python3-aiohttp xvfb fluxbox xdotool 2>&1 | sort

echo
echo "== GStreamer version =="
gst-launch-1.0 --version 2>&1

echo
echo "== Key element availability =="
for element in ximagesrc videoconvert videoscale videorate queue x264enc openh264enc vp8enc vp9enc \
  rtph264pay rtpvp8pay webrtcbin nicesrc nicesink dtlsenc srtpenc srtpdec pngenc jpegenc \
  webrtcsink webrtcsrc whipclientsink whepserversrc; do
  if gst-inspect-1.0 "$element" >/dev/null 2>&1; then
    echo "present: $element"
  else
    echo "ABSENT : $element"
  fi
done

echo
echo "== ximagesrc properties =="
gst-inspect-1.0 ximagesrc 2>&1 | sed -n '/Element Properties:/,$p' | head -60

echo
echo "== webrtcbin properties =="
gst-inspect-1.0 webrtcbin 2>&1 | sed -n '/Element Properties:/,$p' | head -70

echo
echo "== x264enc properties (selected) =="
gst-inspect-1.0 x264enc 2>&1 | grep -E '^  (tune|speed-preset|bitrate|key-int-max|bframes|rc-lookahead|threads|byte-stream|aud|option-string|pass|quantizer|vbv)' || true

echo
echo "== vp8enc properties (selected) =="
gst-inspect-1.0 vp8enc 2>&1 | grep -E '^  (deadline|cpu-used|target-bitrate|keyframe-max-dist|end-usage|error-resilient|threads|lag-in-frames|auto-alt-ref|token-partitions|static-threshold|buffer-size|buffer-initial-size|buffer-optimal-size)' || true

echo
echo "== openh264enc properties =="
gst-inspect-1.0 openh264enc 2>&1 | sed -n '/Element Properties:/,$p' | head -50

echo
echo "== rtph264pay / rtpvp8pay properties =="
gst-inspect-1.0 rtph264pay 2>&1 | grep -E '^  (config-interval|mtu|pt|aggregate-mode|byte-stream|alignment|profile|sps-pps|deltatime)' || true
gst-inspect-1.0 rtpvp8pay 2>&1 | grep -E '^  (picture-id-mode|mtu|pt)' || true

echo
echo "== Python GI WebRTC symbols =="
python3 - <<'PY'
import gi
gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import Gst, GstWebRTC, GstSdp
Gst.init(None)
print("Gst", Gst.version_string())
print("GstWebRTC attrs:", [a for a in dir(GstWebRTC) if not a.startswith("_")][:80])
print("has WebRTCSDPType:", hasattr(GstWebRTC, "WebRTCSDPType"))
print("has SDPMessage.new:", hasattr(GstSdp.SDPMessage, "new"))
print("SDPMessage methods:", [a for a in dir(GstSdp.SDPMessage) if not a.startswith("_")][:60])
print("webrtcbin factory:", Gst.ElementFactory.find("webrtcbin") is not None)
PY
