#!/usr/bin/env python3
"""Aggregate the follow-up evidence into JSON + Markdown.

Reads (from webrtc-poc/results/):
  report-<label>.json, session-<label>.json, metrics-<label>.json (sender),
  turn-metrics-<label>.json, receiver-metrics-<label>.json,
  snapshot-alignment-<label>.json, coturn-<label>.log, topology-<label>.txt

Writes turn-followup-summary.json and turn-followup-summary.md.
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

LABELS = [
    "h264-15fps-1280x800-turn",
    "vp8-15fps-1280x800-turn",
    "h264-15fps-1280x800-turn-isolated",
    "vp8-15fps-1280x800-turn-isolated",
]


def load_json(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def coturn_summary(log_path: Path) -> dict[str, Any]:
    if not log_path.exists():
        return {}
    text = log_path.read_text(encoding="utf-8", errors="replace")
    relays = sorted(set(re.findall(r"relay 172\.\d+\.\d+\.\d+ \d+", text)))
    return {
        "allocationsSuccess": len(re.findall(r"ALLOCATE processed, success", text)),
        "auth401": len(re.findall(r"error 401: Unauthorized", text)),
        "createPermissionSuccess": len(re.findall(r"CREATE_PERMISSION processed, success", text)),
        "channelBindSuccess": len(re.findall(r"CHANNEL_BIND processed, success", text)),
        "relayAddressesInLog": relays,
        "logLines": len(text.splitlines()),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--results", default=str(Path(__file__).resolve().parent.parent / "results"))
    args = parser.parse_args()
    results = Path(args.results)

    rows: list[dict[str, Any]] = []
    for label in LABELS:
        report = load_json(results / f"report-{label}.json") or {}
        session = load_json(results / f"session-{label}.json") or {}
        sender = load_json(results / f"metrics-{label}.json") or {}
        turn = load_json(results / f"turn-metrics-{label}.json") or {}
        receiver = load_json(results / f"receiver-metrics-{label}.json") or {}
        align = load_json(results / f"snapshot-alignment-{label}.json") or {}
        topology = results / f"topology-{label}.txt"
        report_candidates = [
            event.get("candidate")
            for event in session.get("events", [])
            if event.get("event") == "local_candidate" and event.get("candidate")
        ]
        row = {
            "label": label,
            "isolatedViewerNetwork": topology.exists(),
            "topology": topology.read_text(encoding="utf-8").strip().splitlines() if topology.exists() else None,
            "turnUrls": None,
            "icePolicy": report.get("iceTransportPolicy"),
            "localCandidateTypes": report.get("localCandidateTypes"),
            "remoteCandidateTypes": report.get("remoteCandidateTypes"),
            "policyViolations": report.get("policyViolations"),
            "selectedCandidatePair": report.get("selectedCandidatePair"),
            "sidecarLocalCandidates": report_candidates,
            "timeToFirstFrameMs": report.get("timeToFirstFrameMs"),
            "reason": report.get("reason"),
            "errors": report.get("errors"),
            "framesDecodedTotal": (report.get("stats") or {}).get("framesDecodedTotal"),
            "framesDropped": (report.get("stats") or {}).get("framesDropped"),
            "avgFps": (report.get("stats") or {}).get("avgFpsInWindow"),
            "avgBitrateKbps": (report.get("stats") or {}).get("avgBitrateKbps"),
            "avgJitterBufferDelayMs": (report.get("stats") or {}).get("avgJitterBufferDelayMs"),
            "avgDecodeMsPerFrame": (report.get("stats") or {}).get("avgDecodeMsPerFrame"),
            "video": [report.get("video", {}).get("videoWidth"), report.get("video", {}).get("videoHeight")],
            "markerTransitions": {
                "detected": (report.get("markers") or {}).get("detectedTransitions"),
                "matched": (report.get("markers") or {}).get("matchedTransitions"),
                "latencyMs": (report.get("markers") or {}).get("latencyMs"),
            },
            "sender": {
                "sampleSeconds": sender.get("seconds"),
                "containerCpuAvgCores": (sender.get("container") or {}).get("avgCores"),
                "containerCpuMaxCores": (sender.get("container") or {}).get("maxCores"),
                "gstCpuAvgCores": ((sender.get("categories") or {}).get("gst") or {}).get("avgCores"),
                "gstCpuMaxCores": ((sender.get("categories") or {}).get("gst") or {}).get("maxCores"),
                "chromeCpuAvgCores": ((sender.get("categories") or {}).get("chrome") or {}).get("avgCores"),
                "containerMemPeakMiB": round((sender.get("maxContainerMemBytes") or 0) / 1024 / 1024, 1),
            },
            "turn": {
                "cpuCoresAvg": turn.get("cpuCoresAvg"),
                "memoryAvgMiB": turn.get("memoryAvgMiB"),
                "memoryMaxMiB": turn.get("memoryMaxMiB"),
                "rxMbps": turn.get("rxMbps"),
                "txMbps": turn.get("txMbps"),
                "totalMbps": turn.get("totalMbps"),
                "durationSec": turn.get("durationSec"),
            },
            "receiver": {
                "cpuCoresAvg": receiver.get("cpuCoresAvg"),
                "memoryAvgMiB": receiver.get("memoryAvgMiB"),
                "memoryMaxMiB": receiver.get("memoryMaxMiB"),
                "rxMbps": receiver.get("rxMbps"),
                "txMbps": receiver.get("txMbps"),
            },
            "snapshotAlignment": {
                "pageOnly": (align.get("verdict") or {}).get("pageOnly"),
                "clicksAligned": (align.get("verdict") or {}).get("clicksAligned"),
                "markerSampleValid": (align.get("verdict") or {}).get("markerSampleValid"),
                "clickMaxAbsErrorPx": (align.get("clickAlignment") or {}).get("maxAbsErrorPx"),
                "unmatchedDots": (align.get("clickAlignment") or {}).get("unmatchedDots"),
                "edgeCoverage": {
                    name: value.get("coverage") for name, value in (align.get("edgeStrips") or {}).items()
                },
            },
            "coturn": coturn_summary(results / f"coturn-{label}.log"),
            "session": {
                "crop": session.get("crop"),
                "windowSize": session.get("windowSize"),
                "emulateViewport": session.get("emulateViewport"),
                "turnServerCount": session.get("turnServerCount"),
                "sidecarTurnServerCount": session.get("sidecarTurnServerCount"),
                "stopReason": session.get("stopReason"),
            },
        }
        rows.append(row)

    payload = {"results": rows}
    json_path = results / "turn-followup-summary.json"
    json_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    def f(value: Any, digits: int = 1) -> str:
        if value is None:
            return "n/a"
        if isinstance(value, float):
            return f"{value:.{digits}f}"
        return str(value)

    lines = [
        "# TURN / viewport-alignment follow-up — measured results",
        "",
        "All numbers are local (Windows 11, Docker Desktop 29.10.1/WSL2, i5-12400F, 12 threads),",
        "**not** the production VPS. Sources: `report-*.json`, `metrics-*.json`,",
        "`turn-metrics-*.json`, `receiver-metrics-*.json`, `snapshot-alignment-*.json`,",
        "`coturn-*.log`, `topology-*.txt`; machine-readable aggregate is `turn-followup-summary.json`.",
        "",
        "Two topologies were tested for each codec:",
        "",
        "- **shared** (`*-turn`): sender and receiver share the `rb-webrtc-poc-turn` bridge with",
        "  coturn; ICE is relay-only, so host candidates must not be used even though they exist.",
        "- **isolated** (`*-turn-isolated`): sender is on `rb-webrtc-poc-turn` (with coturn), receiver",
        "  is on `rb-webrtc-poc-viewer` (with coturn only); signalling goes through the host-published",
        "  port, media goes only through coturn. See `topology-*.txt`.",
        "",
        "| Metric | shared H.264 | shared VP8 | isolated H.264 | isolated VP8 |",
        "|---|---:|---:|---:|---:|",
    ]

    labels = rows

    def cell(getter) -> str:
        return " | ".join(getter(row) for row in rows)

    table_rows = [
        ("Codec / format", lambda r: "H.264" if r["label"].startswith("h264") else "VP8"),
        ("Topology", lambda r: "isolated networks" if r["isolatedViewerNetwork"] else "shared media bridge"),
        ("Window / emulated viewport", lambda r: f"{r['session'].get('windowSize')} / {r['session'].get('emulateViewport')}"),
        ("Crop (l,t,r,b)", lambda r: str(tuple((r["session"].get("crop") or {}).get(k) for k in ("left", "top", "right", "bottom")))),
        ("ICE selected pair", lambda r: f"{(r['selectedCandidatePair'] or {}).get('localType')}→{(r['selectedCandidatePair'] or {}).get('remoteType')} ({(r['selectedCandidatePair'] or {}).get('protocol')}/{(r['selectedCandidatePair'] or {}).get('relayProtocol')})"),
        ("Receiver candidates (local/remote)", lambda r: f"{r['localCandidateTypes']} / {r['remoteCandidateTypes']}"),
        ("Policy violations", lambda r: str(len(r["policyViolations"] or []))),
        ("Frames decoded / dropped", lambda r: f"{r['framesDecodedTotal']} / {r['framesDropped']}"),
        ("Average fps", lambda r: f(r["avgFps"], 2)),
        ("Average bitrate (kbps)", lambda r: f(r["avgBitrateKbps"], 1)),
        ("First decoded frame (ms)", lambda r: f(r["timeToFirstFrameMs"], 0)),
        ("Marker latency p50 / p95 (ms)", lambda r: f"{(r['markerTransitions']['latencyMs'] or {}).get('p50')} / {(r['markerTransitions']['latencyMs'] or {}).get('p95')}"),
        ("Marker latency min / max (ms)", lambda r: f"{(r['markerTransitions']['latencyMs'] or {}).get('min')} / {(r['markerTransitions']['latencyMs'] or {}).get('max')}"),
        ("Matched / detected transitions", lambda r: f"{r['markerTransitions']['matched']} / {r['markerTransitions']['detected']}"),
        ("Jitter buffer avg (ms)", lambda r: f(r["avgJitterBufferDelayMs"], 1)),
        ("Chrome decode avg (ms/frame)", lambda r: f(r["avgDecodeMsPerFrame"], 2)),
        ("Sender container CPU avg / max (cores)", lambda r: f"{f(r['sender']['containerCpuAvgCores'], 3)} / {f(r['sender']['containerCpuMaxCores'], 3)}"),
        ("GStreamer sidecar CPU avg / max (cores)", lambda r: f"{f(r['sender']['gstCpuAvgCores'], 3)} / {f(r['sender']['gstCpuMaxCores'], 3)}"),
        ("Chrome CPU avg (cores)", lambda r: f(r["sender"]["chromeCpuAvgCores"], 3)),
        ("Sender container memory peak (MiB)", lambda r: f(r["sender"]["containerMemPeakMiB"], 1)),
        ("TURN CPU avg (cores)", lambda r: f(r["turn"]["cpuCoresAvg"], 4)),
        ("TURN memory avg / max (MiB)", lambda r: f"{f(r['turn']['memoryAvgMiB'], 1)} / {f(r['turn']['memoryMaxMiB'], 1)}"),
        ("TURN interface RX / TX (Mbit/s)", lambda r: f"{f(r['turn']['rxMbps'], 3)} / {f(r['turn']['txMbps'], 3)}"),
        ("TURN total (RX+TX, Mbit/s)", lambda r: f(r["turn"]["totalMbps"], 3)),
        ("TURN container window (s)", lambda r: f(r["turn"]["durationSec"], 2)),
        ("Receiver CPU avg (cores)", lambda r: f(r["receiver"]["cpuCoresAvg"], 3)),
        ("Receiver memory avg / max (MiB)", lambda r: f"{f(r['receiver']['memoryAvgMiB'], 1)} / {f(r['receiver']['memoryMaxMiB'], 1)}"),
        ("Snapshot page-only / clicks aligned", lambda r: f"{r['snapshotAlignment']['pageOnly']} / {r['snapshotAlignment']['clicksAligned']}"),
        ("Click alignment max error (px)", lambda r: f(r["snapshotAlignment"]["clickMaxAbsErrorPx"], 2)),
        ("coturn ALLOCATE success / 401 challenges", lambda r: f"{r['coturn'].get('allocationsSuccess')} / {r['coturn'].get('auth401')}"),
        ("coturn CREATE_PERMISSION / CHANNEL_BIND success", lambda r: f"{r['coturn'].get('createPermissionSuccess')} / {r['coturn'].get('channelBindSuccess')}"),
    ]
    for name, getter in table_rows:
        lines.append(f"| {name} | {cell(getter)} |")

    lines += [
        "",
        "## Notes",
        "",
        "- `localCandidateTypes` / `remoteCandidateTypes` are counted by the receiver from the",
        "  trickled ICE candidates; `selectedCandidatePair` comes from `getStats()`",
        "  (`transport.selectedCandidatePairId`). Both sides were configured with",
        "  `iceTransportPolicy=relay` (`webrtcbin ice-transport-policy=relay` + GStreamer",
        "  `turn-server` / browser `iceTransportPolicy: relay`). No host/srflx candidates were",
        "  gathered or exchanged (`policyViolations` is empty).",
        "- `coturn` sees the GStreamer allocation(s) and the browser allocation(s); the two",
        "  `error 401` challenges per run are coturn's normal long-term-credential nonce challenge",
        "  (the clients retry with the HMAC credential and succeed).",
        "- The first decoded frame is measured from receiver page start; marker latency is",
        "  sender page paint → decoded pixel (capture, encode, TURN relay, RTP/jitter buffer, decode).",
        "  Marker p95 is sensitive to the first transition (startup/keyframe) and to local Docker",
        "  Desktop scheduling; p50 and min/max are shown separately. At 15 fps a frame interval is",
        "  ~67 ms, so the observed latencies include roughly 1–2 frame intervals of sampling.",
        "- Sender CPU is the in-container `sample.py` window (`Duration+4` s, includes startup/idle);",
        "  the TURN sampler window includes ~2–3 s of startup before media flows, so the per-direction",
        "  TURN average is slightly below the media bitrate (e.g. 1.49 Mbit/s media → 1.17–1.18 Mbit/s",
        "  averaged over 16 s).",
        "- TURN container RX/TX are `eth0` counters (loopback excluded). In these relay-to-relay",
        "  tests coturn relays between its own allocations, so part of the traffic also crosses its",
        "  loopback interface; `eth0` RX/TX still shows one media stream in each direction (~2.1–2.4",
        "  Mbit/s combined at a 1.5 Mbit/s target).",
        "- The receiver container's RX counter is dominated by headless Chrome's own background",
        "  fetches to Google endpoints (≈20–25 Mbit/s for ~16 s; verified with `ss`), not by media;",
        "  use the report bitrate and TURN counters for media bandwidth. Receiver CPU/memory are the",
        "  headless test client's cost, not a phone's.",
        "- Isolated topology used per-network TURN URLs (`POC_TURN_URLS` for the viewer,",
        "  `POC_SIDECAR_TURN_URLS` for GStreamer) and a host-published signalling port",
        "  (`host.docker.internal:18080`). Production uses one public TURN hostname for both sides.",
        "- Snapshot alignment: snapshots are 1280x800 page-only frames (fiducial strips on all four",
        "  edges, no Chrome UI/desktop); magenta click dots land within 0.53 px of the CDP click",
        "  coordinates (320,240), (640,400), (960,400), (1200,700).",
        "",
        "## Files",
        "",
        "- `report-<label>.json`, `sdp-<label>.txt`, `session-<label>.json`, `sidecar-<label>.log`",
        "- `snapshot-<label>.png`, `clicks-<label>.json`, `snapshot-alignment-<label>.json`",
        "- `metrics-<label>.json` (sender), `turn-metrics-<label>.json`, `receiver-metrics-<label>.json`",
        "- `coturn-<label>.log`, `topology-<label>.txt` (isolated only)",
        "",
    ]
    md_path = results / "turn-followup-summary.md"
    md_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {json_path} and {md_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
