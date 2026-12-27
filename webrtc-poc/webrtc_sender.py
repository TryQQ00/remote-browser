#!/usr/bin/env python3
"""WebRTC sender sidecar: Chrome window -> GStreamer -> webrtcbin.

This process owns *only* capture, encoding and the GStreamer WebRTC stack
(ICE/DTLS/SRTP are implemented by GStreamer/libnice, not by this script). It
speaks a line-oriented JSON protocol on stdin/stdout so a Node browser-agent
can spawn it and relay SDP/ICE through the existing authenticated app
WebSocket (see docs/webrtc-poc-notes.md for the mapping).

Protocol
--------
stdin commands:
  {"cmd":"start","xid":123,"codec":"h264"|"vp8","encoder":"x264"|"openh264"|"vp8",
   "width":1280,"height":800,"fps":15,"bitrate_kbps":1500,
   "capture":"window"|"root","use_damage":true,
   "crop":{"left":0,"top":91,"right":320,"bottom":109},
   "stun_server":"stun://host:3478"|"",
   "turn_servers":["turn://user:pass@host:3478?transport=udp"],
   "ice_transport_policy":"all"|"relay"}
  {"cmd":"remote_answer","sdp":"v=0..."}
  {"cmd":"remote_candidate","candidate":"candidate:...","sdp_mline_index":0}
  {"cmd":"stop"}

stdout events:
  {"event":"ready", ...}
  {"event":"offer","sdp":"v=0..."}
  {"event":"local_candidate","candidate":"candidate:...","sdp_mline_index":0}
  {"event":"state","connection_state":"connected",...}
  {"event":"error","message":"..."}
  {"event":"stopped"}

The process is single-session: the signalling harness starts one sidecar per
viewer session and kills it when the viewer disconnects, matching the current
"one controlling client per workspace" model.
"""

from __future__ import annotations

import json
import os
import shlex
import sys
import threading
import time
from typing import Any

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC  # noqa: E402

Gst.init(None)

_DEFAULT_STUN = os.environ.get("POC_STUN_SERVER", "")
_LOG_PREFIX = "[webrtc-sender]"


def log(message: str) -> None:
    print(f"{_LOG_PREFIX} {message}", file=sys.stderr, flush=True)


def emit(payload: dict[str, Any]) -> None:
    """Write exactly one JSON object to stdout; stdout is the protocol pipe."""
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def set_prop(element: Gst.Element, name: str, value: Any) -> None:
    """Set strings/enums/flags by nick; numbers/booleans directly."""
    if isinstance(value, str):
        Gst.util_set_object_arg(element, name, value)
    else:
        element.set_property(name, value)


def make(name: str, factory: str, **props: Any) -> Gst.Element:
    element = Gst.ElementFactory.make(factory, name)
    if element is None:
        raise RuntimeError(f"GStreamer element {factory!r} is not available")
    for key, value in props.items():
        set_prop(element, key.replace("_", "-"), value)
    return element


def caps_filter(name: str, caps: str) -> Gst.Element:
    element = Gst.ElementFactory.make("capsfilter", name)
    if element is None:
        raise RuntimeError("capsfilter element is not available")
    element.set_property("caps", Gst.Caps.from_string(caps))
    return element


class Sender:
    def __init__(self) -> None:
        self.loop = GLib.MainLoop()
        self.pipeline: Gst.Pipeline | None = None
        self.webrtc: Gst.Element | None = None
        self.bus: Gst.Bus | None = None
        self.remote_description_set = False
        self.remote_candidate_queue: list[tuple[int, str]] = []
        self.offer_started = False
        self.started_at: float | None = None
        self.settings: dict[str, Any] = {}
        self.crop: dict[str, int] | None = None
        self.pipeline_description = ""
        self.stopping = False
        self._stopped_sent = False

    # ------------------------------------------------------------------
    # Pipeline construction
    # ------------------------------------------------------------------
    def _build(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        codec = settings.get("codec", "h264")
        encoder = settings.get("encoder") or ("vp8" if codec == "vp8" else "x264")
        width = int(settings.get("width", 1280))
        height = int(settings.get("height", 800))
        fps = int(settings.get("fps", 15))
        bitrate_kbps = int(settings.get("bitrate_kbps", 1500))
        capture = settings.get("capture", "window")
        use_damage = bool(settings.get("use_damage", True))
        xid = int(settings.get("xid", 0))
        keyframe_interval = int(settings.get("keyframe_interval", max(1, fps)))
        latency = int(settings.get("latency_ms", 0))
        ice_policy = settings.get("ice_transport_policy", "all")
        stun_server = settings.get("stun_server") or _DEFAULT_STUN
        turn_servers = settings.get("turn_servers") or []
        crop = {
            key: int((settings.get("crop") or {}).get(key, 0))
            for key in ("left", "top", "right", "bottom")
        }
        if any(value < 0 for value in crop.values()):
            raise RuntimeError(f"crop values must be >= 0, got {crop}")
        has_crop = any(value > 0 for value in crop.values())
        self.crop = crop if has_crop else None

        if capture == "root":
            xid = 0
        if not xid and capture == "window":
            raise RuntimeError("window capture requested but no Chrome XID was provided")

        pipeline = Gst.Pipeline.new("poc-sender")
        self.pipeline = pipeline

        src = make(
            "src",
            "ximagesrc",
            xid=xid,
            use_damage=use_damage,
            show_pointer=False,
        )
        # The page viewport does not necessarily start at the X11 window's top
        # left corner: Chrome's tabs/address bar (and any unused part of a
        # larger window) are above/right of it. Crop before rate/scale so the
        # encoded frame is exactly the page rectangle at 1:1 pixels; videoscale
        # then becomes a pass-through if crop yields width x height.
        crop_el = None
        if has_crop:
            crop_el = make(
                "crop",
                "videocrop",
                left=crop["left"],
                top=crop["top"],
                right=crop["right"],
                bottom=crop["bottom"],
            )
        crop_desc = (
            f"videocrop left={crop['left']} top={crop['top']} right={crop['right']} bottom={crop['bottom']}"
            if has_crop
            else ""
        )
        # videorate with max-rate drops excess damage-driven frames without
        # duplicating when the screen is static (important for CPU on idle pages).
        rate = make("rate", "videorate", max_rate=fps, drop_only=True)
        src_caps = caps_filter("src-caps", f"video/x-raw,framerate={fps}/1")
        in_queue = make(
            "in-queue",
            "queue",
            leaky="downstream",
            max_size_buffers=2,
            max_size_bytes=0,
            max_size_time=0,
        )
        convert = make("convert", "videoconvert")
        scale = make("scale", "videoscale")
        out_caps = caps_filter(
            "out-caps",
            f"video/x-raw,format=I420,width={width},height={height},pixel-aspect-ratio=1/1",
        )
        enc_queue = make(
            "enc-queue",
            "queue",
            leaky="downstream",
            max_size_buffers=2,
            max_size_bytes=0,
            max_size_time=0,
        )

        if codec == "h264":
            if encoder == "openh264":
                video_encoder = make(
                    "encoder",
                    "openh264enc",
                    bitrate=bitrate_kbps * 1000,
                    gop_size=keyframe_interval,
                    complexity="low",
                    enable_frame_skip=True,
                    max_bitrate=bitrate_kbps * 1000 * 2,
                )
            else:
                video_encoder = make(
                    "encoder",
                    "x264enc",
                    tune="zerolatency",
                    speed_preset="ultrafast",
                    bitrate=bitrate_kbps,
                    key_int_max=keyframe_interval,
                    bframes=0,
                    rc_lookahead=0,
                    threads=1,
                    byte_stream=True,
                )
            h264_caps = caps_filter("h264-caps", "video/x-h264,profile=baseline,stream-format=byte-stream")
            payloader = make(
                "payloader",
                "rtph264pay",
                pt=96,
                mtu=1200,
                config_interval=-1,
                aggregate_mode="zero-latency",
            )
            rtp_caps = caps_filter(
                "rtp-caps",
                "application/x-rtp,media=video,encoding-name=H264,payload=96,clock-rate=90000",
            )
            chain = [
                src,
                *([crop_el] if crop_el is not None else []),
                rate,
                src_caps,
                in_queue,
                convert,
                scale,
                out_caps,
                enc_queue,
                video_encoder,
                h264_caps,
                payloader,
                rtp_caps,
            ]
            self.pipeline_description = " ! ".join(
                [
                    f"ximagesrc xid={xid} use-damage={str(use_damage).lower()} show-pointer=false",
                    *([crop_desc] if crop_desc else []),
                    f"videorate max-rate={fps} drop-only=true",
                    f"video/x-raw,framerate={fps}/1",
                    "queue leaky=downstream max-size-buffers=2",
                    "videoconvert",
                    "videoscale",
                    f"video/x-raw,format=I420,width={width},height={height},pixel-aspect-ratio=1/1",
                    "queue leaky=downstream max-size-buffers=2",
                    (
                        f"openh264enc bitrate={bitrate_kbps * 1000} gop-size={keyframe_interval} complexity=low"
                        if encoder == "openh264"
                        else (
                            f"x264enc tune=zerolatency speed-preset=ultrafast bitrate={bitrate_kbps} "
                            f"key-int-max={keyframe_interval} bframes=0 rc-lookahead=0 threads=1 byte-stream=true"
                        )
                    ),
                    "video/x-h264,profile=baseline,stream-format=byte-stream",
                    "rtph264pay pt=96 mtu=1200 config-interval=-1 aggregate-mode=zero-latency",
                    "application/x-rtp,media=video,encoding-name=H264,payload=96,clock-rate=90000",
                    "webrtcbin bundle-policy=max-bundle latency=%d" % latency,
                ]
            )
        elif codec == "vp8":
            video_encoder = make(
                "encoder",
                "vp8enc",
                deadline=1,
                cpu_used=8,
                target_bitrate=bitrate_kbps * 1000,
                keyframe_max_dist=keyframe_interval,
                end_usage="cbr",
                lag_in_frames=0,
                auto_alt_ref=False,
                threads=1,
                static_threshold=100,
            )
            payloader = make(
                "payloader",
                "rtpvp8pay",
                pt=96,
                mtu=1200,
                picture_id_mode="15-bit",
            )
            rtp_caps = caps_filter(
                "rtp-caps",
                "application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000",
            )
            chain = [
                src,
                *([crop_el] if crop_el is not None else []),
                rate,
                src_caps,
                in_queue,
                convert,
                scale,
                out_caps,
                enc_queue,
                video_encoder,
                payloader,
                rtp_caps,
            ]
            self.pipeline_description = "\n".join(
                [
                    f"ximagesrc xid={xid} use-damage={str(use_damage).lower()} show-pointer=false",
                    *([crop_desc] if crop_desc else []),
                    f"videorate max-rate={fps} drop-only=true",
                    f"video/x-raw,framerate={fps}/1",
                    "queue leaky=downstream max-size-buffers=2",
                    "videoconvert",
                    "videoscale",
                    f"video/x-raw,format=I420,width={width},height={height},pixel-aspect-ratio=1/1",
                    "queue leaky=downstream max-size-buffers=2",
                    f"vp8enc deadline=1 cpu-used=8 target-bitrate={bitrate_kbps * 1000} "
                    f"keyframe-max-dist={keyframe_interval} end-usage=cbr lag-in-frames=0 "
                    "auto-alt-ref=false threads=1 static-threshold=100",
                    "rtpvp8pay pt=96 mtu=1200 picture-id-mode=15-bit",
                    "application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000",
                    f"webrtcbin bundle-policy=max-bundle latency={latency}",
                ]
            )
        else:
            raise RuntimeError(f"unsupported codec {codec!r}")

        webrtc = make("webrtc", "webrtcbin", bundle_policy="max-bundle", latency=latency)
        if stun_server:
            set_prop(webrtc, "stun-server", stun_server)
        for turn_url in turn_servers:
            ok = webrtc.emit("add-turn-server", turn_url)
            log(f"add-turn-server -> {ok!r}")
        if ice_policy in ("relay", "all"):
            set_prop(webrtc, "ice-transport-policy", ice_policy)
        self.webrtc = webrtc

        for element in chain + [webrtc]:
            pipeline.add(element)
        for left, right in zip(chain, chain[1:]):
            if not left.link(right):
                raise RuntimeError(f"failed to link {left.get_name()} -> {right.get_name()}")
        sink_pad = webrtc.request_pad_simple("sink_%u")
        if sink_pad is None:
            raise RuntimeError("could not request webrtcbin sink pad")
        link_result = chain[-1].get_static_pad("src").link(sink_pad)
        if link_result != Gst.PadLinkReturn.OK:
            raise RuntimeError(f"failed to link RTP payloader to webrtcbin: {link_result}")

        webrtc.connect("on-negotiation-needed", self._on_negotiation_needed)
        webrtc.connect("on-ice-candidate", self._on_ice_candidate)
        webrtc.connect("notify::connection-state", self._on_connection_state)

        bus = pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_bus_message)
        self.bus = bus

    def start(self, command: dict[str, Any]) -> None:
        if self.pipeline is not None:
            raise RuntimeError("already started")
        self.started_at = time.time()
        self._build(command)
        log("pipeline: " + self.pipeline_description.replace("\n", " | "))
        emit(
            {
                "event": "starting",
                "codec": self.settings.get("codec"),
                "encoder": self.settings.get("encoder"),
                "pipeline": self.pipeline_description,
                "xid": self.settings.get("xid"),
                "capture": self.settings.get("capture", "window"),
                "ice_transport_policy": self.settings.get("ice_transport_policy", "all"),
                "turn_servers": len(self.settings.get("turn_servers") or []),
                "crop": self.crop,
            }
        )
        result = self.pipeline.set_state(Gst.State.PLAYING)
        if result == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("pipeline failed to enter PLAYING")
        emit({"event": "ready", "xid": self.settings.get("xid"), "capture": self.settings.get("capture", "window")})

    # ------------------------------------------------------------------
    # WebRTC callbacks (run on the GLib main loop)
    # ------------------------------------------------------------------
    def _on_negotiation_needed(self, _webrtc: Gst.Element) -> None:
        if self.offer_started:
            return
        self.offer_started = True
        log("negotiation-needed: creating offer")
        promise = Gst.Promise.new_with_change_func(self._on_offer_created, None)
        self.webrtc.emit("create-offer", None, promise)

    def _on_offer_created(self, promise: Gst.Promise, _user_data: Any) -> None:
        try:
            reply = promise.get_reply()
            if reply is None:
                raise RuntimeError("create-offer returned no reply")
            offer = reply.get_value("offer")
            if offer is None:
                raise RuntimeError("create-offer reply has no offer")
            local_promise = Gst.Promise.new()
            self.webrtc.emit("set-local-description", offer, local_promise)
            sdp_text = offer.sdp.as_text()
            emit({"event": "offer", "sdp": sdp_text})
            log(f"offer created ({len(sdp_text)} bytes)")
        except Exception as error:  # noqa: BLE001
            log(f"offer creation failed: {error!r}")
            emit({"event": "error", "message": f"offer_creation_failed: {error}"})

    def _on_ice_candidate(self, _webrtc: Gst.Element, mline_index: int, candidate: str) -> None:
        emit(
            {
                "event": "local_candidate",
                "candidate": candidate,
                "sdp_mline_index": int(mline_index),
            }
        )

    def _on_connection_state(self, _webrtc: Gst.Element, _pspec: Any) -> None:
        if self.webrtc is None:
            return
        state = self.webrtc.get_property("connection-state")
        ice_state = self.webrtc.get_property("ice-connection-state")
        gathering = self.webrtc.get_property("ice-gathering-state")
        emit(
            {
                "event": "state",
                "connection_state": state.value_nick if state is not None else None,
                "ice_connection_state": ice_state.value_nick if ice_state is not None else None,
                "ice_gathering_state": gathering.value_nick if gathering is not None else None,
            }
        )
        log(f"state connection={state} ice={ice_state} gathering={gathering}")

    def _on_bus_message(self, _bus: Gst.Bus, message: Gst.Message) -> None:
        message_type = message.type
        if message_type == Gst.MessageType.ERROR:
            error, debug = message.parse_error()
            text = f"{error.message} ({debug})"
            log(f"pipeline error: {text}")
            emit({"event": "error", "message": f"pipeline_error: {text}"})
        elif message_type == Gst.MessageType.WARNING:
            warning, debug = message.parse_warning()
            log(f"pipeline warning: {warning.message} ({debug})")
        elif message_type == Gst.MessageType.EOS:
            log("pipeline EOS")
            emit({"event": "eos"})
        elif message_type == Gst.MessageType.STATE_CHANGED and message.src == self.pipeline:
            old, new, pending = message.parse_state_changed()
            if new != old:
                log(f"pipeline state {old.value_nick} -> {new.value_nick} (pending {pending.value_nick})")

    # ------------------------------------------------------------------
    # Remote signalling
    # ------------------------------------------------------------------
    def apply_remote_answer(self, sdp_text: str) -> None:
        try:
            result, message = GstSdp.SDPMessage.new_from_text(sdp_text)
            if message is None or result != getattr(GstSdp.SDPResult, "OK", 0):
                raise RuntimeError(f"SDPMessage parse failed: {result!r}")
            answer = GstWebRTC.WebRTCSessionDescription.new(
                GstWebRTC.WebRTCSDPType.ANSWER, message
            )
            promise = Gst.Promise.new_with_change_func(self._on_remote_description_applied, None)
            self.webrtc.emit("set-remote-description", answer, promise)
            log(f"remote answer applied ({len(sdp_text)} bytes)")
        except Exception as error:  # noqa: BLE001
            log(f"remote answer failed: {error!r}")
            emit({"event": "error", "message": f"remote_answer_failed: {error}"})

    def _on_remote_description_applied(self, promise: Gst.Promise, _user_data: Any) -> None:
        reply = promise.get_reply()
        if reply is None:
            log("set-remote-description returned no reply")
        self.remote_description_set = True
        queued = self.remote_candidate_queue
        self.remote_candidate_queue = []
        for index, candidate in queued:
            self.webrtc.emit("add-ice-candidate", index, candidate)
        if queued:
            log(f"flushed {len(queued)} queued remote ICE candidates")

    def add_remote_candidate(self, candidate: str, mline_index: int = 0) -> None:
        if not candidate:
            return
        if not self.remote_description_set:
            self.remote_candidate_queue.append((mline_index, candidate))
            return
        self.webrtc.emit("add-ice-candidate", mline_index, candidate)

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def stop(self) -> None:
        if self.stopping:
            return
        self.stopping = True
        log("stopping")
        if self.pipeline is not None:
            try:
                self.pipeline.set_state(Gst.State.NULL)
            except Exception as error:  # noqa: BLE001
                log(f"pipeline stop error: {error!r}")
        self.pipeline = None
        self.webrtc = None
        if not self._stopped_sent:
            self._stopped_sent = True
            emit({"event": "stopped"})
        GLib.idle_add(self.loop.quit)

    def handle_command(self, command: dict[str, Any]) -> bool:
        cmd = command.get("cmd")
        try:
            if cmd == "start":
                self.start(command)
            elif cmd == "remote_answer":
                self.apply_remote_answer(str(command.get("sdp", "")))
            elif cmd == "remote_candidate":
                self.add_remote_candidate(
                    str(command.get("candidate", "")),
                    int(command.get("sdp_mline_index", 0) or 0),
                )
            elif cmd == "stop":
                self.stop()
            else:
                emit({"event": "error", "message": f"unknown command {cmd!r}"})
        except Exception as error:  # noqa: BLE001
            log(f"command {cmd!r} failed: {error!r}")
            emit({"event": "error", "message": f"command_failed: {error}"})
        return False

    def run(self) -> int:
        def stdin_reader() -> None:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    command = json.loads(line)
                except json.JSONDecodeError as error:
                    emit({"event": "error", "message": f"invalid_json: {error}"})
                    continue
                GLib.idle_add(self.handle_command, command)
            GLib.idle_add(self.on_stdin_eof)

        threading.Thread(target=stdin_reader, name="stdin-reader", daemon=True).start()
        self.loop.run()
        if self.pipeline is not None:
            self.pipeline.set_state(Gst.State.NULL)
        return 0

    def on_stdin_eof(self) -> bool:
        if not self.stopping:
            log("stdin closed")
            self.stop()
        return False


def main() -> int:
    # GStreamer warnings/errors go to stderr; keep stdout clean for JSON.
    sender = Sender()
    try:
        return sender.run()
    except KeyboardInterrupt:
        sender.stop()
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
