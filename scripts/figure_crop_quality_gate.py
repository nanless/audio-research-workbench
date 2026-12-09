#!/usr/bin/env python3
"""Shared deterministic figure-crop edge-ink / sliver quality gate & bounded whitespace expansion.

Used both upstream (during PDF figure cropping in `conference_layout_extractor.py`)
and downstream (during blog figure review in `publish-to-blog.py`) so edge-clipping
thresholds and diagnostics stay 100% consistent without duplicated logic.
"""

from __future__ import annotations

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('figure_crop_quality_gate.py')
    raise SystemExit('此模块只供图片裁切与发布审查脚本导入。')

import io
import math
from typing import Any
from urllib.parse import unquote, urlparse

EDGE_GATE_CONTRACT = "publication-figure-edge-crop-v1"

EDGE_THRESHOLDS: dict[str, float] = {
    "topDark": 0.030,
    "topInk": 0.045,
    "bottomDark": 0.080,
    "leftDark": 0.045,
    "rightDark": 0.045,
    "fullBleed": 0.25,
    "narrowAspect": 4.2,
    "narrowNonWhite": 0.15,
}


def _open_rgb_image(image_bytes_or_pil: Any):
    """Normalize raw raster bytes or a PIL Image into an opaque RGB image (compositing alpha on white)."""
    from PIL import Image, ImageOps

    if isinstance(image_bytes_or_pil, (bytes, bytearray, memoryview)):
        raw = bytes(image_bytes_or_pil)
        with Image.open(io.BytesIO(raw)) as src:
            transposed = ImageOps.exif_transpose(src)
            return _to_opaque_rgb(transposed)
    if isinstance(image_bytes_or_pil, io.BytesIO):
        with Image.open(image_bytes_or_pil) as src:
            transposed = ImageOps.exif_transpose(src)
            return _to_opaque_rgb(transposed)
    if isinstance(image_bytes_or_pil, Image.Image):
        return _to_opaque_rgb(image_bytes_or_pil)
    raise TypeError(f"Unsupported image input type: {type(image_bytes_or_pil).__name__}")


def _to_opaque_rgb(image: Any):
    from PIL import Image

    if image.mode == "RGB":
        return image.copy()
    if "A" in image.getbands():
        rgba = image.convert("RGBA")
        if rgba.getchannel("A").getextrema()[0] != 255:
            bg = Image.new("RGB", rgba.size, "white")
            bg.paste(rgba, mask=rgba.getchannel("A"))
            return bg
        return rgba.convert("RGB")
    return image.convert("RGB")


def _strip_ink_ratio(rgb_image: Any, box: tuple[int, int, int, int], threshold: int) -> float:
    """Compute fraction of pixels in `box` with any RGB channel strictly below `threshold`."""
    x0, y0, x1, y1 = box
    if x1 <= x0 or y1 <= y0:
        return 0.0
    raw = rgb_image.crop((x0, y0, x1, y1)).tobytes()
    total = len(raw) // 3
    if total <= 0:
        return 0.0
    dark = 0
    for idx in range(0, len(raw), 3):
        if raw[idx] < threshold or raw[idx + 1] < threshold or raw[idx + 2] < threshold:
            dark += 1
    return dark / total


def assess_figure_crop_edge_quality(
    image_bytes_or_pil: Any,
    *,
    min_width: int = 80,
    min_height: int = 40,
    check_horizontal: bool = False,
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Deterministically assess whether a cropped figure clips ink at its edges or is a narrow sliver.

    Returns a structured dict:
      {
        "ok": bool,
        "reasons": list[str],
        "metrics": {
          "width", "height", "aspect_ratio", "sliver_ratio", "full_bleed",
          "top2_dark", "top2_ink", "bot2_dark", "bot2_ink",
          "left2_dark", "left2_ink", "right2_dark", "right2_ink",
          "top3_nonwhite", "skipped_small",
        },
        "edge_clips": {
          "top": bool, "bottom": bool, "left": bool, "right": bool, "narrow_strip": bool
        },
      }
    """
    th = dict(EDGE_THRESHOLDS)
    if thresholds:
        th.update(thresholds)

    rgb = _open_rgb_image(image_bytes_or_pil)
    w, h = rgb.size
    if w <= 0 or h <= 0:
        return {
            "ok": False,
            "reasons": ["图片尺寸为空"],
            "metrics": {
                "width": w,
                "height": h,
                "aspect_ratio": 0.0,
                "sliver_ratio": 0.0,
                "full_bleed": False,
                "top2_dark": 0.0,
                "top2_ink": 0.0,
                "bot2_dark": 0.0,
                "bot2_ink": 0.0,
                "left2_dark": 0.0,
                "left2_ink": 0.0,
                "right2_dark": 0.0,
                "right2_ink": 0.0,
                "top3_nonwhite": 0.0,
                "skipped_small": False,
            },
            "edge_clips": {
                "top": False,
                "bottom": False,
                "left": False,
                "right": False,
                "narrow_strip": False,
            },
        }

    aspect = w / max(1, h)
    if w < min_width or h < min_height:
        return {
            "ok": True,
            "reasons": [],
            "metrics": {
                "width": w,
                "height": h,
                "aspect_ratio": round(aspect, 4),
                "sliver_ratio": round(aspect, 4),
                "full_bleed": False,
                "top2_dark": 0.0,
                "top2_ink": 0.0,
                "bot2_dark": 0.0,
                "bot2_ink": 0.0,
                "left2_dark": 0.0,
                "left2_ink": 0.0,
                "right2_dark": 0.0,
                "right2_ink": 0.0,
                "top3_nonwhite": 0.0,
                "skipped_small": True,
            },
            "edge_clips": {
                "top": False,
                "bottom": False,
                "left": False,
                "right": False,
                "narrow_strip": False,
            },
        }

    top2 = (0, 0, w, min(2, h))
    top3 = (0, 0, w, min(3, h))
    bot2 = (0, max(0, h - 2), w, h)
    left2 = (0, 0, min(2, w), h)
    right2 = (max(0, w - 2), 0, w, h)

    l2_220 = _strip_ink_ratio(rgb, left2, 220)
    r2_220 = _strip_ink_ratio(rgb, right2, 220)
    l2_150 = _strip_ink_ratio(rgb, left2, 150)
    r2_150 = _strip_ink_ratio(rgb, right2, 150)
    full_bleed = l2_220 > th["fullBleed"] and r2_220 > th["fullBleed"]

    t2_150 = _strip_ink_ratio(rgb, top2, 150)
    t2_220 = _strip_ink_ratio(rgb, top2, 220)
    b2_150 = _strip_ink_ratio(rgb, bot2, 150)
    b2_220 = _strip_ink_ratio(rgb, bot2, 220)
    t3_240 = _strip_ink_ratio(rgb, top3, 240)

    top_clip = (not full_bleed) and (t2_150 > th["topDark"] or t2_220 > th["topInk"])
    bottom_clip = (not full_bleed) and (b2_150 > th["bottomDark"])
    left_clip = bool(check_horizontal and (not full_bleed) and (l2_150 > th["leftDark"]))
    right_clip = bool(check_horizontal and (not full_bleed) and (r2_150 > th["rightDark"]))
    narrow_strip = aspect > th["narrowAspect"] and t3_240 > th["narrowNonWhite"]

    reasons: list[str] = []
    if top_clip:
        reasons.append(f"顶部边缘切穿图内元素(top2_dark={t2_150:.3f}, top2_ink={t2_220:.3f})")
    if bottom_clip:
        reasons.append(f"底部边缘切穿图内元素或图注(bot2_dark={b2_150:.3f})")
    if left_clip:
        reasons.append(f"左侧边缘切穿图内元素(left2_dark={l2_150:.3f})")
    if right_clip:
        reasons.append(f"右侧边缘切穿图内元素(right2_dark={r2_150:.3f})")
    if narrow_strip:
        reasons.append(f"极端窄条残切(宽高比={aspect:.1f}, top3_nonwhite={t3_240:.2f})")

    return {
        "ok": len(reasons) == 0,
        "reasons": reasons,
        "metrics": {
            "width": w,
            "height": h,
            "aspect_ratio": round(aspect, 4),
            "sliver_ratio": round(aspect, 4),
            "full_bleed": full_bleed,
            "top2_dark": round(t2_150, 6),
            "top2_ink": round(t2_220, 6),
            "bot2_dark": round(b2_150, 6),
            "bot2_ink": round(b2_220, 6),
            "left2_dark": round(l2_150, 6),
            "left2_ink": round(l2_220, 6),
            "right2_dark": round(r2_150, 6),
            "right2_ink": round(r2_220, 6),
            "top3_nonwhite": round(t3_240, 6),
            "skipped_small": False,
        },
        "edge_clips": {
            "top": top_clip,
            "bottom": bottom_clip,
            "left": left_clip,
            "right": right_clip,
            "narrow_strip": narrow_strip,
        },
    }


def _rect_intersects(
    a: tuple[float, float, float, float] | list[float],
    b: tuple[float, float, float, float] | list[float],
    pad: float = 0.0,
) -> bool:
    return (
        min(float(a[2]), float(b[2]) + pad) - max(float(a[0]), float(b[0]) - pad) > 0.5
        and min(float(a[3]), float(b[3]) + pad) - max(float(a[1]), float(b[1]) - pad) > 0.5
    )


def _normalize_forbidden_rects(
    forbidden_rects: list[tuple[float, float, float, float] | list[float]] | None,
) -> list[tuple[float, float, float, float]]:
    out: list[tuple[float, float, float, float]] = []
    for r in forbidden_rects or ():
        if not r or len(r) != 4:
            continue
        x0, y0, x1, y1 = float(r[0]), float(r[1]), float(r[2]), float(r[3])
        if all(math.isfinite(v) for v in (x0, y0, x1, y1)) and x1 > x0 and y1 > y0:
            out.append((x0, y0, x1, y1))
    return out


def expand_bbox_for_edge_whitespace(
    page: Any,
    crop_bbox: list[float] | tuple[float, float, float, float],
    forbidden_rects: list[tuple[float, float, float, float] | list[float]] | None = None,
    *,
    edge_clips: dict[str, bool] | None = None,
    max_expand_pt: float = 48.0,
    step_pt: float = 6.0,
    page_margin_pt: float = 12.0,
    probe_dpi: int = 144,
    check_horizontal: bool = True,
    forbidden_pad_pt: float = 2.0,
) -> dict[str, Any]:
    """Expand clipped edges of `crop_bbox` along safe whitespace without overlapping `forbidden_rects`.

    `forbidden_rects` should contain table bboxes, body prose blocks, and caption bboxes.
    Returns:
      {
        "bbox": [x0, y0, x1, y1],
        "expanded": bool,
        "quality": dict (result of assess_figure_crop_edge_quality),
      }
    """
    import fitz

    px0, py0, px1, py1 = (
        float(page.rect.x0),
        float(page.rect.y0),
        float(page.rect.x1),
        float(page.rect.y1),
    )
    orig = [float(crop_bbox[0]), float(crop_bbox[1]), float(crop_bbox[2]), float(crop_bbox[3])]
    cur = list(orig)
    forbidden = _normalize_forbidden_rects(forbidden_rects)
    # Ignore any forbidden rect that already significantly overlapped the initial crop
    # (only forbid NEW overlaps when expanding outward, plus keep hard directional clamps).
    non_initial_forbidden = [fr for fr in forbidden if not _rect_intersects(orig, fr, pad=0.0)]

    safe_min_x0 = max(px0 + page_margin_pt, orig[0] - max_expand_pt)
    safe_min_y0 = max(py0 + page_margin_pt, orig[1] - max_expand_pt)
    safe_max_x1 = min(px1 - page_margin_pt, orig[2] + max_expand_pt)
    safe_max_y1 = min(py1 - page_margin_pt, orig[3] + max_expand_pt)

    # Clamp outer expansion envelopes against forbidden rects that sit adjacent to each side.
    for fx0, fy0, fx1, fy1 in non_initial_forbidden:
        if min(orig[2], fx1) - max(orig[0], fx0) > 4.0:
            if fy1 <= orig[1] + 2.0:
                safe_min_y0 = max(safe_min_y0, fy1 + forbidden_pad_pt)
            if fy0 >= orig[3] - 2.0:
                safe_max_y1 = min(safe_max_y1, fy0 - forbidden_pad_pt)
        if min(orig[3], fy1) - max(orig[1], fy0) > 4.0:
            if fx1 <= orig[0] + 2.0:
                safe_min_x0 = max(safe_min_x0, fx1 + forbidden_pad_pt)
            if fx0 >= orig[2] - 2.0:
                safe_max_x1 = min(safe_max_x1, fx0 - forbidden_pad_pt)

    # Ensure clamps never shrink inside original coordinates.
    safe_min_x0 = min(safe_min_x0, orig[0])
    safe_min_y0 = min(safe_min_y0, orig[1])
    safe_max_x1 = max(safe_max_x1, orig[2])
    safe_max_y1 = max(safe_max_y1, orig[3])

    scale = max(1.0, float(probe_dpi) / 72.0)

    def _probe(bbox: list[float]) -> dict[str, Any]:
        clip = fitz.Rect(bbox[0], bbox[1], bbox[2], bbox[3]) & page.rect
        if clip.is_empty or clip.width < 10.0 or clip.height < 10.0:
            return {"ok": False, "reasons": ["空裁切区域"], "metrics": {}, "edge_clips": {}}
        pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), clip=clip, alpha=False)
        return assess_figure_crop_edge_quality(pix.tobytes("png"), check_horizontal=check_horizontal)

    quality = _probe(cur)
    clips = dict(edge_clips or quality.get("edge_clips") or {})
    if quality.get("ok"):
        return {
            "bbox": [round(v, 2) for v in cur],
            "expanded": False,
            "quality": quality,
        }

    max_iters = max(1, int(math.ceil(max_expand_pt / max(1.0, step_pt))))
    for _ in range(max_iters):
        need_top = bool(clips.get("top") or clips.get("narrow_strip"))
        need_bot = bool(clips.get("bottom") or clips.get("narrow_strip"))
        need_left = bool(clips.get("left"))
        need_right = bool(clips.get("right"))
        if not (need_top or need_bot or need_left or need_right):
            break

        progressed = False
        # Try expanding each needed edge independently so a blocked side does not prevent another side expanding.
        candidates = []
        if need_top and cur[1] > safe_min_y0 + 0.25:
            candidates.append((1, max(safe_min_y0, cur[1] - step_pt)))
        if need_bot and cur[3] < safe_max_y1 - 0.25:
            candidates.append((3, min(safe_max_y1, cur[3] + step_pt)))
        if need_left and cur[0] > safe_min_x0 + 0.25:
            candidates.append((0, max(safe_min_x0, cur[0] - step_pt)))
        if need_right and cur[2] < safe_max_x1 - 0.25:
            candidates.append((2, min(safe_max_x1, cur[2] + step_pt)))

        for idx, new_val in candidates:
            trial = list(cur)
            trial[idx] = new_val
            if any(_rect_intersects(trial, fr, pad=forbidden_pad_pt * 0.5) for fr in non_initial_forbidden):
                continue
            cur = trial
            progressed = True

        if not progressed:
            break

        quality = _probe(cur)
        clips = dict(quality.get("edge_clips") or {})
        if quality.get("ok"):
            break

    expanded = any(abs(cur[i] - orig[i]) > 0.05 for i in range(4))
    return {
        "bbox": [round(v, 2) for v in cur],
        "expanded": expanded,
        "quality": quality,
    }


def is_official_arxiv_html_figure_url(
    url: str,
    *,
    pub_context: dict[str, Any] | None = None,
    paper: dict[str, Any] | None = None,
) -> bool:
    """Return True iff `url` points directly to an uncropped official arXiv HTML figure asset.

    Local PDF crops, inline-SVG renders, and publication-derived crops return False so they
    remain guarded by the deterministic raster edge-ink gate.
    """
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urlparse(url.strip())
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme.lower() != "https":
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if port not in (None, 443):
        return False
    host = (parsed.hostname or "").lower()
    if host not in {"arxiv.org", "www.arxiv.org"}:
        return False
    raw_path = parsed.path or ""
    decoded_path = unquote(raw_path)
    if (
        "\\" in raw_path
        or "\\" in decoded_path
        or any(seg == ".." for seg in raw_path.split("/"))
        or any(seg == ".." for seg in decoded_path.split("/"))
    ):
        return False
    if not decoded_path.lower().startswith("/html/"):
        return False
    if "source-page-view" in decoded_path.lower() or "pd-pdf-figure-" in (parsed.fragment or "").lower():
        return False

    if isinstance(pub_context, dict):
        target = pub_context.get("reviewTarget") if isinstance(pub_context.get("reviewTarget"), dict) else {}
        display_mode = str(target.get("displayMode") or "").lower()
        if any(tok in display_mode for tok in ("crop", "pdf-crop", "inline-svg", "source-pdf")):
            return False

    if isinstance(paper, dict):
        figures = paper.get("apiReaderFigures")
        if isinstance(figures, list):
            for fig in figures:
                if not isinstance(fig, dict):
                    continue
                if str(fig.get("url") or "").strip() == url.strip():
                    if (
                        fig.get("kind") == "pdf_crop"
                        or fig.get("pdfCropContract")
                        or fig.get("inlineSvgRenderContract")
                        or fig.get("cropContract")
                    ):
                        return False
    return True


__all__ = [
    "EDGE_GATE_CONTRACT",
    "EDGE_THRESHOLDS",
    "assess_figure_crop_edge_quality",
    "expand_bbox_for_edge_whitespace",
    "is_official_arxiv_html_figure_url",
]
