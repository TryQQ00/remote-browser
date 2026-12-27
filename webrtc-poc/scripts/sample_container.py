#!/usr/bin/env python3
"""Host-side cgroup/network sampler for a Docker container (TURN/receiver).

Runs on the host (needs the `docker` CLI) and polls the container's cgroup v2
counters and /proc/net/dev through `docker exec`. It complements
scripts/sample.py (which runs inside the sender container and samples
per-process Chrome/GStreamer CPU).

Why: the TURN validation must show whether the relay path was actually used,
so we record coturn's CPU, memory and interface byte counters for the duration
of a relay-only WebRTC session. The receiver container is sampled the same way.

Example:
    python3 sample_container.py --container rb-webrtc-poc-turn \
        --label h264-turn --seconds 16 --interval 0.5 \
        --out results/turn-metrics-h264.json
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

SNAPSHOT_CMD = (
    "cat /sys/fs/cgroup/cpu.stat 2>/dev/null; echo ---MEM---; "
    "cat /sys/fs/cgroup/memory.current 2>/dev/null; echo ---PEAK---; "
    "cat /sys/fs/cgroup/memory.peak 2>/dev/null; echo ---NET---; "
    "cat /proc/net/dev"
)


def read_snapshot(container: str) -> dict[str, Any]:
    completed = subprocess.run(
        ["docker", "exec", container, "sh", "-c", SNAPSHOT_CMD],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if completed.returncode != 0:
        raise RuntimeError(f"docker exec {container} failed: {completed.stderr.strip()}")
    text = completed.stdout
    cpu_usec = None
    match = re.search(r"^usage_usec (\d+)", text, re.MULTILINE)
    if match:
        cpu_usec = int(match.group(1))
    sections = re.split(r"^---(\w+)---\s*$", text, flags=re.MULTILINE)
    memory = peak = None
    net_text = ""
    for index in range(1, len(sections) - 1, 2):
        name, body = sections[index], sections[index + 1]
        if name == "MEM":
            memory = int(body.strip()) if body.strip().isdigit() else None
        elif name == "PEAK":
            peak = int(body.strip()) if body.strip().isdigit() else None
        elif name == "NET":
            net_text = body
    rx = tx = 0
    for line in net_text.splitlines():
        line = line.strip()
        if ":" not in line:
            continue
        iface, _, stats = line.partition(":")
        iface = iface.strip()
        if iface == "lo":
            continue
        fields = stats.split()
        if len(fields) >= 9:
            rx += int(fields[0])
            tx += int(fields[8])
    return {"at": time.time(), "cpuUsec": cpu_usec, "memoryBytes": memory, "memoryPeakBytes": peak, "rxBytes": rx, "txBytes": tx}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--container", required=True)
    parser.add_argument("--label", default="container")
    parser.add_argument("--seconds", type=float, default=16.0)
    parser.add_argument("--interval", type=float, default=0.5)
    parser.add_argument("--out", default="")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    started = time.time()
    samples: list[dict[str, Any]] = []
    deadline = started + args.seconds
    while True:
        try:
            samples.append(read_snapshot(args.container))
        except Exception as error:  # noqa: BLE001
            print(f"snapshot failed: {error}", file=sys.stderr)
            break
        if time.time() >= deadline:
            break
        time.sleep(args.interval)

    summary: dict[str, Any] = {"container": args.container, "label": args.label, "samples": samples}
    if len(samples) >= 2:
        first, last = samples[0], samples[-1]
        wall = last["at"] - first["at"]
        summary["durationSec"] = round(wall, 3)
        if first["cpuUsec"] is not None and last["cpuUsec"] is not None and wall > 0:
            summary["cpuCoresAvg"] = round((last["cpuUsec"] - first["cpuUsec"]) / 1_000_000 / wall, 4)
        memories = [s["memoryBytes"] for s in samples if s["memoryBytes"] is not None]
        if memories:
            summary["memoryAvgMiB"] = round(sum(memories) / len(memories) / 1024 / 1024, 2)
            summary["memoryMaxMiB"] = round(max(memories) / 1024 / 1024, 2)
        peaks = [s["memoryPeakBytes"] for s in samples if s["memoryPeakBytes"] is not None]
        if peaks:
            summary["memoryCgroupPeakMiB"] = round(max(peaks) / 1024 / 1024, 2)
        rx_delta = last["rxBytes"] - first["rxBytes"]
        tx_delta = last["txBytes"] - first["txBytes"]
        summary["rxBytes"] = rx_delta
        summary["txBytes"] = tx_delta
        if wall > 0:
            summary["rxMbps"] = round(rx_delta * 8 / wall / 1_000_000, 3)
            summary["txMbps"] = round(tx_delta * 8 / wall / 1_000_000, 3)
            summary["totalMbps"] = round((rx_delta + tx_delta) * 8 / wall / 1_000_000, 3)

    text = json.dumps(summary, indent=2, ensure_ascii=False)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
    if args.json or not args.out:
        print(text)
    else:
        print(json.dumps({key: value for key, value in summary.items() if key != "samples"}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
