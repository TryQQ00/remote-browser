"""Build a 1:1 readability comparison strip from the tuning canvas PNGs.

The tuning runs saved the decoded remote canvas (the delivered JPEG frame after
`drawImage`) at its native 1440x804 resolution. This script crops two small-text
regions from the static-page snapshot of each variant and stacks them with
labels, so the JPEG quality tradeoff can be judged visually without scaling.

It also reports PSNR against the high-quality (JPEG 84) static snapshot as a
rough fidelity number for the same deterministic page.

Run with the bundled Python + Pillow:
    python make-readability.py
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
SHOTS = HERE / "screenshots"

# (label shown on the strip, screenshot prefix)
VARIANTS = [
    ("low q45/160", "tuning-low-075"),
    ("q52/70", "tuning-q52-70-075"),
    ("q60/55", "tuning-q60-55-075"),
    ("balanced q68/70", "tuning-balanced-075"),
    ("q68/50", "tuning-q68-50-075"),
    ("high q84/40", "tuning-high-075"),
]

# 1:1 crops (left, top, right, bottom) of small body/bullet text on the static page.
CROPS = [
    ("session text", (34, 98, 476, 250)),
    ("input path text", (970, 98, 1412, 250)),
]

LABEL_W = 130
PAD = 8
ROW_H = CROPS[0][1][3] - CROPS[0][1][1]


def psnr(a: Image.Image, b: Image.Image) -> float | None:
    x = np.asarray(a.convert("RGB"), dtype=np.float64)
    y = np.asarray(b.convert("RGB"), dtype=np.float64)
    if x.shape != y.shape:
        return None
    mse = float(np.mean((x - y) ** 2))
    if mse == 0:
        return float("inf")
    return round(10 * math.log10((255.0**2) / mse), 2)


def load_font(size: int):
    for name in ("segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def main() -> None:
    panel_w = sum(c[1][2] - c[1][0] for c in CROPS) + PAD * (len(CROPS) + 1)
    height = PAD + len(VARIANTS) * (ROW_H + PAD)
    canvas = Image.new("RGB", (LABEL_W + panel_w, height), (10, 15, 28))
    draw = ImageDraw.Draw(canvas)
    font = load_font(13)
    small = load_font(10)

    metrics: dict[str, dict[str, float | None]] = {}
    reference = Image.open(SHOTS / "tuning-high-075-static.png").convert("RGB")
    ref_anim = Image.open(SHOTS / "tuning-high-075-animated.png").convert("RGB")

    for row, (label, prefix) in enumerate(VARIANTS):
        y = PAD + row * (ROW_H + PAD)
        static_path = SHOTS / f"{prefix}-static.png"
        animated_path = SHOTS / f"{prefix}-animated.png"
        img = Image.open(static_path).convert("RGB")
        img_anim = Image.open(animated_path).convert("RGB") if animated_path.exists() else None
        metrics[label] = {
            "staticPsnrVsHigh": psnr(img, reference),
            "animatedPsnrVsHigh": psnr(img_anim, ref_anim) if img_anim else None,
            "staticFileBytes": static_path.stat().st_size,
            "animatedFileBytes": animated_path.stat().st_size if animated_path.exists() else None,
        }
        draw.text((10, y + 4), label, fill=(226, 232, 240), font=font)
        draw.text((10, y + 22), f"PNG {static_path.stat().st_size // 1024} KiB", fill=(148, 163, 184), font=small)
        ps = metrics[label]["staticPsnrVsHigh"]
        draw.text((10, y + 38), f"PSNR {ps} dB", fill=(148, 163, 184), font=small)

        x = LABEL_W
        for _, box in CROPS:
            crop = img.crop(box)
            canvas.paste(crop, (x + PAD, y))
            draw.rectangle(
                (x + PAD, y, x + PAD + crop.width - 1, y + crop.height - 1),
                outline=(51, 65, 85),
            )
            x += crop.width + PAD

    out = HERE / "readability-comparison.png"
    canvas.save(out, optimize=True)
    (HERE / "readability-metrics.json").write_text(
        json.dumps({"crops": CROPS, "variants": metrics}, indent=2) + "\n", encoding="utf-8"
    )
    print(f"wrote {out} ({out.stat().st_size // 1024} KiB)")
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
