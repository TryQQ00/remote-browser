#!/usr/bin/env python3
"""Local signalling harness and test-page server for the WebRTC PoC.

This is deliberately *not* production code. It models the pieces that a real
integration would split between the existing app WebSocket and browser-agent:

  * the viewer authenticates before signalling (token in the first WebSocket
    message, never in the URL), mirroring the production ticket handshake;
  * SDP offer/answer and trickled ICE candidates are relayed between the
    browser viewer and one GStreamer sidecar per viewer session;
  * the page reports stats/snapshot over an authenticated HTTP endpoint so the
    host harness can collect evidence;
  * /api/marker + /api/time implement the latency measurement instrumentation
    for the synthetic sender page.

Production would relay the same JSON messages through the existing
authenticated app WebSocket (see docs/webrtc-poc-notes.md); this harness exists
so the PoC can run without modifying apps/server or the browser-agent.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

from aiohttp import WSCloseCode, WSMsgType, web

POC_DIR = Path(os.environ.get("POC_DIR", "/opt/webrtc-poc"))
RESULTS_DIR = Path(os.environ.get("POC_RESULTS_DIR", "/results"))
TOKEN = os.environ.get("POC_TOKEN", "")
PORT = int(os.environ.get("POC_PORT", "8080"))
XID_FILE = Path(os.environ.get("POC_XID_FILE", "/tmp/poc-chrome-xid"))
SENDER_SCRIPT = os.environ.get("POC_SENDER_SCRIPT", str(POC_DIR / "webrtc_sender.py"))
SENDER_IMPL = os.environ.get("POC_SENDER_IMPL", "gst")
PION_SENDER_BIN = os.environ.get("POC_PION_BIN", str(POC_DIR / "bin" / "pion-sender"))
TURN_URLS = [u.strip() for u in os.environ.get("POC_TURN_URLS", "").split(",") if u.strip()]
# Optional separate TURN URL list for the GStreamer sidecar. Production uses
# the same public TURN hostname for both sides; in the local separate-network
# test the sidecar and viewer reach coturn on different Docker interfaces.
SIDECAR_TURN_URLS = [u.strip() for u in os.environ.get("POC_SIDECAR_TURN_URLS", "").split(",") if u.strip()] or TURN_URLS
TURN_USERNAME = os.environ.get("POC_TURN_USERNAME", "")
TURN_PASSWORD = os.environ.get("POC_TURN_PASSWORD", "")
STUN_SERVER = os.environ.get("POC_STUN_SERVER", "")
ICE_POLICY = os.environ.get("POC_ICE_TRANSPORT_POLICY", "relay" if TURN_URLS else "all")
WINDOW_SIZE = os.environ.get("POC_WINDOW_SIZE", "")
EMULATE_VIEWPORT = os.environ.get("POC_EMULATE_VIEWPORT", "")


def parse_crop(raw: str) -> dict[str, int]:
    """Parse POC_CROP=left,top,right,bottom (pixels cropped from each side)."""
    parts = [part.strip() for part in raw.split(",") if part.strip()]
    if not parts:
        return {}
    if len(parts) != 4:
        raise ValueError("expected left,top,right,bottom")
    left, top, right, bottom = (int(part) for part in parts)
    if any(value < 0 for value in (left, top, right, bottom)):
        raise ValueError("crop values must be >= 0")
    return {"left": left, "top": top, "right": right, "bottom": bottom}


try:
    CROP = parse_crop(os.environ.get("POC_CROP", ""))
except ValueError as error:
    raise SystemExit(f"invalid POC_CROP: {error}") from error

MAX_MARKERS = 4000
markers: list[dict[str, Any]] = []
active_session: "ViewerSession | None" = None
started_wall = time.time()


def log(message: str) -> None:
    print(f"[signal-server] {message}", flush=True)


def now_ms() -> int:
    return int(time.time() * 1000)


def sanitize_label(label: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "_", label or "test")[:64]
    return cleaned or "test"


def extract_offer_mid(sdp: str) -> str:
    """Read the first a=mid from the GStreamer offer (webrtcbin uses e.g. video0)."""
    match = re.search(r"^a=mid:(.+?)\r?$", sdp, re.MULTILINE)
    return match.group(1).strip() if match else "0"


def viewer_ice_servers() -> list[dict[str, Any]]:
    if not TURN_URLS:
        return []
    return [
        {
            "urls": TURN_URLS,
            "username": TURN_USERNAME,
            "credential": TURN_PASSWORD,
        }
    ]


def sidecar_turn_urls() -> list[str]:
    """Convert browser-style TURN URLs to GStreamer's turn(s)://user:pass@host form.

    Browsers use the RFC 7065 form without a double slash:
        turn:host:port?transport=udp
    while GStreamer's webrtcbin expects:
        turn://user:pass@host:port?transport=udp
    (and percent-escapes ':' in a time-limited username and the base64
    credential; see gst_webrtc_nice _validate_turn_server/_parse_userinfo).
    urlsplit() treats the no-slash form as a path, so parse that explicitly.
    """
    result: list[str] = []
    for url in SIDECAR_TURN_URLS:
        parts = urlsplit(url)
        scheme = (parts.scheme or "").lower()
        if scheme not in ("turn", "turns"):
            log(f"ignoring unsupported TURN URL scheme: {scheme}")
            continue
        host = parts.hostname
        port = parts.port
        path = parts.path
        query = parts.query
        if not host:
            # turn:host:port[?transport=udp] — the whole authority is in "path".
            authority, _, rest = parts.path.partition("/")
            parsed = urlsplit(f"//{authority}")
            host = parsed.hostname
            try:
                port = parsed.port
            except ValueError:
                port = None
            path = f"/{rest}" if rest else ""
            query = parts.query
        if not host:
            log(f"ignoring TURN URL without host: {url}")
            continue
        user = quote(TURN_USERNAME, safe="")
        password = quote(TURN_PASSWORD, safe="")
        gst_scheme = "turns" if scheme == "turns" else "turn"
        netloc = f"{user}:{password}@{host}" + (f":{port}" if port else "")
        result.append(
            urlunsplit((gst_scheme, netloc, path, query, ""))
        )
    return result


def read_xid() -> int:
    try:
        value = XID_FILE.read_text().strip()
        return int(value)
    except (OSError, ValueError):
        return 0


class ViewerSession:
    def __init__(self, ws: web.WebSocketResponse, label: str, hello: dict[str, Any]) -> None:
        self.ws = ws
        self.label = sanitize_label(label)
        self.hello = hello
        self.sidecar: asyncio.subprocess.Process | None = None
        self.reader_task: asyncio.Task[None] | None = None
        self.stderr_task: asyncio.Task[None] | None = None
        self.events: list[dict[str, Any]] = []
        self.offer_sdp = ""
        self.offer_mid = "0"
        self.answer_sdp = ""
        self.impl = SENDER_IMPL
        self.started_at = now_ms()
        self.ended_at: int | None = None
        self.stop_reason = ""
        self.stopping = False
        self.sidecar_log_path = RESULTS_DIR / f"sidecar-{self.label}.log"
        self.local_candidate_types: dict[str, int] = {}
        self.remote_candidate_types: dict[str, int] = {}

    async def start(self) -> None:
        xid = read_xid()
        capture = self.hello.get("capture", "window")
        if capture == "window" and xid == 0:
            raise RuntimeError("Chrome XID is not available yet")
        command = {
            "cmd": "start",
            "xid": xid,
            "codec": self.hello.get("codec", "h264"),
            "encoder": self.hello.get("encoder") or None,
            "width": int(self.hello.get("width", 1280)),
            "height": int(self.hello.get("height", 800)),
            "fps": int(self.hello.get("fps", 15)),
            "bitrate_kbps": int(self.hello.get("bitrateKbps", 1500)),
            "capture": capture,
            "use_damage": bool(self.hello.get("useDamage", True)),
            "ice_transport_policy": ICE_POLICY,
            "stun_server": STUN_SERVER,
            "turn_servers": sidecar_turn_urls(),
            "latency_ms": int(self.hello.get("latencyMs", 0)),
            "crop": CROP,
        }
        if CROP and WINDOW_SIZE:
            try:
                window_width, window_height = (int(part) for part in WINDOW_SIZE.split(",", 1))
                crop_width = window_width - CROP["left"] - CROP["right"]
                crop_height = window_height - CROP["top"] - CROP["bottom"]
                if (crop_width, crop_height) != (command["width"], command["height"]):
                    log(
                        f"session {self.label}: WARNING crop output {crop_width}x{crop_height} "
                        f"!= requested {command['width']}x{command['height']}; videoscale will resize"
                    )
                else:
                    log(
                        f"session {self.label}: crop {CROP} of {window_width}x{window_height} "
                        f"yields exactly {crop_width}x{crop_height}"
                    )
            except ValueError:
                log(f"session {self.label}: WARNING could not parse POC_WINDOW_SIZE={WINDOW_SIZE!r}")
        env = os.environ.copy()
        env.setdefault("DISPLAY", ":99")
        env["GST_DEBUG"] = env.get("POC_GST_DEBUG", "2")
        env["POC_XID"] = str(xid)
        env["POC_CAPTURE"] = str(capture)
        env["POC_WIDTH"] = str(command["width"])
        env["POC_HEIGHT"] = str(command["height"])
        env["POC_FPS"] = str(command["fps"])
        self.impl = SENDER_IMPL
        if SENDER_IMPL == "pion":
            spawn_cmd = [PION_SENDER_BIN]
        else:
            spawn_cmd = [sys.executable, "-u", SENDER_SCRIPT]
        self.sidecar = await asyncio.create_subprocess_exec(
            *spawn_cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        self.reader_task = asyncio.create_task(self._read_sidecar_stdout())
        self.stderr_task = asyncio.create_task(self._read_sidecar_stderr())
        await self._send_sidecar(command)
        log(
            f"session {self.label}: started {self.impl} sidecar pid={self.sidecar.pid} "
            f"xid={xid} codec={command['codec']}"
        )

    async def _send_sidecar(self, command: dict[str, Any]) -> None:
        if self.sidecar is None or self.sidecar.stdin is None:
            raise RuntimeError("sidecar stdin is unavailable")
        self.sidecar.stdin.write((json.dumps(command, separators=(",", ":")) + "\n").encode())
        await self.sidecar.stdin.drain()

    async def _read_sidecar_stdout(self) -> None:
        assert self.sidecar is not None and self.sidecar.stdout is not None
        while True:
            line = await self.sidecar.stdout.readline()
            if not line:
                break
            text = line.decode("utf-8", "replace").strip()
            if not text:
                continue
            try:
                event = json.loads(text)
            except json.JSONDecodeError:
                log(f"session {self.label}: non-JSON sidecar stdout: {text[:200]}")
                continue
            self.events.append({"at": now_ms(), **event})
            await self._handle_sidecar_event(event)
        log(f"session {self.label}: sidecar stdout closed")

    async def _read_sidecar_stderr(self) -> None:
        assert self.sidecar is not None and self.sidecar.stderr is not None
        self.sidecar_log_path.parent.mkdir(parents=True, exist_ok=True)
        with self.sidecar_log_path.open("ab") as handle:
            while True:
                line = await self.sidecar.stderr.readline()
                if not line:
                    break
                handle.write(line)
                handle.flush()
                print(f"[sidecar:{self.label}] {line.decode('utf-8', 'replace').rstrip()}", flush=True)

    async def _send_viewer(self, payload: dict[str, Any]) -> None:
        if self.ws.closed:
            return
        try:
            await self.ws.send_json(payload)
        except (ConnectionError, RuntimeError):
            pass

    async def _handle_sidecar_event(self, event: dict[str, Any]) -> None:
        event_type = event.get("event")
        if event_type == "offer":
            self.offer_sdp = event.get("sdp", "")
            self.offer_mid = extract_offer_mid(self.offer_sdp)
            await self._send_viewer({"type": "offer", "sdp": self.offer_sdp})
        elif event_type == "local_candidate":
            candidate_text = str(event.get("candidate", ""))
            if candidate_text:
                match = re.search(r" typ (\w+)", candidate_text)
                candidate_type = match.group(1) if match else "unknown"
                self.local_candidate_types[candidate_type] = self.local_candidate_types.get(candidate_type, 0) + 1
            await self._send_viewer(
                {
                    "type": "ice",
                    "candidate": {
                        "candidate": event.get("candidate"),
                        "sdpMid": self.offer_mid,
                        "sdpMLineIndex": int(event.get("sdp_mline_index", 0) or 0),
                    },
                }
            )
        elif event_type == "state":
            await self._send_viewer({"type": "sidecar_state", "state": event})
        elif event_type == "error":
            await self._send_viewer({"type": "error", "message": event.get("message", "sidecar error")})
        elif event_type == "starting":
            await self._send_viewer({"type": "sidecar_starting", "codec": event.get("codec")})

    async def handle_viewer_message(self, message: dict[str, Any]) -> None:
        message_type = message.get("type")
        if message_type == "answer":
            self.answer_sdp = str(message.get("sdp", ""))
            await self._send_sidecar({"cmd": "remote_answer", "sdp": self.answer_sdp})
            self._write_sdp()
        elif message_type == "ice":
            candidate = message.get("candidate")
            if isinstance(candidate, dict) and candidate.get("candidate"):
                match = re.search(r" typ (\w+)", str(candidate.get("candidate", "")))
                candidate_type = match.group(1) if match else "unknown"
                self.remote_candidate_types[candidate_type] = (
                    self.remote_candidate_types.get(candidate_type, 0) + 1
                )
                await self._send_sidecar(
                    {
                        "cmd": "remote_candidate",
                        "candidate": candidate.get("candidate"),
                        "sdp_mline_index": int(candidate.get("sdpMLineIndex") or 0),
                    }
                )
        elif message_type == "stop":
            self.stop_reason = str(message.get("reason", "viewer_stop"))
            asyncio.create_task(self.stop(self.stop_reason))

    def _write_sdp(self) -> None:
        try:
            RESULTS_DIR.mkdir(parents=True, exist_ok=True)
            path = RESULTS_DIR / f"sdp-{self.label}.txt"
            path.write_text(
                f"# session {self.label}\n# offer (GStreamer webrtcbin -> browser)\n{self.offer_sdp}\n"
                f"# answer (browser -> GStreamer)\n{self.answer_sdp}\n",
                encoding="utf-8",
            )
        except OSError as error:
            log(f"session {self.label}: failed to write SDP: {error}")

    async def stop(self, reason: str = "stopped") -> None:
        if self.stopping:
            return
        self.stopping = True
        self.stop_reason = reason
        self.ended_at = now_ms()
        log(f"session {self.label}: stopping ({reason})")
        try:
            if self.sidecar is not None and self.sidecar.stdin is not None:
                try:
                    await asyncio.wait_for(
                        self._send_sidecar({"cmd": "stop"}), timeout=1.0
                    )
                except (ConnectionError, RuntimeError, asyncio.TimeoutError):
                    pass
                try:
                    await asyncio.wait_for(self.sidecar.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    self.sidecar.terminate()
                    try:
                        await asyncio.wait_for(self.sidecar.wait(), timeout=2.0)
                    except asyncio.TimeoutError:
                        self.sidecar.kill()
                        await self.sidecar.wait()
            for task in (self.reader_task, self.stderr_task):
                if task is not None and not task.done():
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass
            self._write_session_summary()
            try:
                if not self.ws.closed:
                    await self.ws.close(code=WSCloseCode.OK, message=b"session_stopped")
            except Exception:
                pass
        finally:
            global active_session
            if active_session is self:
                active_session = None

    def _write_session_summary(self) -> None:
        try:
            RESULTS_DIR.mkdir(parents=True, exist_ok=True)
            summary = {
                "label": self.label,
                "startedAt": self.started_at,
                "endedAt": self.ended_at,
                "stopReason": self.stop_reason,
                "hello": self.hello,
                "xid": read_xid(),
                "impl": self.impl,
                "icePolicy": ICE_POLICY,
                "turnServerCount": len(TURN_URLS),
                "sidecarTurnServerCount": len(SIDECAR_TURN_URLS),
                "crop": CROP,
                "windowSize": WINDOW_SIZE,
                "emulateViewport": EMULATE_VIEWPORT,
                "localCandidateTypes": self.local_candidate_types,
                "remoteCandidateTypes": self.remote_candidate_types,
                "offerSdpBytes": len(self.offer_sdp),
                "answerSdpBytes": len(self.answer_sdp),
                "events": self.events,
                "sidecarLog": self.sidecar_log_path.name,
            }
            (RESULTS_DIR / f"session-{self.label}.json").write_text(
                json.dumps(summary, indent=2), encoding="utf-8"
            )
        except OSError as error:
            log(f"session {self.label}: failed to write session summary: {error}")


# ----------------------------------------------------------------------
# HTTP handlers
# ----------------------------------------------------------------------
def require_token(request: web.Request) -> bool:
    supplied = request.headers.get("x-poc-token", "")
    return bool(TOKEN) and hmac.compare_digest(supplied, TOKEN)


async def handle_healthz(_request: web.Request) -> web.Response:
    return web.json_response(
        {
            "ok": True,
            "ready": Path("/tmp/poc-ready").exists(),
            "xid": read_xid(),
            "activeSession": active_session.label if active_session else None,
            "turnServerCount": len(TURN_URLS),
            "icePolicy": ICE_POLICY,
            "uptimeSec": round(time.time() - started_wall, 1),
        }
    )


async def handle_time(_request: web.Request) -> web.Response:
    return web.json_response({"now": now_ms()})


async def handle_marker(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
        state = int(payload.get("state", 0))
        if state not in (0, 1):
            return web.json_response({"error": "invalid_state"}, status=400)
        markers.append(
            {
                "state": state,
                "ts": float(payload.get("ts", now_ms())),
                "seq": int(payload.get("seq", 0)),
                "receivedAt": now_ms(),
            }
        )
        if len(markers) > MAX_MARKERS:
            del markers[: len(markers) - MAX_MARKERS]
        return web.json_response({"ok": True})
    except (ValueError, TypeError, json.JSONDecodeError):
        return web.json_response({"error": "invalid_request"}, status=400)


async def handle_markers(request: web.Request) -> web.Response:
    if not require_token(request):
        return web.json_response({"error": "unauthorized"}, status=401)
    return web.json_response({"markers": markers})


async def handle_report(request: web.Request) -> web.Response:
    if not require_token(request):
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        report = await request.json()
    except (ValueError, json.JSONDecodeError):
        return web.json_response({"error": "invalid_json"}, status=400)
    label = sanitize_label(str(report.get("label", "test")))
    snapshot_b64 = report.pop("snapshotPngBase64", None)
    report["serverReceivedAt"] = now_ms()
    report["serverXid"] = read_xid()
    report["serverIcePolicy"] = ICE_POLICY
    report["serverTurnServerCount"] = len(TURN_URLS)
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    report_path = RESULTS_DIR / f"report-{label}.json"
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    if snapshot_b64:
        try:
            import base64

            raw = base64.b64decode(snapshot_b64.split(",", 1)[-1])
            snapshot_path = RESULTS_DIR / f"snapshot-{label}.png"
            snapshot_path.write_bytes(raw)
            report["snapshotFile"] = snapshot_path.name
            report["snapshotBytes"] = len(raw)
        except Exception as error:  # noqa: BLE001
            report["snapshotError"] = str(error)
    report_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    log(f"report saved: {report_path.name} (snapshot={'yes' if snapshot_b64 else 'no'})")
    return web.json_response({"ok": True, "report": report_path.name})


async def handle_status(request: web.Request) -> web.Response:
    if not require_token(request):
        return web.json_response({"error": "unauthorized"}, status=401)
    return web.json_response(
        {
            "ready": Path("/tmp/poc-ready").exists(),
            "xid": read_xid(),
            "activeSession": active_session.label if active_session else None,
            "eventCount": len(active_session.events) if active_session else 0,
        }
    )


async def handle_static(request: web.Request) -> web.StreamResponse:
    name = request.path.rsplit("/", 1)[-1]
    if name not in {"sender.html", "receiver.html"}:
        raise web.HTTPNotFound()
    return web.FileResponse(POC_DIR / name)


async def handle_favicon(_request: web.Request) -> web.Response:
    return web.Response(status=204)


async def handle_root(_request: web.Request) -> web.StreamResponse:
    return web.FileResponse(POC_DIR / "sender.html")


async def handle_ws(request: web.Request) -> web.WebSocketResponse:
    global active_session
    ws = web.WebSocketResponse(max_msg_size=2 * 1024 * 1024, heartbeat=20.0)
    await ws.prepare(request)

    # First message must be the token; it never appears in the URL.
    try:
        first = await asyncio.wait_for(ws.receive(), timeout=5.0)
    except asyncio.TimeoutError:
        await ws.close(code=WSCloseCode.POLICY_VIOLATION, message=b"auth_timeout")
        return ws
    if first.type != WSMsgType.TEXT:
        await ws.close(code=1003, message=b"binary_not_supported")
        return ws
    try:
        auth = json.loads(first.data)
    except json.JSONDecodeError:
        await ws.close(code=1008, message=b"invalid_auth")
        return ws
    if auth.get("type") != "auth" or not isinstance(auth.get("token"), str) or not hmac.compare_digest(auth["token"], TOKEN):
        await ws.close(code=1008, message=b"unauthorized")
        return ws
    await ws.send_json(
        {
            "type": "authOk",
            "iceServers": viewer_ice_servers(),
            "iceTransportPolicy": ICE_POLICY,
            "max": {
                "width": 1920,
                "height": 1200,
                "fps": 30,
                "bitrateKbps": 8000,
                "durationSec": 120,
            },
            "codecs": ["h264", "vp8"],
        }
    )

    session: ViewerSession | None = None
    try:
        async for message in ws:
            if message.type == WSMsgType.TEXT:
                try:
                    payload = json.loads(message.data)
                except json.JSONDecodeError:
                    await ws.send_json({"type": "error", "message": "invalid_json"})
                    continue
                message_type = payload.get("type")
                if message_type == "hello":
                    if session is not None:
                        continue
                    if active_session is not None:
                        await ws.send_json({"type": "error", "message": "busy: another viewer is connected"})
                        await ws.close(code=4001, message=b"busy")
                        return ws
                    label = sanitize_label(str(payload.get("label", "test")))
                    try:
                        validate_hello(payload)
                        session = ViewerSession(ws, label, payload)
                        active_session = session
                        await session.start()
                    except Exception as error:  # noqa: BLE001
                        active_session = None
                        log(f"session start failed: {error}")
                        await ws.send_json({"type": "error", "message": f"start_failed: {error}"})
                        await ws.close(code=1011, message=b"start_failed")
                        return ws
                elif session is not None:
                    await session.handle_viewer_message(payload)
            elif message.type == WSMsgType.ERROR:
                log(f"viewer websocket error: {ws.exception()}")
                break
    finally:
        if session is not None:
            await session.stop("viewer_disconnected")
    return ws


def validate_hello(payload: dict[str, Any]) -> None:
    codec = payload.get("codec", "h264")
    if codec not in ("h264", "vp8"):
        raise ValueError("unsupported codec")
    width = int(payload.get("width", 1280))
    height = int(payload.get("height", 800))
    fps = int(payload.get("fps", 15))
    bitrate = int(payload.get("bitrateKbps", 1500))
    if not (320 <= width <= 1920 and 240 <= height <= 1200):
        raise ValueError("resolution out of range")
    if not (1 <= fps <= 30):
        raise ValueError("fps out of range")
    if not (200 <= bitrate <= 8000):
        raise ValueError("bitrate out of range")
    if payload.get("capture", "window") not in ("window", "root"):
        raise ValueError("invalid capture mode")


async def on_startup(_app: web.Application) -> None:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    log(f"listening on 0.0.0.0:{PORT}; results={RESULTS_DIR}; turn={len(TURN_URLS)} policy={ICE_POLICY}")


async def on_shutdown(_app: web.Application) -> None:
    if active_session is not None:
        await active_session.stop("server_shutdown")


def create_app() -> web.Application:
    app = web.Application(client_max_size=32 * 1024 * 1024)
    app.router.add_get("/healthz", handle_healthz)
    app.router.add_get("/api/time", handle_time)
    app.router.add_post("/api/marker", handle_marker)
    app.router.add_get("/api/markers", handle_markers)
    app.router.add_post("/api/report", handle_report)
    app.router.add_get("/api/status", handle_status)
    app.router.add_get("/ws", handle_ws)
    app.router.add_get("/sender.html", handle_static)
    app.router.add_get("/receiver.html", handle_static)
    app.router.add_get("/favicon.ico", handle_favicon)
    app.router.add_get("/", handle_root)
    app.on_startup.append(on_startup)
    app.on_shutdown.append(on_shutdown)
    return app


def main() -> int:
    if not TOKEN:
        print("POC_TOKEN is required", file=sys.stderr)
        return 2
    if shutil.which("xdotool") is None:
        log("warning: xdotool not found in PATH")
    web.run_app(create_app(), host="0.0.0.0", port=PORT, print=None, access_log=None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
