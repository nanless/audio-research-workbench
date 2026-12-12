#!/usr/bin/env python3
"""Phase C-2 regression & unit tests: figure-crop quality gate, table-bleed subtraction,
garbled table rejection, upstream full-page fallback, official arXiv HTML exemption,
non-short-circuiting multimodal review, and unified online URL verification pool.
"""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import json
import os
import struct
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import fitz
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import conference_layout_extractor as layout_ext  # noqa: E402
import conference_publication_gate as pub_gate  # noqa: E402
import figure_crop_quality_gate as crop_gate  # noqa: E402
import pdf_figure_table_extract as pdf_ext  # noqa: E402


def _png_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _png_b64(img: Image.Image) -> str:
    return base64.b64encode(_png_bytes(img)).decode("ascii")


def _load_publish_to_blog():
    spec = importlib.util.spec_from_file_location("publish_to_blog_c2_test", SCRIPTS / "publish-to-blog.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class FigureCropQualityGateTests(unittest.TestCase):
    def test_assess_edge_quality_classifies_clean_clipped_sliver_fullbleed_and_small(self):
        # 1. Clean figure with white margins on all 4 sides
        clean = Image.new("RGB", (300, 180), "white")
        ImageDraw.Draw(clean).rectangle([25, 25, 275, 155], outline=(10, 10, 10), width=2)
        res_clean = crop_gate.assess_figure_crop_edge_quality(_png_bytes(clean), check_horizontal=True)
        self.assertTrue(res_clean["ok"], res_clean)
        self.assertEqual(res_clean["reasons"], [])
        self.assertFalse(any(res_clean["edge_clips"].values()))

        # 2. Top-edge clipped dark bar
        top_cut = Image.new("RGB", (300, 150), "white")
        ImageDraw.Draw(top_cut).rectangle([30, 0, 270, 30], fill=(20, 20, 20))
        res_top = crop_gate.assess_figure_crop_edge_quality(_png_bytes(top_cut))
        self.assertFalse(res_top["ok"])
        self.assertTrue(res_top["edge_clips"]["top"])
        self.assertGreater(res_top["metrics"]["top2_dark"], 0.5)

        # 3. Bottom-edge clipped dark bar
        bot_cut = Image.new("RGB", (300, 150), "white")
        ImageDraw.Draw(bot_cut).rectangle([30, 120, 270, 150], fill=(15, 15, 15))
        res_bot = crop_gate.assess_figure_crop_edge_quality(_png_bytes(bot_cut))
        self.assertFalse(res_bot["ok"])
        self.assertTrue(res_bot["edge_clips"]["bottom"])
        self.assertGreater(res_bot["metrics"]["bot2_dark"], 0.5)

        # 4. Left-edge clipped when check_horizontal=True
        left_cut = Image.new("RGB", (300, 150), "white")
        ImageDraw.Draw(left_cut).rectangle([0, 30, 25, 120], fill=(10, 10, 10))
        res_left = crop_gate.assess_figure_crop_edge_quality(_png_bytes(left_cut), check_horizontal=True)
        self.assertFalse(res_left["ok"])
        self.assertTrue(res_left["edge_clips"]["left"])

        # 5. Narrow sliver (aspect > 4.2 and top3_nonwhite > 0.15)
        sliver = Image.new("RGB", (500, 80), (60, 60, 60))
        res_sliver = crop_gate.assess_figure_crop_edge_quality(_png_bytes(sliver))
        self.assertFalse(res_sliver["ok"])
        self.assertTrue(res_sliver["edge_clips"]["narrow_strip"])

        # 6. Full-bleed spectrogram (dark along left and right edges, normal aspect)
        fullbleed = Image.new("RGB", (400, 220), (20, 40, 90))
        res_fb = crop_gate.assess_figure_crop_edge_quality(_png_bytes(fullbleed), check_horizontal=True)
        self.assertTrue(res_fb["ok"], res_fb)
        self.assertTrue(res_fb["metrics"]["full_bleed"])

        # 7. Small placeholder skipped cleanly
        tiny = Image.new("RGB", (50, 30), (0, 0, 0))
        res_tiny = crop_gate.assess_figure_crop_edge_quality(_png_bytes(tiny))
        self.assertTrue(res_tiny["ok"])
        self.assertTrue(res_tiny["metrics"]["skipped_small"])

        # 8. Transparent RGBA PNG composites on white (transparent margins are white, not black!)
        rgba = Image.new("RGBA", (240, 140), (0, 0, 0, 0))
        ImageDraw.Draw(rgba).rectangle([30, 30, 210, 110], fill=(20, 20, 20, 255))
        res_rgba = crop_gate.assess_figure_crop_edge_quality(_png_bytes(rgba), check_horizontal=True)
        self.assertTrue(res_rgba["ok"], res_rgba)

    def test_expand_bbox_for_edge_whitespace_clears_clip_and_respects_forbidden_rects(self):
        doc = fitz.open()
        page = doc.new_page(width=595, height=842)
        # Draw a solid dark diagram box at [120, 200, 460, 340]
        shape = page.new_shape()
        shape.draw_rect(fitz.Rect(120, 200, 460, 340))
        shape.finish(color=(0, 0, 0), fill=(0.15, 0.15, 0.15))
        shape.commit()

        # Deliberately clip right into the top of the box (y0=210 instead of 194)
        clipped_bbox = [114.0, 210.0, 466.0, 346.0]
        # Place a forbidden table rect above at y=60..180 (leaves safe whitespace y=182..200)
        forbidden = [(60.0, 60.0, 520.0, 180.0)]
        expanded = crop_gate.expand_bbox_for_edge_whitespace(
            page, clipped_bbox, forbidden_rects=forbidden, step_pt=6.0, max_expand_pt=48.0
        )
        self.assertTrue(expanded["expanded"])
        self.assertTrue(expanded["quality"]["ok"], expanded)
        self.assertLess(expanded["bbox"][1], 200.0)
        self.assertGreaterEqual(expanded["bbox"][1], 182.0)

        # Now place forbidden table rect directly abutting y=205 (blocking upward expansion past 207)
        tight_forbidden = [(60.0, 60.0, 520.0, 205.0)]
        blocked = crop_gate.expand_bbox_for_edge_whitespace(
            page, clipped_bbox, forbidden_rects=tight_forbidden, step_pt=6.0, max_expand_pt=48.0
        )
        self.assertGreaterEqual(blocked["bbox"][1], 207.0)
        self.assertFalse(blocked["quality"]["ok"])
        doc.close()


    def test_is_official_arxiv_html_figure_url_hardening(self):
        # Allowed official uncropped arXiv HTML figure URLs (including default :443 port and benign filenames)
        for valid_url in (
            "https://arxiv.org/html/2612.99999v1/x1.png",
            "https://www.arxiv.org/html/2612.99999v1/x1.png",
            "https://arxiv.org:443/html/2612.99999v1/x1.png",
            "https://arxiv.org/html/2612.99999v1/fig..1.png",
        ):
            self.assertTrue(crop_gate.is_official_arxiv_html_figure_url(valid_url), valid_url)

        # Rejected: non-default ports, malformed ports, credentials, path traversal ('..' / '%2e%2e'), non-HTTPS, crop URLs
        for invalid_url in (
            "http://arxiv.org/html/2612.99999v1/x1.png",
            "https://arxiv.org:8443/html/2612.99999v1/x1.png",
            "https://arxiv.org:80/html/2612.99999v1/x1.png",
            "https://arxiv.org:notaport/html/2612.99999v1/x1.png",
            "https://user:pass@arxiv.org/html/2612.99999v1/x1.png",
            "https://user@arxiv.org/html/2612.99999v1/x1.png",
            "https://arxiv.org/html/2612.99999v1/../pdf/2612.99999.pdf",
            "https://arxiv.org/html/2612.99999v1/%2e%2e/pdf/2612.99999.pdf",
            "https://arxiv.org/html/2612.99999v1/%2E%2E/pdf/2612.99999.pdf",
            "https://arxiv.org/html/..",
            "https://arxiv.org/html/2612.99999v1/x1.png#pd-pdf-figure-1-deadbeef",
            "https://arxiv.org/html/2612.99999v1/source-page-view/p1.png",
            "https://evil.example.com/html/2612.99999v1/x1.png",
        ):
            self.assertFalse(crop_gate.is_official_arxiv_html_figure_url(invalid_url), invalid_url)

        # Rejected when paper metadata binds a local PDF crop contract to the URL
        self.assertFalse(
            crop_gate.is_official_arxiv_html_figure_url(
                "https://arxiv.org/html/2612.99999v1/x1.png",
                paper={"apiReaderFigures": [{"url": "https://arxiv.org/html/2612.99999v1/x1.png", "kind": "pdf_crop"}]},
            )
        )


class PdfTableBleedAndGarbledTableTests(unittest.TestCase):
    def test_tab_bbox_subtracted_from_figure_crop_prevents_table_bleed(self):
        """Reproduces ECCV/EMNLP table-above-figure bleed where top-captioned table body sits above Figure 1."""
        doc = fitz.open()
        page = doc.new_page(width=595, height=842)

        # Top-captioned booktabs Table 1 (caption at y=70, table rules/body from y=82..230)
        page.insert_text((72, 70), "Table 1: Benchmark ablation across speech datasets.", fontsize=10)
        tshape = page.new_shape()
        tshape.draw_line(fitz.Point(72, 82), fitz.Point(520, 82))
        tshape.draw_line(fitz.Point(72, 104), fitz.Point(520, 104))
        tshape.draw_line(fitz.Point(72, 228), fitz.Point(520, 228))
        # Highlight box inside table (previously treated as visual_rect and pulled into Figure 1 crop!)
        tshape.draw_rect(fitz.Rect(80, 145, 510, 175))
        tshape.finish(color=(0, 0, 0), width=0.9)
        tshape.commit()
        page.insert_text((80, 98), "Method", fontsize=9)
        page.insert_text((260, 98), "WER", fontsize=9)
        page.insert_text((400, 98), "PESQ", fontsize=9)
        for idx, (name, wer, pesq) in enumerate([
            ("Baseline", "6.40", "2.95"),
            ("Conformer", "4.82", "3.21"),
            ("Proposed", "3.45", "3.58"),
        ]):
            yy = 128 + idx * 32
            page.insert_text((80, yy), name, fontsize=9)
            page.insert_text((260, yy), wer, fontsize=9)
            page.insert_text((400, yy), pesq, fontsize=9)

        # Figure 1 diagram below table (y=285..410), caption at y=432
        fshape = page.new_shape()
        fshape.draw_rect(fitz.Rect(110, 285, 260, 405))
        fshape.draw_rect(fitz.Rect(330, 285, 480, 405))
        fshape.draw_line(fitz.Point(260, 345), fitz.Point(330, 345))
        fshape.finish(color=(0, 0, 0), width=1.2)
        fshape.commit()
        page.insert_text((145, 350), "Audio Encoder", fontsize=10)
        page.insert_text((365, 350), "Flow Decoder", fontsize=10)
        page.insert_text((140, 432), "Figure 1: Overall streaming speech architecture.", fontsize=10)

        pdf_bytes = doc.tobytes()
        doc.close()

        extracted = pdf_ext.extract_pdf_figures_and_tables(pdf_bytes, arxiv_id="2612.11111")
        self.assertEqual(len(extracted["tables"]), 1)
        self.assertEqual(len(extracted["figures"]), 1)
        fig_bbox = extracted["figures"][0]["images"][0]["bbox"]
        # Figure crop MUST stay strictly below the table body bottom (y=228) — ZERO table bleed!
        self.assertGreaterEqual(fig_bbox[1], 228.0, f"Figure crop bled into table body: {fig_bbox}")
        self.assertLessEqual(fig_bbox[1], 285.0)
        self.assertGreaterEqual(fig_bbox[3], 405.0)

        # Direct _extract_figure_crop_bbox call with explicit table_bboxes also subtracts overlapping table
        with fitz.open(stream=pdf_bytes, filetype="pdf") as opened:
            pg = opened[0]
            fig_caps = pdf_ext._collect_page_captions(pg, "figure")
            tab_caps = pdf_ext._collect_page_captions(pg, "table")
            text_blocks = [
                (float(b[0]), float(b[1]), float(b[2]), float(b[3]), str(b[4] or ""))
                for b in pg.get_text("blocks", flags=fitz.TEXTFLAGS_TEXT)
                if b[6] == 0
            ]
            # Even if table rect is passed explicitly in visual_rects, table_bboxes prevents absorption
            raw_visuals = [(80.0, 145.0, 510.0, 175.0), (110.0, 285.0, 480.0, 405.0)]
            crop = pdf_ext._extract_figure_crop_bbox(
                pg, fig_caps[0], fig_caps + tab_caps, text_blocks, raw_visuals,
                table_bboxes=[(72.0, 82.0, 520.0, 228.0)],
            )
            self.assertIsNotNone(crop)
            self.assertGreaterEqual(crop[1], 228.0)

    def test_garbled_table_matrix_rejects_corrupted_structural_patterns(self):
        # Pattern 1: Single-row collapse (col 0 has >= 2 floats while >= 2 trailing cols are empty)
        collapsed = [
            ["Model", "WER", "CER", "RTF"],
            ["Baseline", "5.40", "2.10", "0.35"],
            ["Proposed 3.85 1.42 0.18", "", "", ""],
            ["Oracle", "2.10", "0.80", "0.10"],
        ]
        self.assertTrue(pdf_ext._is_garbled_table_matrix(collapsed, [0]))

        # Pattern 2: Systemic split-label / orphan numeric data row pairs
        orphan_rows = [
            ["Model", "WER", "PESQ", "STOI"],
            ["Baseline System", "", "", ""],
            ["", "5.40", "2.91", "0.88"],
            ["Proposed System", "", "", ""],
            ["", "3.85", "3.42", "0.94"],
        ]
        self.assertTrue(pdf_ext._is_garbled_table_matrix(orphan_rows, [0]))

        # Pattern 3: Col-0 English prose bleed alongside numeric metric columns
        prose_bleed = [
            ["Model", "WER", "PESQ", "SI-SDR"],
            ["Baseline", "5.40", "2.91", "14.2"],
            [
                "We observe that our proposed streaming model outperforms all prior baselines on this benchmark.",
                "3.85",
                "3.42",
                "17.8",
            ],
        ]
        self.assertTrue(pdf_ext._is_garbled_table_matrix(prose_bleed, [0]))

    def test_mathematical_pipe_notation_accepted_and_serialized_safely(self):
        import re

        # Real scientific notation with literal '|' (norms, absolute values, conditional expectations, compound headers)
        # MUST NOT be rejected as garbled, AND must serialize safely with escaped '\|' preserving column counts!
        math_tables = [
            [
                ["Method", "||τ||2", "Mean |τ|", "|∆SpCorrOT|↓"],
                ["Baseline", "0.42", "0.18", "0.31"],
                ["Proposed", "0.19", "0.07", "0.11"],
            ],
            [
                ["Condition", "Heard | Loc.", "E[pRF | RF]", "SI-SDR"],
                ["Clean", "84.2", "0.91", "16.4"],
                ["Reverb", "79.5", "0.86", "13.8"],
            ],
        ]
        for matrix in math_tables:
            self.assertFalse(pdf_ext._is_garbled_table_matrix(matrix, [0]), matrix)
            md = pdf_ext.format_markdown_table(matrix, [0])
            expected_cols = len(matrix[0])
            for line in md.splitlines():
                cells = [c.strip() for c in re.split(r"(?<!\\)\|", line.strip().strip("|"))]
                self.assertEqual(len(cells), expected_cols, f"Broken Markdown column count in line: {line}")

        # Verify backslash-parity escaping is exact and idempotent
        self.assertEqual(pdf_ext.escape_markdown_table_cell("||τ||2"), r"\|\|τ\|\|2")
        self.assertEqual(pdf_ext.escape_markdown_table_cell("Mean |τ|"), r"Mean \|τ\|")
        self.assertEqual(pdf_ext.escape_markdown_table_cell("|∆SpCorrOT|↓"), r"\|∆SpCorrOT\|↓")
        self.assertEqual(pdf_ext.escape_markdown_table_cell("Heard | Loc."), r"Heard \| Loc.")
        self.assertEqual(pdf_ext.escape_markdown_table_cell("E[pRF | RF]"), r"E[pRF \| RF]")
        self.assertEqual(pdf_ext.escape_markdown_table_cell(r"E[pRF \| RF]"), r"E[pRF \| RF]")
        self.assertEqual(pdf_ext.escape_markdown_table_cell(r"a\\|b"), r"a\\\|b")

    def test_garbled_table_matrix_zero_false_positives_on_clean_scientific_tables(self):
        # Clean 1: Standard benchmark with ± std dev and descriptive ablation rows
        clean_bench = [
            ["Method", "WER (%)", "PESQ", "SI-SDR (dB)"],
            ["Baseline Conformer", "5.40 ± 0.12", "2.91", "14.2"],
            ["w/o spectral loss + multi-scale discriminator", "4.35 ± 0.10", "3.18", "16.1"],
            ["Proposed (full, 12 layers)", "3.85 ± 0.08", "3.42", "17.8"],
        ]
        self.assertFalse(pdf_ext._is_garbled_table_matrix(clean_bench, [0]))

        # Clean 2: Table with legitimate section-divider rows followed by labeled rows
        clean_dividers = [
            ["Features", "Rec.-disjoint LR", "Rec.-disjoint GB", "Spk.-disjoint LR", "Spk.-disjoint GB"],
            ["Recording-disjoint", "", "", "", ""],
            ["Timing only", ".644", ".652", ".622", ".615"],
            ["Speaker-disjoint", "", "", "", ""],
            ["Timing + text", ".673", ".682", ".631", ".630"],
        ]
        self.assertFalse(pdf_ext._is_garbled_table_matrix(clean_dividers, [0]))

        # Clean 3: Hierarchical table where col 0 is Dataset group and col 1 is text Method label
        clean_hierarchical = [
            ["Dataset", "Method", "WER", "RTF"],
            ["LibriSpeech", "", "", ""],
            ["", "Baseline", "5.40", "0.35"],
            ["", "Proposed", "3.85", "0.18"],
            ["GigaSpeech", "", "", ""],
            ["", "Baseline", "11.20", "0.35"],
            ["", "Proposed", "9.10", "0.18"],
        ]
        self.assertFalse(pdf_ext._is_garbled_table_matrix(clean_hierarchical, [0]))

        # Clean 4: Escaped pipe \| in math header is allowed
        clean_escaped_pipe = [
            ["Model", r"NLL P(y\|x)", "RTF"],
            ["Baseline", "-1.42", "0.35"],
            ["Proposed", "-1.15", "0.18"],
        ]
        self.assertFalse(pdf_ext._is_garbled_table_matrix(clean_escaped_pipe, [0]))

        # Clean 5: Qualitative 2-column description table (non-numeric)
        clean_qualitative = [
            ["Component", "Description"],
            [
                "We use a causal convolutional encoder that processes 20ms audio frames in real time.",
                "Maintains low algorithmic latency while preserving harmonic detail across speakers.",
            ],
            [
                "The residual vector quantizer uses eight codebooks with exponential moving averages.",
                "Stabilizes codebook utilization and reduces bitrate without degrading speech clarity.",
            ],
        ]
        self.assertFalse(pdf_ext._is_garbled_table_matrix(clean_qualitative, [0]))


class ConferenceLayoutExtractorQualityGateTests(unittest.TestCase):
    def test_upstream_quality_gate_expands_clipped_edge_and_falls_back_to_full_page_when_unfixable(self):
        # Case 1: Initial crop clips top edge into dark box, but safe whitespace exists above -> expands & passes
        doc1 = fitz.open()
        page1 = doc1.new_page(width=595, height=842)
        shape = page1.new_shape()
        shape.draw_rect(fitz.Rect(120, 180, 460, 320))
        shape.finish(color=(0, 0, 0), fill=(0.15, 0.15, 0.15))
        shape.commit()
        page1.insert_text((180, 350), "Figure 1: Architecture diagram.", fontsize=10)
        fig_caps = pdf_ext._collect_page_captions(page1, "figure")
        text_blocks = [
            (float(b[0]), float(b[1]), float(b[2]), float(b[3]), str(b[4] or ""))
            for b in page1.get_text("blocks", flags=fitz.TEXTFLAGS_TEXT)
            if b[6] == 0
        ]
        with patch.object(pdf_ext, "_extract_figure_crop_bbox", return_value=[114.0, 192.0, 466.0, 326.0]):
            res1 = layout_ext._resolve_figure_crop_with_quality_gate(
                page1, page1, fig_caps[0], fig_caps, text_blocks, [(120.0, 180.0, 460.0, 320.0)], []
            )
        self.assertIsNotNone(res1)
        self.assertTrue(res1["expanded"])
        self.assertIsNone(res1["cropFallback"])
        self.assertTrue(res1["quality"]["ok"])
        doc1.close()

        # Case 2: Dark figure edge directly abuts a forbidden table above so safe whitespace expansion cannot clear it
        # -> MUST fall back to rendering the full source PDF page ('source-pdf-full-page')!
        doc2 = fitz.open()
        page2 = doc2.new_page(width=595, height=842)
        shape2 = page2.new_shape()
        shape2.draw_rect(fitz.Rect(120, 180, 460, 320))
        shape2.finish(color=(0, 0, 0), fill=(0.15, 0.15, 0.15))
        shape2.commit()
        page2.insert_text((180, 350), "Figure 1: Clipped figure abutting table.", fontsize=10)
        fig_caps2 = pdf_ext._collect_page_captions(page2, "figure")
        text_blocks2 = [
            (float(b[0]), float(b[1]), float(b[2]), float(b[3]), str(b[4] or ""))
            for b in page2.get_text("blocks", flags=fitz.TEXTFLAGS_TEXT)
            if b[6] == 0
        ]
        # Forbidden table sits immediately above y=190, blocking upward expansion
        with patch.object(pdf_ext, "_extract_figure_crop_bbox", return_value=[114.0, 192.0, 466.0, 326.0]):
            res2 = layout_ext._resolve_figure_crop_with_quality_gate(
                page2,
                page2,
                fig_caps2[0],
                fig_caps2,
                text_blocks2,
                [(120.0, 180.0, 460.0, 320.0)],
                [(60.0, 60.0, 520.0, 190.0)],
            )
        self.assertIsNotNone(res2)
        self.assertEqual(res2["cropFallback"], "source-pdf-full-page")
        self.assertEqual(res2["renderBbox"], [0.0, 0.0, 595.0, 842.0])
        raw_png = base64.b64decode(res2["asset"]["base64"])
        w_px, h_px = struct.unpack(">II", raw_png[16:24])
        # Full portrait page has height > width (aspect ~ 595/842 ≈ 0.706)
        self.assertGreater(h_px, w_px)
        doc2.close()


class PublishToBlogEdgeGateBehaviorTests(unittest.TestCase):
    def test_official_arxiv_html_figure_exempt_from_edge_crop_gate_and_reaches_multimodal_llm(self):
        mod = _load_publish_to_blog()
        # Top-bar image that would trigger local edge-ink check on a PDF crop
        top_dark = Image.new("RGB", (400, 160), "white")
        ImageDraw.Draw(top_dark).rectangle([40, 0, 360, 30], fill=(20, 20, 20))
        top_dark_b64 = _png_b64(top_dark)

        arxiv_html_url = "https://arxiv.org/html/2612.99999v1/x1.png"
        body = f"![Figure 1: Official arXiv HTML figure]({arxiv_html_url})"
        llm_calls = []

        def fake_llm(*args, **kwargs):
            llm_calls.append(args)
            return '{"passed":true,"issues":[],"figureObservation":{"chartType":"结构图","axesAndScale":"无坐标轴","legendSeries":["无图例"],"errorBarsAndUnits":"无误差棒","keyVisualFacts":["左侧为输入节点","箭头从输入指向输出"]}}'

        with patch.dict(os.environ, {"PAPER_ANALYZER_MODEL": "unit-test-model"}), \
                patch.object(mod, "call_llm_api", side_effect=fake_llm), \
                patch.object(mod, "review_cached_unit", side_effect=lambda _k, _i, fn: fn()), \
                patch.object(mod, "_load_review_image", return_value={"media_type": "image/png", "data": top_dark_b64}):
            passed, issues = mod.multimodal_review_images(body, "Test arXiv HTML", required=True)

        self.assertTrue(passed, issues)
        self.assertEqual(issues, [])
        self.assertEqual(len(llm_calls), 1, "Official arXiv HTML figure must still undergo multimodal LLM review")

    def test_local_crop_failure_does_not_short_circuit_multimodal_review_of_sibling_images(self):
        mod = _load_publish_to_blog()
        chopped = Image.new("RGB", (400, 120), "white")
        ImageDraw.Draw(chopped).rectangle([40, 0, 360, 40], fill=(25, 25, 25))
        chopped_b64 = _png_b64(chopped)

        clean = Image.new("RGB", (400, 200), "white")
        ImageDraw.Draw(clean).rectangle([40, 20, 360, 180], outline=(20, 20, 20), width=2)
        clean_b64 = _png_b64(clean)

        url1 = "https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/test-2026/abc/figure-1.png"
        url2 = "https://raw.githubusercontent.com/nanless/audio-paper-digest-images/main/test-2026/abc/figure-2.png"
        body = f"![Figure 1]({url1})\n\n说明一。\n\n![Figure 2]({url2})\n\n说明二。"
        llm_calls = []

        def fake_load(u, **_kw):
            return {"media_type": "image/png", "data": chopped_b64 if u == url1 else clean_b64}

        def fake_llm(*args, **kwargs):
            llm_calls.append(args)
            return json.dumps({
                "passed": False,
                "issues": [{"severity": "error", "description": "图 2 图例颜色与正文描述相反"}],
            })

        with patch.dict(os.environ, {"PAPER_ANALYZER_MODEL": "unit-test-model"}), \
                patch.object(mod, "call_llm_api", side_effect=fake_llm), \
                patch.object(mod, "review_cached_unit", side_effect=lambda _k, _i, fn: fn()), \
                patch.object(mod, "_load_review_image", side_effect=fake_load):
            passed, issues = mod.multimodal_review_images(body, "Multi-image test", required=True)

        self.assertFalse(passed)
        # Sibling Image 2 MUST still reach multimodal LLM review (no early short-circuit on Image 1 crop issue!)
        self.assertEqual(len(llm_calls), 1)
        descriptions = [str(i.get("description", "")) for i in issues]
        self.assertTrue(any("疑似裁切残缺" in d for d in descriptions), descriptions)
        self.assertTrue(any("图 2 图例颜色与正文描述相反" in d for d in descriptions), descriptions)


class ConferencePublicationGateUnifiedPoolTests(unittest.TestCase):
    def _rendered_html(self, url: str, body_html: str) -> str:
        return (
            f'<!DOCTYPE html><html><head><title>Paper</title>'
            f'<link rel="canonical" href="{url}"></head>'
            f'<body><main><h1>Paper</h1><div class="post-content">{body_html}</div></main></body></html>'
        )

    def test_concurrency_resolution_defaults_and_bounds(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PD_CONFERENCE_URL_VERIFY_CONCURRENCY", None)
            os.environ.pop("PD_CONFERENCE_ONLINE_VERIFY_CONCURRENCY", None)
            self.assertEqual(pub_gate.resolve_url_verify_concurrency(), 8)

        with patch.dict(os.environ, {"PD_CONFERENCE_URL_VERIFY_CONCURRENCY": "12"}):
            self.assertEqual(pub_gate.resolve_url_verify_concurrency(), 12)

        with patch.dict(os.environ, {"PD_CONFERENCE_URL_VERIFY_CONCURRENCY": "16"}):
            self.assertEqual(pub_gate.resolve_url_verify_concurrency(), 16)

        for bad in ("0", "17", "-1", "abc"):
            with patch.dict(os.environ, {"PD_CONFERENCE_URL_VERIFY_CONCURRENCY": bad}):
                with self.assertRaises(ValueError):
                    pub_gate.resolve_url_verify_concurrency()

    def test_unified_single_pool_overlaps_pages_images_sidecars_and_preserves_order(self):
        page_url = "https://example.com/posts/paper-1/"
        rendered = self._rendered_html(page_url, "<p>Verified paper content.</p>")
        page_expected = pub_gate.inspect_html("Verified paper content.", rendered, [], "https://example.com/images")

        img = Image.new("RGB", (32, 32), "white")
        img_bytes = _png_bytes(img)
        img_sha = hashlib.sha256(img_bytes).hexdigest()
        img_record = {"path": "conf-2026/p1/fig1.png", "sourceSha256": img_sha}

        sidecar_bytes = json.dumps({"paper": "p1", "ok": True}).encode("utf-8")
        sidecar_sha = hashlib.sha256(sidecar_bytes).hexdigest()
        sidecar_record = {
            "path": "conf-2026/p1/meta.json",
            "sourceSha256": sidecar_sha,
            "expectedContentType": "application/json",
        }

        lock = threading.Lock()
        active_kinds: set[str] = set()
        observed_simultaneous_kinds: set[str] = set()
        in_flight = 0
        peak_in_flight = 0

        def fake_fetch(url: str):
            nonlocal in_flight, peak_in_flight
            kind = "page" if url == page_url else ("image" if url.endswith(".png") else "sidecar")
            with lock:
                in_flight += 1
                peak_in_flight = max(peak_in_flight, in_flight)
                active_kinds.add(kind)
                if len(active_kinds) >= 2:
                    observed_simultaneous_kinds.update(active_kinds)
            time.sleep(0.06)
            with lock:
                in_flight -= 1
                active_kinds.discard(kind)
            if kind == "page":
                return {"url": url, "contentType": "text/html", "body": rendered.encode("utf-8")}
            if kind == "image":
                return {"url": url, "contentType": "image/png", "body": img_bytes}
            return {"url": url, "contentType": "application/json", "body": sidecar_bytes}

        with patch.dict(os.environ, {"PD_CONFERENCE_URL_VERIFY_CONCURRENCY": "8"}), \
                patch.object(pub_gate, "fetch_public", side_effect=fake_fetch):
            res = pub_gate.verify_publication_urls(
                [page_expected],
                [img_record],
                "https://example.com/images",
                sidecar_records=[sidecar_record],
                sidecar_base="https://example.com/sidecars",
            )

        self.assertEqual(res["status"], "passed")
        # All 3 kinds overlapped inside ONE unified pool (no barrier waiting for pages before images/sidecars!)
        self.assertGreaterEqual(peak_in_flight, 3)
        self.assertEqual(observed_simultaneous_kinds, {"page", "image", "sidecar"})
        # Deterministic output order: pages -> images -> sidecars
        self.assertEqual(len(res["checks"]), 3)
        self.assertEqual(res["checks"][0]["url"], page_url)
        self.assertEqual(res["checks"][1]["url"], "https://example.com/images/conf-2026/p1/fig1.png")
        self.assertEqual(res["checks"][2]["url"], "https://example.com/sidecars/conf-2026/p1/meta.json")
        self.assertEqual(res["checks"][2]["kind"], "sidecar")

        # Fail-closed on tampered sidecar bytes
        bad_sidecar = dict(sidecar_record, sourceSha256="0" * 64)
        with patch.object(pub_gate, "fetch_public", side_effect=fake_fetch):
            with self.assertRaisesRegex(ValueError, "sidecar 字节"):
                pub_gate.verify_publication_urls(
                    [page_expected],
                    [img_record],
                    "https://example.com/images",
                    sidecar_records=[bad_sidecar],
                    sidecar_base="https://example.com/sidecars",
                )


if __name__ == "__main__":
    unittest.main()
