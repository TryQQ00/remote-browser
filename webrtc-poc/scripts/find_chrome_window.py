#!/usr/bin/env python3
"""Locate the visible top-level Google Chrome window on an X display.

The production agent already knows the Chrome main PID (externalChrome.ts) and
the fixed window geometry (--window-position=0,0 --window-size=1600,1000).
Capturing the Chrome window (instead of the X root window) is what keeps the
Xvfb/fluxbox desktop and any non-Chrome windows out of the video stream.

The helper prefers windows owned by the given PID (via _NET_WM_PID), requires
them to be visible, and picks the largest candidate. It is deliberately a
small, separate script so the same discovery logic can be reused by a future
browser-agent integration.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass, asdict


@dataclass
class WindowInfo:
    xid: int
    pid: int | None
    name: str
    width: int
    height: int
    x: int
    y: int
    source: str


def run(*args: str, timeout: float = 5.0) -> tuple[int, str, str]:
    try:
        completed = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return completed.returncode, completed.stdout, completed.stderr
    except (OSError, subprocess.TimeoutExpired) as error:
        return 1, "", str(error)


def search_windows(*args: str) -> list[int]:
    code, stdout, _ = run("xdotool", "search", "--onlyvisible", *args)
    if code != 0:
        return []
    ids: list[int] = []
    for line in stdout.splitlines():
        line = line.strip()
        if re.fullmatch(r"\d+", line):
            ids.append(int(line))
    return ids


def window_geometry(xid: int) -> dict[str, int] | None:
    code, stdout, _ = run("xdotool", "getwindowgeometry", "--shell", str(xid))
    if code != 0:
        return None
    values: dict[str, int] = {}
    for line in stdout.splitlines():
        key, _, value = line.partition("=")
        if key in {"X", "Y", "WIDTH", "HEIGHT", "SCREEN"}:
            try:
                values[key] = int(value.strip())
            except ValueError:
                return None
    if "WIDTH" not in values or "HEIGHT" not in values:
        return None
    return values


def window_name(xid: int) -> str:
    code, stdout, _ = run("xdotool", "getwindowname", str(xid))
    return stdout.strip()[:200] if code == 0 else ""


def window_pid(xid: int) -> int | None:
    code, stdout, _ = run("xdotool", "getwindowpid", str(xid))
    if code != 0:
        return None
    try:
        return int(stdout.strip())
    except ValueError:
        return None


def is_viewable(xid: int) -> bool:
    code, stdout, _ = run("xwininfo", "-id", str(xid))
    return code == 0 and "Map State: IsViewable" in stdout


def collect(candidates: list[int], source: str, chrome_pid: int | None) -> list[WindowInfo]:
    windows: list[WindowInfo] = []
    seen: set[int] = set()
    for xid in candidates:
        if xid in seen:
            continue
        seen.add(xid)
        geometry = window_geometry(xid)
        if geometry is None:
            continue
        if not is_viewable(xid):
            continue
        pid = window_pid(xid)
        windows.append(
            WindowInfo(
                xid=xid,
                pid=pid,
                name=window_name(xid),
                width=geometry["WIDTH"],
                height=geometry["HEIGHT"],
                x=geometry.get("X", 0),
                y=geometry.get("Y", 0),
                source=source,
            )
        )
    return windows


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pid", type=int, default=None, help="Chrome browser process PID")
    parser.add_argument("--title", default="RB-WEBRTC-POC", help="window title substring fallback")
    parser.add_argument("--min-width", type=int, default=600)
    parser.add_argument("--min-height", type=int, default=400)
    parser.add_argument("--json", action="store_true", help="print all candidates as JSON")
    parser.add_argument("--wait-seconds", type=float, default=20.0)
    args = parser.parse_args()

    import time

    deadline = time.monotonic() + args.wait_seconds
    candidates: list[WindowInfo] = []
    while time.monotonic() < deadline:
        all_candidates: list[WindowInfo] = []
        if args.pid:
            ids = search_windows("--pid", str(args.pid))
            all_candidates.extend(collect(ids, "pid", args.pid))
        if not all_candidates:
            ids = search_windows("--name", args.title)
            all_candidates.extend(collect(ids, "title", args.pid))
        if not all_candidates:
            ids = search_windows("--class", "google-chrome")
            all_candidates.extend(collect(ids, "class", args.pid))
        if args.pid:
            # Prefer windows owned by the Chrome process; tolerate cases where
            # _NET_WM_PID is unset by falling back to title/class candidates.
            owned = [w for w in all_candidates if w.pid == args.pid]
            if owned:
                all_candidates = owned
        sized = [
            w
            for w in all_candidates
            if w.width >= args.min_width and w.height >= args.min_height
        ]
        candidates = sized or all_candidates
        if candidates:
            break
        time.sleep(0.25)

    if not candidates:
        print("no visible Chrome window found", file=sys.stderr)
        return 1

    candidates.sort(key=lambda w: (w.width * w.height, w.xid), reverse=True)
    if args.json:
        print(json.dumps([asdict(w) for w in candidates], indent=2))
    else:
        print(candidates[0].xid)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
