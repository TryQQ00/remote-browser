#!/usr/bin/env python3
"""Combine receiver reports and sender CPU/memory samples into a summary.

Usage (inside the sender container, where the results volume is mounted):
  python3 /opt/webrtc-poc/scripts/analyze.py /results
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any


def load_json(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def avg(values: list[float]) -> float | None:
    return round(sum(values) / len(values), 4) if values else None


def window_stats(metrics: dict[str, Any], start_ms: int | None, end_ms: int | None) -> dict[str, Any]:
    samples = metrics.get("samples", [])
    if start_ms is not None and end_ms is not None:
        selected = [s for s in samples if start_ms <= s.get("t", 0) <= end_ms]
    else:
        selected = samples
    if not selected:
        return {"samples": 0}
    result: dict[str, Any] = {"samples": len(selected), "from": selected[0]["t"], "to": selected[-1]["t"]}
    container = [s["containerCores"] for s in selected if s.get("containerCores") is not None]
    result["containerCoresAvg"] = avg(container)
    result["containerCoresMax"] = max(container) if container else None
    mem = [s["containerMemBytes"] for s in selected if s.get("containerMemBytes") is not None]
    result["containerMemAvgMB"] = round(avg(mem) / (1024 * 1024), 1) if mem else None
    result["containerMemMaxMB"] = round(max(mem) / (1024 * 1024), 1) if mem else None
    categories: dict[str, Any] = {}
    for name in ("chrome", "gst", "signal", "xvfb", "desktop", "python-other", "other"):
        cores = [s["categories"][name]["cores"] for s in selected]
        rss = [s["categories"][name]["rssBytes"] for s in selected]
        categories[name] = {
            "avgCores": avg(cores),
            "maxCores": max(cores) if cores else None,
            "avgRssMB": round(avg(rss) / (1024 * 1024), 1) if rss else None,
            "maxRssMB": round(max(rss) / (1024 * 1024), 1) if rss else None,
            "avgCount": round(avg([s["categories"][name]["count"] for s in selected]) or 0, 1),
        }
    result["categories"] = categories
    return result


def main() -> int:
    results_dir = Path(sys.argv[1] if len(sys.argv) > 1 else "/results")
    reports: dict[str, dict[str, Any]] = {}
    metrics: dict[str, dict[str, Any]] = {}
    for path in sorted(results_dir.glob("report-*.json")):
        data = load_json(path)
        if data:
            reports[data.get("label", path.stem)] = data
    for path in sorted(results_dir.glob("metrics-*.json")):
        data = load_json(path)
        if data:
            metrics[data.get("label", path.stem)] = data

    rows: list[dict[str, Any]] = []
    for label, report in reports.items():
        metric = metrics.get(label)
        remote_offer_at = report.get("remoteOfferAt")
        finished_at = report.get("finishedAt")
        window = window_stats(metric, remote_offer_at, finished_at) if metric else {"samples": 0}
        stats = report.get("stats", {})
        markers = report.get("markers", {})
        latency = markers.get("latencyMs", {})
        row = {
            "label": label,
            "reason": report.get("reason"),
            "codec": report.get("params", {}).get("codec"),
            "encoder": report.get("params", {}).get("encoder") or ("vp8" if report.get("params", {}).get("codec") == "vp8" else "x264"),
            "targetFps": report.get("params", {}).get("fps"),
            "targetKbps": report.get("params", {}).get("bitrateKbps"),
            "capture": report.get("params", {}).get("capture"),
            "video": f"{report.get('video', {}).get('videoWidth')}x{report.get('video', {}).get('videoHeight')}",
            "avgFps": round(stats.get("avgFpsInWindow"), 2) if stats.get("avgFpsInWindow") is not None else None,
            "avgBitrateKbps": round(stats.get("avgBitrateKbps"), 1) if stats.get("avgBitrateKbps") is not None else None,
            "framesDecoded": stats.get("framesDecodedTotal"),
            "timeToFirstFrameMs": report.get("timeToFirstFrameMs"),
            "latencyP50Ms": round(latency["p50"], 1) if latency.get("p50") is not None else None,
            "latencyP95Ms": round(latency["p95"], 1) if latency.get("p95") is not None else None,
            "latencyMatched": markers.get("matchedTransitions"),
            "candidatePair": report.get("selectedCandidatePair"),
            "errors": len(report.get("errors", [])),
            "errorSample": (report.get("errors") or [None])[0],
            "metricsSamplesInWindow": window.get("samples"),
            "containerCoresAvg": window.get("containerCoresAvg"),
            "containerCoresMax": window.get("containerCoresMax"),
            "containerMemMaxMB": window.get("containerMemMaxMB"),
            "chromeCoresAvg": window.get("categories", {}).get("chrome", {}).get("avgCores"),
            "gstCoresAvg": window.get("categories", {}).get("gst", {}).get("avgCores"),
            "gstCoresMax": window.get("categories", {}).get("gst", {}).get("maxCores"),
            "chromeRssMB": window.get("categories", {}).get("chrome", {}).get("avgRssMB"),
            "gstRssMB": window.get("categories", {}).get("gst", {}).get("avgRssMB"),
            "signalRssMB": window.get("categories", {}).get("signal", {}).get("avgRssMB"),
            "xvfbCoresAvg": window.get("categories", {}).get("xvfb", {}).get("avgCores"),
            "xvfbRssMB": window.get("categories", {}).get("xvfb", {}).get("avgRssMB"),
        }
        rows.append(row)

    baseline = {}
    for label, metric in metrics.items():
        if label.startswith("baseline"):
            baseline[label] = {
                "wholeRun": window_stats(metric, None, None),
                "cpuModel": metric.get("cpuModel"),
                "osCpus": metric.get("osCpus"),
                "cpusLimit": metric.get("cpusLimit"),
                "loadavg": metric.get("loadavg"),
            }

    summary = {
        "resultsDir": str(results_dir),
        "generatedAt": __import__("time").strftime("%Y-%m-%dT%H:%M:%S%z"),
        "reports": rows,
        "baselines": baseline,
        "metricsMetadata": {
            label: {
                "cpusLimit": m.get("cpusLimit"),
                "cpuModel": m.get("cpuModel"),
                "osCpus": m.get("osCpus"),
                "seconds": m.get("seconds"),
                "loadavg": m.get("loadavg"),
            }
            for label, m in metrics.items()
        },
    }
    out_json = results_dir / "summary.json"
    out_json.write_text(json.dumps(summary, indent=2), encoding="utf-8")

    lines: list[str] = []
    lines.append("# WebRTC PoC measured results\n")
    lines.append(f"Results directory: `{results_dir}`  ")
    lines.append(f"Generated: {summary['generatedAt']}\n")
    lines.append("## Stream tests\n")
    lines.append(
        "| Test | Codec | Target | Decoded | Avg fps | Avg Mbps | First frame ms | Latency p50/p95 ms | Container CPU avg/max (cores) | GStreamer CPU avg/max | Chrome CPU avg | GStreamer RSS MiB | Container mem max MiB | Errors |"
    )
    lines.append("|---|---|---|---|---|---:|---:|---|---|---|---:|---:|---:|---:|")
    for row in rows:
        lines.append(
            "| {label} | {codec}/{encoder} | {targetFps} fps @ {targetKbps} kbps | {video} | {fps} | {mbps} | {first} | {p50}/{p95} | {cpu}/{cpumax} | {gst}/{gstmax} | {chrome} | {gstrss} | {mem} | {errors} |".format(
                label=row["label"],
                codec=row["codec"],
                encoder=row["encoder"],
                targetFps=row["targetFps"],
                targetKbps=row["targetKbps"],
                video=row["video"],
                fps=row["avgFps"],
                mbps=round(row["avgBitrateKbps"] / 1000, 2) if row["avgBitrateKbps"] is not None else None,
                first=row["timeToFirstFrameMs"],
                p50=row["latencyP50Ms"],
                p95=row["latencyP95Ms"],
                cpu=row["containerCoresAvg"],
                cpumax=row["containerCoresMax"],
                gst=row["gstCoresAvg"],
                gstmax=row["gstCoresMax"],
                chrome=row["chromeCoresAvg"],
                gstrss=row["gstRssMB"],
                mem=row["containerMemMaxMB"],
                errors=row["errors"],
            )
        )
    lines.append("\n## Baseline (no WebRTC viewer, Chrome test page animating)\n")
    lines.append("| Baseline | Container CPU avg (cores) | Chrome CPU avg | Container mem max MiB | Limit |")
    lines.append("|---|---:|---:|---:|---:|")
    for label, data in baseline.items():
        run = data["wholeRun"]
        lines.append(
            "| {label} | {cpu} | {chrome} | {mem} | {limit} |".format(
                label=label,
                cpu=run.get("containerCoresAvg"),
                chrome=run.get("categories", {}).get("chrome", {}).get("avgCores"),
                mem=run.get("containerMemMaxMB"),
                limit=data.get("cpusLimit"),
            )
        )
    lines.append("\n## Notes\n")
    lines.append("- All numbers are from local Docker Desktop (WSL2) on the host CPU shown in `summary.json`; they are **not** production VPS measurements.")
    lines.append("- `containerCores*` is the sender container's cgroup CPU usage (1.0 = one full core). `gst` is the Python/GStreamer sidecar process tree; `chrome` aggregates all Chrome processes; Xvfb is separate (`xvfbCoresAvg`).")
    lines.append("- `chromeRssMB` sums per-process RSS, which double-counts shared pages and is not a memory budget; use `containerMemMaxMB` (cgroup memory.current) for memory planning.")
    lines.append("- `average fps`/`Mbps` are computed from WebRTC inbound-rtp counters over the report window; the test page is a continuously animating synthetic canvas.")
    lines.append("- Latency p50/p95 comes from a two-state marker panel toggled every 700 ms: receiver-clock detection of the decoded video pixel minus sender-clock marker timestamp, with measured clock offset applied. It includes capture/encode/network/decode/jitter-buffer but not client compositing/display scan-out.")
    lines.append("- Receiver CPU/RAM is the local headless Chrome client, not a phone or the VPS; it is reported separately in the notes.")
    lines.append("- Rows with `None` mean the report or metrics file was not produced. This suite was paused mid-way for an unrelated production latency baseline; after resume, baseline + H.264@15fps + VP8@15fps completed, and H.264@30fps produced a report/snapshot without a CPU sampler. VP8@30fps, 0.75-CPU and OpenH264 tests did not run. See `run-poc-interrupted.log`.")
    (results_dir / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {out_json} and {results_dir / 'summary.md'}")
    print("\n".join(lines[:60]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
