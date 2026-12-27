#!/bin/bash
set -u
echo "===== ximagesrc xid/damage ====="
gst-inspect-1.0 ximagesrc 2>&1 | grep -nE 'xid|damage|screen|framerate|max' || true
echo
echo "===== webrtcbin signals ====="
gst-inspect-1.0 webrtcbin 2>&1 | sed -n '/Element Signals:/,/Element Actions:/p'
echo
echo "===== webrtcbin actions ====="
gst-inspect-1.0 webrtcbin 2>&1 | sed -n '/Element Actions:/,/Element factory details/p'
echo
echo "===== webrtcbin remaining props ====="
gst-inspect-1.0 webrtcbin 2>&1 | sed -n '/stun-server/,$p' | head -40
echo
echo "===== python GstWebRTC session description ====="
python3 - <<'PY'
import gi
gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import Gst, GstWebRTC, GstSdp
Gst.init(None)
print("WebRTCSessionDescription:", [a for a in dir(GstWebRTC.WebRTCSessionDescription) if not a.startswith("_")])
print("WebRTCSDPType:", [a for a in dir(GstWebRTC.WebRTCSDPType) if not a.startswith("_")])
print("SDPMessage.new doc:", GstSdp.SDPMessage.new.__doc__)
print("SDPMessage.new_from_text doc:", GstSdp.SDPMessage.new_from_text.__doc__)
print("parse_buffer doc:", GstSdp.SDPMessage.parse_buffer.__doc__)
print("as_text doc:", GstSdp.SDPMessage.as_text.__doc__)
print("WebRTCSessionDescription.new doc:", GstWebRTC.WebRTCSessionDescription.new.__doc__)
print("WebRTCSessionDescription attrs:", [a for a in dir(GstWebRTC.WebRTCSessionDescription) if not a.startswith("_")])
# check property descriptors
print("webrtcbin props:", sorted([p.name for p in Gst.ElementFactory.make("webrtcbin").list_properties()]))
PY
