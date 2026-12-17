"""Production-grade transparent RGBA cutout prep for Google Flow Nano Banana images.

Upgrades over v1:
- Robust JSON/step-output extraction (handles multiple/nested blocks).
- Perceptual CIE Lab corner/white adaptive flood-fill OR OpenCV GrabCut foreground isolation
  (handles off-white/beige cards, solid colored backdrops, and soft paper shadows).
- Anti-aliased soft edge feathering + fringe color decontamination (eliminates harsh binary jaggies).
- Tight transparent margin auto-crop (--trim, default ON) so downstream 3D/compositor pipelines preserve full
  subject resolution and exact bounding-box aspect ratio / base foot width.
- True Euclidean circular white paper border (cv2.distanceTransform DIST_L2) instead of square MaxFilter.
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import pathlib
import re
from typing import Any

import cv2
import numpy as np
from PIL import Image


def _extract_last_b64_payload(raw_text: str) -> dict[str, Any]:
    """Find the last valid JSON payload containing 'b64' inside spilled step output or raw JSON."""
    text = raw_text.strip()
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict) and "b64" in obj:
                return obj
        except json.JSONDecodeError:
            pass

    decoder = json.JSONDecoder()
    candidates: list[dict[str, Any]] = []
    # Prefer fenced json blocks first
    for m in re.finditer(r"```(?:json)?\s*(\{)", raw_text, re.IGNORECASE):
        try:
            obj, _ = decoder.raw_decode(raw_text, m.start(1))
            if isinstance(obj, dict) and "b64" in obj:
                candidates.append(obj)
        except json.JSONDecodeError:
            continue
    if candidates:
        return candidates[-1]

    # Fallback: scan for any {"ok": ... "b64": ...}
    for m in re.finditer(r'\{\s*"(?:ok|b64|mime|size)"', raw_text):
        try:
            obj, _ = decoder.raw_decode(raw_text, m.start())
            if isinstance(obj, dict) and "b64" in obj:
                candidates.append(obj)
        except json.JSONDecodeError:
            continue
    if candidates:
        return candidates[-1]
    raise ValueError("No valid JSON payload with 'b64' found in input text")


def decode_image_source(
    step_output: pathlib.Path | None,
    json_path: pathlib.Path | None,
    image_path: pathlib.Path | None,
) -> Image.Image:
    if image_path is not None:
        return Image.open(image_path).convert("RGBA")

    target = step_output or json_path
    if target is None:
        raise ValueError("Provide one of --image, --json-file, or --from-step-output")

    raw_text = target.read_text(encoding="utf-8", errors="replace")
    payload = _extract_last_b64_payload(raw_text)
    if payload.get("ok") is False or "b64" not in payload:
        raise ValueError(f"Invalid Flow image payload in {target}")
    b64 = payload["b64"]
    if "," in b64[:80] and b64.startswith("data:"):
        b64 = b64.split(",", 1)[1]
    return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGBA")


def _sample_border_color_rgb(rgb: np.ndarray) -> np.ndarray:
    """Compute robust median RGB of the 4 image corners (12x12 patches)."""
    h, w, _ = rgb.shape
    p = max(4, min(16, h // 40, w // 40))
    patches = [
        rgb[0:p, 0:p].reshape(-1, 3),
        rgb[0:p, w - p : w].reshape(-1, 3),
        rgb[h - p : h, 0:p].reshape(-1, 3),
        rgb[h - p : h, w - p : w].reshape(-1, 3),
    ]
    all_px = np.concatenate(patches, axis=0)
    return np.median(all_px, axis=0).astype(np.uint8)


def _compute_bg_mask_flood(
    rgb: np.ndarray,
    mode: str,
    threshold: int,
    tolerance: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Return (bg_bool_mask, bg_rgb_ref) via border-connected flood fill."""
    h, w, _ = rgb.shape
    corner_rgb = _sample_border_color_rgb(rgb)

    if mode == "white":
        bg_ref = np.array([255, 255, 255], dtype=np.uint8)
        candidate = (
            (rgb[:, :, 0] >= threshold)
            & (rgb[:, :, 1] >= threshold)
            & (rgb[:, :, 2] >= threshold)
        )
    else:
        if mode == "auto" and np.all(corner_rgb >= 242):
            bg_ref = np.array([255, 255, 255], dtype=np.uint8)
        else:
            bg_ref = corner_rgb
        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        ref_lab = cv2.cvtColor(bg_ref.reshape(1, 1, 3), cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
        dist = np.linalg.norm(lab - ref_lab, axis=2)
        candidate = dist <= float(tolerance)

    # Connected components on candidate background mask; keep only components touching image border
    num_labels, labels = cv2.connectedComponents(candidate.astype(np.uint8), connectivity=4)
    border_labels = set(np.unique(labels[0, :]).tolist())
    border_labels.update(np.unique(labels[h - 1, :]).tolist())
    border_labels.update(np.unique(labels[:, 0]).tolist())
    border_labels.update(np.unique(labels[:, w - 1]).tolist())
    border_labels.discard(0)

    if not border_labels:
        return np.zeros((h, w), dtype=bool), bg_ref

    bg_mask = np.isin(labels, list(border_labels))
    return bg_mask, bg_ref


def _compute_bg_mask_grabcut(rgb: np.ndarray, initial_bg: np.ndarray, iters: int = 5) -> np.ndarray:
    """Use OpenCV GrabCut to isolate the primary hero object even when sitting on a textured card."""
    h, w, _ = rgb.shape
    scale = min(1.0, 960.0 / max(h, w))
    if scale < 1.0:
        sw, sh = max(32, int(w * scale)), max(32, int(h * scale))
        small = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)
        init_bg_s = cv2.resize(initial_bg.astype(np.uint8), (sw, sh), interpolation=cv2.INTER_NEAREST) > 0
    else:
        sw, sh = w, h
        small = rgb
        init_bg_s = initial_bg

    # Seed definite background from border + initial flood; probable foreground inside
    gc_mask = np.full((sh, sw), cv2.GC_PR_FGD, dtype=np.uint8)
    margin_y = max(4, sh // 25)
    margin_x = max(4, sw // 25)
    gc_mask[:margin_y, :] = cv2.GC_BGD
    gc_mask[-margin_y:, :] = cv2.GC_BGD
    gc_mask[:, :margin_x] = cv2.GC_BGD
    gc_mask[:, -margin_x:] = cv2.GC_BGD
    gc_mask[init_bg_s] = cv2.GC_BGD

    # Also mark strong corner-color-like flat paper border pixels inside the frame as probable bg
    fg_ys, fg_xs = np.where(~init_bg_s)
    if len(fg_ys) > 100:
        y0, y1 = int(fg_ys.min()), int(fg_ys.max())
        x0, x1 = int(fg_xs.min()), int(fg_xs.max())
        inset_y = max(2, (y1 - y0) // 12)
        inset_x = max(2, (x1 - x0) // 12)
        # Sample rim of the inner card (e.g. beige paper margin around the stamp)
        rim = np.zeros((sh, sw), dtype=bool)
        rim[y0 : min(sh, y0 + inset_y), x0:x1] = True
        rim[max(0, y1 - inset_y) : y1 + 1, x0:x1] = True
        rim[y0:y1, x0 : min(sw, x0 + inset_x)] = True
        rim[y0:y1, max(0, x1 - inset_x) : x1 + 1] = True
        rim &= ~init_bg_s
        if rim.sum() > 50:
            gc_mask[rim] = cv2.GC_PR_BGD

    bgd_model = np.zeros((1, 65), np.float64)
    fgd_model = np.zeros((1, 65), np.float64)
    bgr = cv2.cvtColor(small, cv2.COLOR_RGB2BGR)
    cv2.grabCut(bgr, gc_mask, None, bgd_model, fgd_model, iters, cv2.GC_INIT_WITH_MASK)
    fg_small = ((gc_mask == cv2.GC_FGD) | (gc_mask == cv2.GC_PR_FGD)).astype(np.uint8)

    # Keep largest foreground component + remove tiny specks
    num, lbl, stats, _ = cv2.connectedComponentsWithStats(fg_small, connectivity=8)
    if num > 1:
        areas = stats[1:, cv2.CC_STAT_AREA]
        max_area = areas.max()
        keep = [i + 1 for i, a in enumerate(areas) if a >= max_area * 0.04]
        fg_small = np.isin(lbl, keep).astype(np.uint8)

    if scale < 1.0:
        fg_full = cv2.resize(fg_small * 255, (w, h), interpolation=cv2.INTER_LINEAR) > 127
    else:
        fg_full = fg_small > 0
    return ~fg_full


def _parse_hex_color(hex_str: str) -> tuple[int, int, int]:
    s = hex_str.strip().lstrip("#")
    if len(s) != 6:
        raise ValueError(f"Expected 6-digit hex color, got: {hex_str}")
    return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)


def cutout_rgba(
    im: Image.Image,
    bg_mode: str = "auto",
    threshold: int = 240,
    tolerance: float = 16.0,
    feather: float = 1.25,
    trim: bool = True,
    pad: int = 8,
    white_border: int = 0,
    border_color: str = "#FBF8F1",
) -> tuple[Image.Image, dict[str, Any]]:
    rgba = np.array(im.convert("RGBA"))
    orig_h, orig_w, _ = rgba.shape
    rgb = rgba[:, :, :3]
    orig_alpha = rgba[:, :, 3]

    # If the source image already has meaningful transparency, preserve it
    already_transparent = float((orig_alpha < 10).mean()) > 0.05
    if already_transparent and bg_mode == "auto":
        alpha_f = orig_alpha.astype(np.float32) / 255.0
        bg_ref = np.array([255, 255, 255], dtype=np.uint8)
        used_mode = "preserve-alpha"
    else:
        bg_mask, bg_ref = _compute_bg_mask_flood(rgb, bg_mode if bg_mode != "grabcut" else "auto", threshold, tolerance)
        used_mode = bg_mode
        if bg_mode == "grabcut":
            bg_mask = _compute_bg_mask_grabcut(rgb, bg_mask)

        fg_mask = (~bg_mask).astype(np.uint8)
        if feather > 0:
            # Soft anti-aliased edge ramp using Euclidean distance transform inside foreground
            dist_in = cv2.distanceTransform(fg_mask, cv2.DIST_L2, 5)
            alpha_f = np.clip(dist_in / float(feather), 0.0, 1.0)
            # Gentle morphological de-halo on semi-transparent boundary pixels
            semi = (alpha_f > 0.02) & (alpha_f < 0.98)
            if np.any(semi):
                rgb_f = rgb.astype(np.float32)
                bg_f = bg_ref.astype(np.float32)
                a = alpha_f[semi, None]
                dehalo = np.clip((rgb_f[semi] - (1.0 - a) * bg_f) / np.maximum(a, 0.25), 0.0, 255.0)
                rgb = rgb.copy()
                rgb[semi] = dehalo.astype(np.uint8)
        else:
            alpha_f = fg_mask.astype(np.float32)

    alpha_u8 = np.clip(np.round(alpha_f * 255.0), 0, 255).astype(np.uint8)
    out = np.dstack([rgb, alpha_u8])
    cut = Image.fromarray(out, mode="RGBA")

    # Tight auto-crop BEFORE applying white border so border & padding are clean and minimal
    trimmed = False
    if trim:
        alpha_bin = (alpha_u8 > 12).astype(np.uint8)
        ys, xs = np.where(alpha_bin > 0)
        if len(ys) > 0:
            extra_pad = pad + (white_border if white_border > 0 else 0)
            y0, y1 = int(ys.min()), int(ys.max()) + 1
            x0, x1 = int(xs.min()), int(xs.max()) + 1
            crop = cut.crop((x0, y0, x1, y1))
            canvas = Image.new("RGBA", (crop.width + extra_pad * 2, crop.height + extra_pad * 2), (0, 0, 0, 0))
            canvas.paste(crop, (extra_pad, extra_pad))
            cut = canvas
            trimmed = True

    # True circular Euclidean white paper border using cv2.distanceTransform
    if white_border > 0:
        cur = np.array(cut)
        fg_bin = (cur[:, :, 3] > 64).astype(np.uint8)
        # Distance outside foreground
        dist_out = cv2.distanceTransform(1 - fg_bin, cv2.DIST_L2, 5)
        # Smooth 1.25px anti-aliased outer edge of the circular paper border
        border_alpha = np.clip((float(white_border) + 0.75 - dist_out) / 1.5, 0.0, 1.0)
        br, bg_c, bb = _parse_hex_color(border_color)
        border_arr = np.zeros_like(cur)
        border_arr[:, :, 0] = br
        border_arr[:, :, 1] = bg_c
        border_arr[:, :, 2] = bb
        border_arr[:, :, 3] = np.clip(np.round(border_alpha * 255.0), 0, 255).astype(np.uint8)
        cut = Image.alpha_composite(Image.fromarray(border_arr, mode="RGBA"), cut)

    final_arr = np.array(cut)
    final_a = final_arr[:, :, 3]
    stats = {
        "mode": used_mode,
        "orig_width": orig_w,
        "orig_height": orig_h,
        "width": cut.width,
        "height": cut.height,
        "trimmed": trimmed,
        "white_border_px": white_border,
        "bg_transparent_pct": round(float((final_a == 0).mean() * 100.0), 2),
        "alpha_partial_pct": round(float(((final_a > 0) & (final_a < 255)).mean() * 100.0), 2),
        "fg_opaque_pct": round(float((final_a == 255).mean() * 100.0), 2),
    }
    return cut, stats


def main() -> None:
    import sys
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", type=pathlib.Path, help="Existing image file to cut out")
    parser.add_argument("--json-file", type=pathlib.Path, help="JSON file with {ok, b64}")
    parser.add_argument("--from-step-output", type=pathlib.Path, help="Spilled tool output text file containing {ok, b64}")
    parser.add_argument("--out-raw", type=pathlib.Path, help="Optional output path for raw RGBA PNG")
    parser.add_argument("--out-cutout", type=pathlib.Path, required=True, help="Output path for transparent cutout PNG")
    parser.add_argument(
        "--bg-mode",
        choices=["auto", "white", "corner", "grabcut"],
        default="auto",
        help="Background isolation strategy (default: auto)",
    )
    parser.add_argument("--threshold", type=int, default=240, help="Near-white RGB threshold for --bg-mode white")
    parser.add_argument("--tolerance", type=float, default=16.0, help="CIE Lab Delta-E tolerance for auto/corner flood")
    parser.add_argument("--feather", type=float, default=1.25, help="Anti-aliased edge feather width in px (0=hard)")
    parser.add_argument("--trim", dest="trim", action="store_true", default=True, help="Auto-crop empty transparent margins (default ON)")
    parser.add_argument("--no-trim", dest="trim", action="store_false", help="Keep original full canvas dimensions")
    parser.add_argument("--pad", type=int, default=8, help="Transparent margin padding around trimmed subject (px)")
    parser.add_argument("--white-border", type=int, default=0, help="Circular Euclidean matte paper border px (0=none)")
    parser.add_argument("--border-color", default="#FBF8F1", help="Hex border color (default #FBF8F1 warm archival paper)")
    parser.add_argument(
        "--tight-preset",
        "--for-standee-factory",
        dest="tight_preset",
        action="store_true",
        help="Tight-crop preset for downstream cutout/card pipelines: tight trim + 8px pad + 0 white-border",
    )
    args = parser.parse_args()

    if args.tight_preset:
        args.trim = True
        args.pad = 8
        args.white_border = 0

    im = decode_image_source(args.from_step_output, args.json_file, args.image)
    if args.out_raw is not None:
        args.out_raw.parent.mkdir(parents=True, exist_ok=True)
        im.save(args.out_raw)

    cut, stats = cutout_rgba(
        im,
        bg_mode=args.bg_mode,
        threshold=args.threshold,
        tolerance=args.tolerance,
        feather=args.feather,
        trim=args.trim,
        pad=args.pad,
        white_border=args.white_border,
        border_color=args.border_color,
    )
    args.out_cutout.parent.mkdir(parents=True, exist_ok=True)
    cut.save(args.out_cutout)
    stats["out_cutout"] = str(args.out_cutout)
    print(json.dumps(stats, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
