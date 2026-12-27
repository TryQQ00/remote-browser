#!/usr/bin/env python3
"""Check a received <video> snapshot against the page/input coordinate system.

The receiver captures the decoded WebRTC frame (1280x800). With the cropped
capture and the alignment page (align=1), it must contain:
  * the four fiducial strips exactly at the frame edges (cyan top, yellow left,
    lime right, orange bottom) — i.e. page-only content, no Chrome tabs/address
    bar and no desktop;
  * magenta click dots at the page coordinates recorded by cdp_control.py;
  * the marker panel still covering the receiver's latency sample point
    (15%, 35%) so marker detection remains valid.

Compares the detected dot centroids with the CDP click coordinates and reports
pixel errors (encoding can blur edges by ~1 px).
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as image:
        return np.asarray(image.convert("RGB"), dtype=np.int16)


def mask_stats(mask: np.ndarray) -> dict[str, object]:
    return {
        "coverage": round(float(mask.mean()), 4),
        "pixels": int(mask.sum()),
    }


def find_magenta_dots(
    pixels: np.ndarray,
    min_area: int = 80,
    max_area: int = 500,
    max_dim: int = 28,
) -> list[dict[str, object]]:
    """Find the compact magenta click discs.

    The synthetic sender page animates coloured blocks (animation=1) and some
    HSL hues can also satisfy a loose magenta threshold. Click dots are compact
    ~16 px discs (magenta area ~195 px, bbox <= 22x22), so filter components by
    area and bounding-box size; the moving animation blocks are larger or
    elongated.
    """
    r, g, b = pixels[:, :, 0], pixels[:, :, 1], pixels[:, :, 2]
    mask = (r > 150) & (b > 150) & (g < 120)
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
    dots = []
    for component in components:
        if not (min_area <= len(component) <= max_area):
            continue
        xs_c = [p[0] for p in component]
        ys_c = [p[1] for p in component]
        box_w = max(xs_c) - min(xs_c) + 1
        box_h = max(ys_c) - min(ys_c) + 1
        if box_w > max_dim or box_h > max_dim:
            continue
        dots.append(
            {
                "x": round(sum(xs_c) / len(xs_c), 2),
                "y": round(sum(ys_c) / len(ys_c), 2),
                "area": len(component),
                "bbox": [min(xs_c), min(ys_c), max(xs_c), max(ys_c)],
            }
        )
    dots.sort(key=lambda dot: (dot["y"], dot["x"]))
    return dots


def match_dots(dots: list[dict[str, object]], expected: list[tuple[float, float]]) -> dict[str, object]:
    remaining = list(range(len(dots)))
    matches = []
    for ex, ey in expected:
        if not remaining:
            matches.append({"click": [ex, ey], "dot": None})
            continue
        best = min(remaining, key=lambda i: (dots[i]["x"] - ex) ** 2 + (dots[i]["y"] - ey) ** 2)
        remaining.remove(best)
        dot = dots[best]
        matches.append(
            {
                "click": [ex, ey],
                "dot": {"x": dot["x"], "y": dot["y"], "area": dot["area"]},
                "errorPx": {"x": round(dot["x"] - ex, 2), "y": round(dot["y"] - ey, 2)},
            }
        )
    return {
        "matches": matches,
        "unmatchedDots": [
            {"x": dots[i]["x"], "y": dots[i]["y"], "area": dots[i]["area"]} for i in remaining
        ],
        "maxAbsErrorPx": max(
            (
                max(abs(item["errorPx"]["x"]), abs(item["errorPx"]["y"]))
                for item in matches
                if item.get("errorPx")
            ),
            default=None,
        ),
        "meanAbsErrorPx": round(
            float(
                np.mean(
                    [
                        max(abs(item["errorPx"]["x"]), abs(item["errorPx"]["y"]))
                        for item in matches
                        if item.get("errorPx")
                    ]
                )
            ),
            2,
        )
        if any(item.get("errorPx") for item in matches)
        else None,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--label", required=True)
    parser.add_argument("--results", default=str(Path(__file__).resolve().parent.parent / "results"))
    parser.add_argument("--json-out", default="")
    args = parser.parse_args()

    results = Path(args.results)
    label = args.label
    snapshot_path = results / f"snapshot-{label}.png"
    clicks_path = results / f"clicks-{label}.json"
    out: dict[str, object] = {"label": label, "snapshot": snapshot_path.name}
    pixels = load_rgb(snapshot_path)
    height, width = pixels.shape[0], pixels.shape[1]
    out["size"] = {"width": int(width), "height": int(height)}
    out["sizeMatches1280x800"] = (width, height) == (1280, 800)

    # Fiducial strips just inside the frame edges. If Chrome's tabs/address bar
    # or the Xvfb desktop were captured, these strips would be shifted inwards
    # or absent (and the snapshot would not be page-only).
    bands = {
        "top_cyan": pixels[0:5, :, :],
        "left_yellow": pixels[:, 0:5, :],
        "right_lime": pixels[:, width - 5 : width, :],
        "bottom_orange": pixels[height - 5 : height, :, :],
    }
    masks = {}
    edge_report: dict[str, object] = {}
    for name, band in bands.items():
        r, g, b = band[:, :, 0], band[:, :, 1], band[:, :, 2]
        if name == "top_cyan":
            mask = (r < 120) & (g > 160) & (b > 160)
        elif name == "left_yellow":
            mask = (r > 160) & (g > 160) & (b < 120)
        elif name == "right_lime":
            mask = (r < 120) & (g > 160) & (b < 120)
        else:
            mask = (r > 180) & (g > 80) & (g < 190) & (b < 120)
        masks[name] = mask
        edge_report[name] = {
            "coverage": round(float(mask.mean()), 4),
            "meanRgb": [round(float(v), 1) for v in band.reshape(-1, 3).mean(axis=0)],
        }
    out["edgeStrips"] = edge_report
    out["pageOnlyCapture"] = all(float(edge_report[name]["coverage"]) > 0.7 for name in edge_report)

    # Click dots: expected page coordinates are the CDP clicks.
    clicks = json.loads(clicks_path.read_text(encoding="utf-8")) if clicks_path.exists() else {}
    expected = [(float(c["x"]), float(c["y"])) for c in clicks.get("clicksDispatched", [])]
    sender_clicks = (clicks.get("senderState") or {}).get("clicks") or []
    out["expectedClicks"] = [{"x": x, "y": y} for x, y in expected]
    out["senderRecordedClicks"] = sender_clicks
    out["senderClickCoordinatesMatch"] = [
        (c.get("x"), c.get("y")) for c in sender_clicks
    ] == [(int(x), int(y)) for x, y in expected]

    dots = find_magenta_dots(pixels)
    out["dots"] = dots
    out["clickAlignment"] = match_dots(dots, expected)

    # The receiver samples the marker panel at (15%, 35%) of the frame.
    sample_x, sample_y = int(width * 0.15), int(height * 0.35)
    r, g, b = (int(v) for v in pixels[sample_y, sample_x])
    out["markerSamplePoint"] = {
        "x": sample_x,
        "y": sample_y,
        "rgb": [r, g, b],
        "isRedOrBlueMarker": (r - b > 70) or (b - r > 70),
    }
    out["verdict"] = {
        "pageOnly": bool(out["pageOnlyCapture"] and out["sizeMatches1280x800"]),
        "clicksAligned": bool(
            len(expected) > 0
            and not out["clickAlignment"]["unmatchedDots"]
            and all(m.get("errorPx") is not None for m in out["clickAlignment"]["matches"])
            and (out["clickAlignment"]["maxAbsErrorPx"] or 0) <= 2.0
        ),
        "markerSampleValid": bool(out["markerSamplePoint"]["isRedOrBlueMarker"]),
    }

    text = json.dumps(out, indent=2, ensure_ascii=False)
    print(text)
    if args.json_out:
        Path(args.json_out).write_text(text + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
