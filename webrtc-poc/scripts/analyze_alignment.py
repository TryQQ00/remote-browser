#!/usr/bin/env python3
"""Host-side analysis of the viewport-alignment probe evidence.

Inputs (from webrtc-poc/results/):
  win-<label>-before.png / win-<label>-after.png  X11 window capture
  cdp-page-<label>.png                            Page.captureScreenshot (page only)
  align-cdp-<label>.json                          cdp_control.py summary (clicks, viewport, layout)

Outputs (stdout + JSON):
  * page rectangle inside the X11 window, derived from the fiducial strips;
  * click-dot centroids vs. the CDP click coordinates (coordinate alignment);
  * pixel diff between the cropped window and the CDP page screenshot;
  * window size, viewport size and crop parameters needed to cover only the page.

Run with any Python that has Pillow + numpy, e.g. the bundled DSH Python.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as image:
        return np.asarray(image.convert("RGB"), dtype=np.int16)


def fiducial_masks(pixels: np.ndarray) -> dict[str, np.ndarray]:
    r, g, b = pixels[:, :, 0], pixels[:, :, 1], pixels[:, :, 2]
    return {
        "top_cyan": (r < 110) & (g > 170) & (b > 170),
        "left_yellow": (r > 170) & (g > 170) & (b < 110),
        "right_lime": (r < 110) & (g > 170) & (b < 110),
        "bottom_orange": (r > 190) & (g > 90) & (g < 190) & (b < 100),
    }


def mask_bbox(mask: np.ndarray) -> dict[str, int] | None:
    ys, xs = np.nonzero(mask)
    if xs.size == 0:
        return None
    return {
        "x0": int(xs.min()),
        "x1": int(xs.max()),
        "y0": int(ys.min()),
        "y1": int(ys.max()),
        "count": int(xs.size),
    }


def find_page_rect(pixels: np.ndarray) -> dict[str, object]:
    masks = fiducial_masks(pixels)
    boxes = {name: mask_bbox(mask) for name, mask in masks.items()}
    missing = [name for name, box in boxes.items() if box is None]
    if missing:
        raise RuntimeError(f"fiducial strips not found in window capture: {missing}; boxes={boxes}")
    left = min(boxes["top_cyan"]["x0"], boxes["left_yellow"]["x0"], boxes["bottom_orange"]["x0"])
    right = max(boxes["top_cyan"]["x1"], boxes["right_lime"]["x1"], boxes["bottom_orange"]["x1"])
    top = min(boxes["top_cyan"]["y0"], boxes["left_yellow"]["y0"], boxes["right_lime"]["y0"])
    bottom = max(boxes["bottom_orange"]["y1"], boxes["left_yellow"]["y1"], boxes["right_lime"]["y1"])
    return {
        "rect": {"left": left, "top": top, "right": right, "bottom": bottom},
        "width": right - left + 1,
        "height": bottom - top + 1,
        "stripBoxes": boxes,
    }


def find_magenta_dots(pixels: np.ndarray, min_area: int = 40) -> list[dict[str, float]]:
    r, g, b = pixels[:, :, 0], pixels[:, :, 1], pixels[:, :, 2]
    mask = (r > 160) & (b > 160) & (g < 120)
    ys, xs = np.nonzero(mask)
    points = set(zip(xs.tolist(), ys.tolist()))
    components: list[list[tuple[int, int]]] = []
    while points:
        seed = points.pop()
        stack = [seed]
        component = [seed]
        while stack:
            cx, cy = stack.pop()
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    neighbour = (cx + dx, cy + dy)
                    if neighbour in points:
                        points.remove(neighbour)
                        stack.append(neighbour)
                        component.append(neighbour)
        components.append(component)
    dots: list[dict[str, float]] = []
    for component in components:
        if len(component) < min_area:
            continue
        xs_c = [p[0] for p in component]
        ys_c = [p[1] for p in component]
        dots.append(
            {
                "x": sum(xs_c) / len(xs_c),
                "y": sum(ys_c) / len(ys_c),
                "area": len(component),
                "bbox": [min(xs_c), min(ys_c), max(xs_c), max(ys_c)],
            }
        )
    dots.sort(key=lambda dot: (dot["y"], dot["x"]))
    return dots


def match_dots(dots: list[dict[str, float]], expected: list[tuple[float, float]]) -> dict[str, object]:
    """Greedily match expected page coordinates (already mapped to window px) to dots."""
    remaining = list(range(len(dots)))
    matches = []
    for index, (ex, ey) in enumerate(expected):
        if not remaining:
            matches.append({"click": [ex, ey], "dot": None})
            continue
        best = min(remaining, key=lambda i: (dots[i]["x"] - ex) ** 2 + (dots[i]["y"] - ey) ** 2)
        remaining.remove(best)
        dot = dots[best]
        matches.append(
            {
                "click": [ex, ey],
                "dot": {"x": round(dot["x"], 2), "y": round(dot["y"], 2), "area": dot["area"]},
                "errorPx": {"x": round(dot["x"] - ex, 2), "y": round(dot["y"] - ey, 2)},
            }
        )
    return {
        "matches": matches,
        "unmatchedDots": [{"x": round(dots[i]["x"], 2), "y": round(dots[i]["y"], 2)} for i in remaining],
        "maxAbsErrorPx": max(
            (
                max(abs(item["errorPx"]["x"]), abs(item["errorPx"]["y"]))
                for item in matches
                if item.get("errorPx")
            ),
            default=None,
        ),
    }


def image_diff(a: np.ndarray, b: np.ndarray, pixel_threshold: int = 30) -> dict[str, object]:
    if a.shape != b.shape:
        return {"comparable": False, "shapeA": list(a.shape), "shapeB": list(b.shape)}
    diff = np.abs(a - b)
    max_channel = diff.max(axis=2)
    return {
        "comparable": True,
        "meanAbsDiff": round(float(diff.mean()), 3),
        "maxAbsDiff": int(diff.max()),
        "pixelsOverThreshold": int((max_channel > pixel_threshold).sum()),
        "pixelsOverThresholdPct": round(float((max_channel > pixel_threshold).mean() * 100), 3),
        "threshold": pixel_threshold,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--label", required=True)
    parser.add_argument("--results", default=str(Path(__file__).resolve().parent.parent / "results"))
    parser.add_argument("--json-out", default="")
    args = parser.parse_args()

    results = Path(args.results)
    label = args.label
    out: dict[str, object] = {"label": label}
    cdp = json.loads((results / f"align-cdp-{label}.json").read_text(encoding="utf-8"))
    out["cdp"] = {
        "emulated": cdp.get("emulated"),
        "page": cdp.get("page"),
        "layoutMetrics": cdp.get("layoutMetrics"),
        "browserWindow": cdp.get("browserWindow"),
        "clicksDispatched": cdp.get("clicksDispatched"),
        "senderClicks": (cdp.get("senderState") or {}).get("clicks"),
        "screenshot": cdp.get("screenshot"),
    }

    before = load_rgb(results / f"win-{label}-before.png")
    after = load_rgb(results / f"win-{label}-after.png")
    out["windowCapture"] = {"width": int(before.shape[1]), "height": int(before.shape[0])}

    page = find_page_rect(before)
    out["pageRect"] = page
    page_after = find_page_rect(after)
    out["pageRectAfterClicks"] = page_after
    out["pageRectStable"] = page_after["rect"] == page["rect"] and page_after["width"] == page["width"]
    rect = page["rect"]
    page_left, page_top = int(rect["left"]), int(rect["top"])
    window_height, window_width = before.shape[0], before.shape[1]
    out["cropParams"] = {
        "left": page_left,
        "top": page_top,
        "right": int(window_width - (int(rect["right"]) + 1)),
        "bottom": int(window_height - (int(rect["bottom"]) + 1)),
        "cropWidth": page["width"],
        "cropHeight": page["height"],
    }

    # Click dots: page coordinates in the CDP click list -> window coordinates.
    clicks = [c["x"] for c in cdp.get("clicksDispatched") or []]
    clicks_y = [c["y"] for c in cdp.get("clicksDispatched") or []]
    expected_window = [(page_left + x, page_top + y) for x, y in zip(clicks, clicks_y)]
    dots = find_magenta_dots(after)
    out["dots"] = dots
    out["clickAlignment"] = match_dots(dots, expected_window)
    # Same comparison in cropped-frame coordinates (what the viewer video sees).
    expected_cropped = list(zip(clicks, clicks_y))
    cropped_dots = [
        {"x": dot["x"] - page_left, "y": dot["y"] - page_top, "area": dot["area"]} for dot in dots
    ]
    out["croppedFrameDots"] = [
        {"x": round(dot["x"], 2), "y": round(dot["y"], 2), "area": dot["area"]} for dot in cropped_dots
    ]
    out["clickAlignmentInCroppedFrame"] = match_dots(cropped_dots, expected_cropped)

    # Diff the cropped window region against the page screenshot.
    cdp_page = load_rgb(results / f"cdp-page-{label}.png")
    out["cdpScreenshot"] = {"width": int(cdp_page.shape[1]), "height": int(cdp_page.shape[0])}
    cropped = after[page_top : page_top + page["height"], page_left : page_left + page["width"], :]
    out["cdpVsCroppedWindow"] = image_diff(cdp_page, cropped)

    text = json.dumps(out, indent=2, ensure_ascii=False)
    print(text)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
