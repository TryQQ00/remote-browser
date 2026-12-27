#!/usr/bin/env python3
"""Small CDP driver for the viewport-alignment and crop experiments.

Runs inside the sender container (Python 3 + aiohttp are installed there) and
talks to the headed Chrome's DevTools endpoint:

  * apply the same viewport emulation the production agent uses
    (Emulation.setDeviceMetricsOverride(1280x800, deviceScaleFactor=1,
    mobile=false)) to the 1600x1000 window;
  * click at known page coordinates through Input.dispatchMouseEvent, which
    is how the production agent delivers mouse/touch input;
  * take a page screenshot via Page.captureScreenshot (page-only, 1280x800)
    for comparison with the X11 window capture / crop;
  * read back window.innerWidth/Height, layout metrics and the sender page's
    click log.

It is a test helper only; production signalling/agent code is untouched.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path
from typing import Any

import aiohttp


class CDP:
    def __init__(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        self.ws = ws
        self.next_id = 0

    async def send(self, method: str, params: dict[str, Any] | None = None, timeout: float = 20.0) -> dict[str, Any]:
        self.next_id += 1
        request_id = self.next_id
        await self.ws.send_json({"id": request_id, "method": method, "params": params or {}})
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"CDP timeout waiting for {method}")
            message = await asyncio.wait_for(self.ws.receive_json(), timeout=remaining)
            if message.get("id") == request_id:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result", {})
            # Ignore events / replies to other commands (there are none on this
            # connection, but events are frequent once emulation starts).


async def evaluate(cdp: CDP, expression: str, await_promise: bool = False) -> Any:
    result = await cdp.send(
        "Runtime.evaluate",
        {
            "expression": expression,
            "returnByValue": True,
            "awaitPromise": await_promise,
        },
    )
    if "exceptionDetails" in result:
        raise RuntimeError(f"evaluate failed: {result['exceptionDetails']}")
    return result.get("result", {}).get("value")


async def pick_target(host: str, port: int, url_contains: str) -> dict[str, Any]:
    async with aiohttp.ClientSession() as session:
        async with session.get(f"http://{host}:{port}/json/list", timeout=10) as response:
            response.raise_for_status()
            targets = await response.json()
    pages = [t for t in targets if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
    if not pages:
        raise RuntimeError("no page target with a webSocketDebuggerUrl")
    preferred = [t for t in pages if url_contains and url_contains in (t.get("url") or "")]
    return (preferred or pages)[0]


async def run(args: argparse.Namespace) -> dict[str, Any]:
    target = await pick_target(args.host, args.port, args.url_contains)
    summary: dict[str, Any] = {
        "timestamp": int(time.time() * 1000),
        "target": {
            "id": target.get("id"),
            "url": target.get("url"),
            "title": target.get("title"),
        },
    }
    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0, heartbeat=30.0) as ws:
            cdp = CDP(ws)
            await cdp.send("Page.enable")
            await cdp.send("Runtime.enable")

            if args.emulate:
                width_text, _, height_text = args.emulate.lower().partition("x")
                width, height = int(width_text), int(height_text)
                await cdp.send(
                    "Emulation.setDeviceMetricsOverride",
                    {
                        "width": width,
                        "height": height,
                        "deviceScaleFactor": 1,
                        "mobile": False,
                    },
                )
                summary["emulated"] = {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": False}
                await asyncio.sleep(args.wait_ms / 1000.0)

            if args.reload:
                # Emulation is scoped to this CDP session; reload after applying
                # it so the evidence starts from a clean page (no leftover dots)
                # laid out under the emulated viewport.
                await cdp.send("Page.reload", {"ignoreCache": True})
                await asyncio.sleep(0.4)

            if args.wait_ready_ms > 0:
                deadline = time.monotonic() + args.wait_ready_ms / 1000.0
                ready = False
                while time.monotonic() < deadline:
                    ready = bool(
                        await evaluate(
                            cdp,
                            "!!(window.__pocSender && document.readyState === 'complete')",
                        )
                    )
                    if ready:
                        break
                    await asyncio.sleep(0.1)
                summary["ready"] = ready

            summary["page"] = await evaluate(
                cdp,
                "({inner: [window.innerWidth, window.innerHeight], "
                "outer: [window.outerWidth, window.outerHeight], "
                "dpr: window.devicePixelRatio, url: location.href, title: document.title, "
                "screen: [screen.width, screen.height], "
                "senderState: (window.__pocSender ? window.__pocSender.state : null)})",
            )
            if args.metrics:
                metrics = await cdp.send("Page.getLayoutMetrics")
                summary["layoutMetrics"] = {
                    "cssLayoutViewport": metrics.get("cssLayoutViewport"),
                    "cssVisualViewport": metrics.get("cssVisualViewport"),
                    "cssContentSize": metrics.get("cssContentSize"),
                }
                try:
                    window = await cdp.send(
                        "Browser.getWindowForTarget",
                        {"targetId": target.get("id")},
                    )
                    summary["browserWindow"] = window
                except (RuntimeError, TimeoutError) as error:
                    summary["browserWindow"] = {"error": str(error)}

            click_results: list[dict[str, Any]] = []
            for spec in args.click or []:
                x_text, _, y_text = spec.partition(",")
                x, y = float(x_text), float(y_text)
                await cdp.send(
                    "Input.dispatchMouseEvent",
                    {"type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0},
                )
                await cdp.send(
                    "Input.dispatchMouseEvent",
                    {
                        "type": "mousePressed",
                        "x": x,
                        "y": y,
                        "button": "left",
                        "buttons": 1,
                        "clickCount": 1,
                    },
                )
                await cdp.send(
                    "Input.dispatchMouseEvent",
                    {
                        "type": "mouseReleased",
                        "x": x,
                        "y": y,
                        "button": "left",
                        "buttons": 0,
                        "clickCount": 1,
                    },
                )
                await asyncio.sleep(0.12)
                click_results.append({"x": x, "y": y})
            summary["clicksDispatched"] = click_results
            if args.click:
                await asyncio.sleep(args.settle_ms / 1000.0)
                summary["senderState"] = await evaluate(
                    cdp,
                    "window.__pocSender ? window.__pocSender.state : null",
                )

            for expression in args.eval or []:
                summary.setdefault("eval", []).append(
                    {"expression": expression, "value": await evaluate(cdp, expression)}
                )

            if args.screenshot:
                await asyncio.sleep(args.settle_ms / 1000.0)
                result = await cdp.send(
                    "Page.captureScreenshot",
                    {"format": "png", "fromSurface": True, "captureBeyondViewport": False},
                )
                import base64

                raw = base64.b64decode(result["data"])
                path = Path(args.screenshot)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(raw)
                summary["screenshot"] = {"path": str(path), "bytes": len(raw)}

            if args.hold_seconds != 0:
                # Emulation is scoped to the CDP session. The production agent
                # keeps a Playwright CDPSession open per tab; for the PoC a
                # long-lived helper holds this session open so Emulation stays
                # active while the sidecar/capture runs. Write the evidence
                # before holding. Negative values hold until terminated.
                summary["holding"] = True
                if args.json_out:
                    path = Path(args.json_out)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
                if args.hold_seconds < 0:
                    while True:
                        await asyncio.sleep(3600)
                await asyncio.sleep(args.hold_seconds)

    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9222)
    parser.add_argument("--emulate", default="", help="apply Emulation.setDeviceMetricsOverride, e.g. 1280x800")
    parser.add_argument("--click", action="append", default=[], help="page coordinate x,y (repeatable)")
    parser.add_argument("--screenshot", default="", help="write Page.captureScreenshot PNG here")
    parser.add_argument("--eval", action="append", default=[], help="Runtime.evaluate expression (repeatable)")
    parser.add_argument("--metrics", action="store_true", help="include layout/browser window metrics")
    parser.add_argument("--json-out", default="", help="also write the summary JSON here")
    parser.add_argument("--url-contains", default="sender.html")
    parser.add_argument("--reload", action="store_true", help="reload the page after applying emulation")
    parser.add_argument("--wait-ms", type=int, default=300, help="wait after applying emulation")
    parser.add_argument("--wait-ready-ms", type=int, default=0, help="wait for window.__pocSender/readyState")
    parser.add_argument("--settle-ms", type=int, default=400, help="wait before screenshot / after clicks")
    parser.add_argument(
        "--hold-seconds",
        type=float,
        default=0.0,
        help="keep the CDP session open after the commands (negative = until terminated); "
        "needed for Emulation overrides, which are scoped to the session",
    )
    args = parser.parse_args()

    try:
        summary = asyncio.run(run(args))
    except Exception as error:  # noqa: BLE001
        print(f"cdp_control failed: {error}", file=sys.stderr)
        return 1

    text = json.dumps(summary, indent=2, ensure_ascii=False)
    if args.json_out:
        path = Path(args.json_out)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
