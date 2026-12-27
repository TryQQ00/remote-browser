#!/usr/bin/env python3
"""Sample container and per-process CPU/RSS while a WebRTC test runs.

Runs inside the sender container (cgroup v2 on Ubuntu 24.04) and writes JSON
that the host harness combines with report-<label>.json. It measures:

  * container CPU from /sys/fs/cgroup/cpu.stat (cores = CPU-seconds / wall-seconds)
  * per-category CPU and RSS from /proc/<pid>/{stat,status}, split into
    chrome / gst / signal / xvfb / desktop / other so the incremental cost of
    the GStreamer sidecar can be separated from the browser and desktop.

This is a local PoC measurement tool; production should use cAdvisor/Docker
stats plus the existing agent metrics.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import time
from pathlib import Path
from typing import Any

CLK_TCK = os.sysconf("SC_CLK_TCK")
PAGE_SIZE = os.sysconf("SC_PAGE_SIZE")
CATEGORIES = ("chrome", "gst", "signal", "xvfb", "desktop", "python-other", "other")


def read_cgroup() -> tuple[float | None, int | None, str]:
    """Return (cpu_usage_seconds, memory_bytes, version)."""
    v2_cpu = Path("/sys/fs/cgroup/cpu.stat")
    v2_mem = Path("/sys/fs/cgroup/memory.current")
    if v2_cpu.exists():
        usage_usec = None
        for line in v2_cpu.read_text().splitlines():
            if line.startswith("usage_usec "):
                usage_usec = int(line.split()[1])
                break
        mem = int(v2_mem.read_text().strip()) if v2_mem.exists() else None
        return (usage_usec / 1_000_000 if usage_usec is not None else None, mem, "v2")
    v1_cpu = Path("/sys/fs/cgroup/cpuacct/cpuacct.usage")
    v1_mem = Path("/sys/fs/cgroup/memory/memory.usage_in_bytes")
    if v1_cpu.exists():
        cpu = int(v1_cpu.read_text().strip()) / 1_000_000_000
        mem = int(v1_mem.read_text().strip()) if v1_mem.exists() else None
        return (cpu, mem, "v1")
    return (None, None, "unknown")


def categorize(comm: str, cmdline: str, pid: int) -> str:
    lower_comm = comm.lower()
    lower_cmd = cmdline.lower()
    if "webrtc_sender.py" in lower_cmd:
        return "gst"
    if "signal_server.py" in lower_cmd:
        return "signal"
    if "sample.py" in lower_cmd:
        return "other"
    if "chrome" in lower_comm or "/opt/google/chrome" in lower_cmd or "google-chrome" in lower_cmd:
        return "chrome"
    if lower_comm == "xvfb":
        return "xvfb"
    if lower_comm in ("fluxbox", "xlogo", "xmessage") or "fluxbox" in lower_cmd:
        return "desktop"
    if lower_comm.startswith("python"):
        return "python-other"
    return "other"


def scan_processes() -> dict[int, dict[str, Any]]:
    result: dict[int, dict[str, Any]] = {}
    proc = Path("/proc")
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            stat = (entry / "stat").read_text()
            close = stat.rfind(")")
            comm = stat[stat.find("(") + 1 : close]
            fields = stat[close + 2 :].split()
            utime = int(fields[11])
            stime = int(fields[12])
            status = (entry / "status").read_text()
            rss_kb = 0
            for line in status.splitlines():
                if line.startswith("VmRSS:"):
                    rss_kb = int(line.split()[1])
                    break
            cmdline = (entry / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "replace").strip()
            result[pid] = {
                "pid": pid,
                "comm": comm,
                "category": categorize(comm, cmdline, pid),
                "ticks": utime + stime,
                "rss": rss_kb * 1024,
                "cmdline": cmdline[:200],
            }
        except (OSError, ValueError, IndexError):
            continue
    return result


def aggregate(processes: dict[int, dict[str, Any]], previous: dict[int, int], dt: float) -> dict[str, Any]:
    categories: dict[str, dict[str, Any]] = {
        name: {"cores": 0.0, "rssBytes": 0, "count": 0, "pids": []} for name in CATEGORIES
    }
    for pid, info in processes.items():
        category = info["category"]
        old_ticks = previous.get(pid, info["ticks"])
        delta_ticks = max(0, info["ticks"] - old_ticks)
        cores = delta_ticks / CLK_TCK / dt if dt > 0 else 0.0
        bucket = categories[category]
        bucket["cores"] += cores
        bucket["rssBytes"] += info["rss"]
        bucket["count"] += 1
        bucket["pids"].append(pid)
    for bucket in categories.values():
        bucket["cores"] = round(bucket["cores"], 4)
    return categories


def read_cpu_model() -> str:
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or "unknown"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--seconds", type=float, default=20.0)
    parser.add_argument("--interval", type=float, default=1.0)
    parser.add_argument("--label", default="run")
    parser.add_argument("--out", default="")
    parser.add_argument("--cpus", type=float, default=0.0, help="container CPU limit for reference")
    args = parser.parse_args()

    cgroup_cpu_start, _, version = read_cgroup()
    wall_start = time.time()
    previous_ticks: dict[int, int] = {pid: info["ticks"] for pid, info in scan_processes().items()}
    last_time = wall_start
    last_cgroup = cgroup_cpu_start
    samples: list[dict[str, Any]] = []
    mem_max = 0

    deadline = wall_start + args.seconds
    while True:
        now = time.time()
        if now >= deadline:
            break
        time.sleep(min(args.interval, max(0.05, deadline - now)))
        now = time.time()
        dt = now - last_time
        processes = scan_processes()
        categories = aggregate(processes, previous_ticks, dt)
        cgroup_cpu, mem, _ = read_cgroup()
        container_cores = None
        if cgroup_cpu is not None and last_cgroup is not None and dt > 0:
            container_cores = round((cgroup_cpu - last_cgroup) / dt, 4)
        if mem:
            mem_max = max(mem_max, mem)
        samples.append(
            {
                "t": int(now * 1000),
                "elapsed": round(now - wall_start, 3),
                "containerCores": container_cores,
                "containerMemBytes": mem,
                "categories": categories,
            }
        )
        previous_ticks = {pid: info["ticks"] for pid, info in processes.items()}
        last_time = now
        last_cgroup = cgroup_cpu

    # Summary over the whole sampling window.
    def summarize(key: str | None) -> dict[str, Any]:
        values = []
        for sample in samples:
            if key is None:
                if sample["containerCores"] is not None:
                    values.append(sample["containerCores"])
            else:
                values.append(sample["categories"][key]["cores"])
        if not values:
            return {"samples": 0}
        ordered = sorted(values)
        p95 = ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))]
        return {
            "samples": len(values),
            "avgCores": round(sum(values) / len(values), 4),
            "maxCores": max(values),
            "p95Cores": p95,
        }

    category_summary: dict[str, Any] = {}
    for name in CATEGORIES:
        rss_values = [s["categories"][name]["rssBytes"] for s in samples]
        counts = [s["categories"][name]["count"] for s in samples]
        summary = summarize(name)
        summary["avgRssBytes"] = int(sum(rss_values) / len(rss_values)) if rss_values else 0
        summary["maxRssBytes"] = max(rss_values) if rss_values else 0
        summary["avgCount"] = round(sum(counts) / len(counts), 2) if counts else 0
        category_summary[name] = summary

    output = {
        "label": args.label,
        "startedAt": int(wall_start * 1000),
        "endedAt": int(time.time() * 1000),
        "seconds": round(time.time() - wall_start, 3),
        "interval": args.interval,
        "cgroupVersion": version,
        "cpusLimit": args.cpus or None,
        "osCpus": os.cpu_count(),
        "cpuModel": read_cpu_model(),
        "loadavg": os.getloadavg() if hasattr(os, "getloadavg") else None,
        "container": summarize(None),
        "maxContainerMemBytes": mem_max,
        "memLimitBytes": read_mem_limit(),
        "categories": category_summary,
        "samples": samples,
    }
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(output, indent=2), encoding="utf-8")
        print(f"metrics written to {out_path}")
    else:
        print(json.dumps(output, indent=2))
    return 0


def read_mem_limit() -> int | None:
    for path in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
        try:
            value = Path(path).read_text().strip()
            if value != "max":
                return int(value)
        except (OSError, ValueError):
            continue
    return None


if __name__ == "__main__":
    raise SystemExit(main())
