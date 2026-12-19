"""裁切原图的完整 PDF 原页派生：正例、反例与生成清单/进程输入复核。"""
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

import fitz
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from reader_cropped_figure_page_asset import (
    CONTRACT,
    _page_matches,
    MANIFEST_CONTRACT,
    PDF_CROP_PAGE_CONTRACT,
    derive_explicit_page_asset,
    derive_page_asset,
    derive_pdf_crop_page_asset,
    edge_crop_diagnostic,
    stable,
)
from test_publish_to_blog import (
    llm_api_ephemeral_figure_fixture,
    publish_to_blog as publish,
)

BUILDER_PATH = Path(__file__).resolve().parents[2] / 'scripts' / 'build-figure-page-view-manifest.py'
BUILDER_SPEC = importlib.util.spec_from_file_location('page_view_manifest_builder', BUILDER_PATH)
page_view_manifest_builder = importlib.util.module_from_spec(BUILDER_SPEC)
BUILDER_SPEC.loader.exec_module(page_view_manifest_builder)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def png_bytes(*, cropped=True, size=(120, 80)):
    image = Image.new('RGB', size, 'white')
    if cropped:
        draw = ImageDraw.Draw(image)
        draw.rectangle([0, 0, size[0] // 2, 1], fill=(0, 0, 0))
    output = io.BytesIO()
    image.save(output, format='PNG')
    return output.getvalue()


def pdf(captions):
    with fitz.open() as document:
        for caption in captions:
            page = document.new_page(width=612, height=792)
            page.insert_text((72, 120), caption)
        return document.tobytes()


CAPTION = 'Figure 2: Worked example showing the complete eight-layer pipeline.'
SVG = (b'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" '
       b'viewBox="0 0 120 80"><text x="4" y="20">Figure 2</text></svg>')


class CroppedFigurePageViewTests(unittest.TestCase):
    def setUp(self):
        self.old = png_bytes()
        self.pdf = pdf([CAPTION])
        self.figure = {'ordinal': 2, 'label': 'Figure 2:', 'caption': CAPTION,
                       'url': 'https://arxiv.org/html/2610.90001v1/worked-example.png',
                       'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                       'assetSha256': sha(self.old)}
        self.sources = {name: 'b' * 64 for name in (
            'source.txt', 'source.pdf', 'source-runtime.json', 'source-manifest.json')}
        self.sources['source.pdf'] = sha(self.pdf)
        self.target = {
            'paperId': '2610.90001', 'figureOrdinal': 2, 'printedFigureNumber': 2,
            'sourceUrl': self.figure['url'], 'sourceDomSha256': self.figure['sourceDomSha256'],
            'mediaType': 'image/png', 'originalReaderPixelSha256': sha(self.old),
            'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
            'readerFiguresSha256': 'e' * 64, 'caption': CAPTION,
            'captionSha256': sha(CAPTION.encode()), 'sourceFiles': dict(self.sources),
            'cropObservation': ('图片 2（' + self.figure['url'] + '）疑似裁切残缺：'
                                '顶部边缘切穿图内元素(top2_dark=0.508, top2_ink=0.508)。'),
        }
        self.manifest = {'file': '/private/cropped-figure-page-view.json', 'sha256': 'f' * 64}

    def derive(self, **changes):
        args = dict(paper_id='2610.90001', figure=self.figure, sealed_caption=CAPTION,
                    target=self.target, old_pixels=self.old, pdf_bytes=self.pdf,
                    source_files=self.sources, page_view_manifest=self.manifest)
        args.update(changes)
        return derive_page_asset(**args)

    def test_complete_page_and_independent_target_binding_without_mutation(self):
        before = copy.deepcopy((self.figure, self.target, self.sources))
        pixels, proof = self.derive()
        self.assertEqual(struct.unpack('>II', pixels[16:24]), (1224, 1584))
        self.assertEqual(proof['contract'], CONTRACT)
        self.assertEqual(proof['page'], 1)
        self.assertEqual(proof['figureNumber'], 2)
        self.assertEqual(proof['figureOrdinal'], 2)
        self.assertEqual(proof['caption'], CAPTION)
        self.assertEqual(proof['readerCaptionSha256'], sha(CAPTION.encode()))
        self.assertFalse(proof['captionPrefixOfSealed'])
        self.assertEqual(proof['mediaBox'], [0, 0, 612, 792])
        self.assertEqual(proof['assetSha256'], sha(pixels))
        self.assertNotEqual(proof['assetSha256'], sha(self.old))
        self.assertEqual(proof['displayLabel'], '原论文 PDF 第 1 页（含图 2）')
        self.assertEqual(proof['sourceFiles'], self.sources)
        self.assertEqual(proof['sourceResponseSha256'], sha(self.old))
        self.assertEqual(proof['sourceResponseBytes'], len(self.old))
        self.assertTrue(proof['sourceResponseMatchesReaderPixel'])
        self.assertEqual(proof['cropDiagnostic']['triggers'], ['top_edge'])
        self.assertTrue(proof['cropDiagnostic']['recomputed'])
        self.assertEqual(proof['proofSha256'],
                         stable({k: v for k, v in proof.items() if k != 'proofSha256'}))
        # 汇总页对整页说明使用的确切格式。
        self.assertRegex(
            proof['displayLabel'],
            r'^原论文 PDF 第 [1-9][0-9]* 页（含图 (?:[A-Z]\.?)?[1-9][0-9]*'
            r'(?:；(?:图注未完整抽取，以原页为准|原官方 PNG 文件截断，独立出版展示))?）$')
        self.assertEqual((self.figure, self.target, self.sources), before)
        # 模型把长图注截短时，逐字前缀仍绑定完整封存图注，但须显式记录。
        shortened = CAPTION[:48]
        truncated_figure = {**self.figure, 'caption': shortened}
        truncated_target = {**self.target, 'caption': shortened,
                            'captionSha256': sha(shortened.encode())}
        _pixels, truncated = self.derive(figure=truncated_figure, target=truncated_target)
        self.assertEqual(truncated['caption'], CAPTION)
        self.assertEqual(truncated['readerCaptionSha256'], sha(shortened.encode()))
        self.assertTrue(truncated['captionPrefixOfSealed'])

    def test_colon_omitted_pdf_caption_keeps_printed_number_and_label(self):
        # 封存 PDF 图注允许开头图号后省略冒号（如 2612.20587 图 1 的
        # “Figure 1 Beginning ...”）；图号、label 与正文仍须一致。
        caption = 'Figure 2 Worked example showing the complete eight-layer pipeline.'
        figure = {**self.figure, 'label': 'Figure 2', 'caption': caption}
        target = {**self.target, 'caption': caption, 'captionSha256': sha(caption.encode())}
        pdf_bytes = pdf([caption])
        sources = {**self.sources, 'source.pdf': sha(pdf_bytes)}
        _pixels, proof = self.derive(figure=figure, target={**target, 'sourceFiles': sources},
                                     sealed_caption=caption, pdf_bytes=pdf_bytes,
                                     source_files=sources)
        self.assertEqual(proof['page'], 1)
        self.assertEqual(proof['figureNumber'], 2)
        for bad_figure in (
            {**figure, 'label': 'Figure 3'},
            {**figure, 'caption': 'Figure 2'},
            {**figure, 'caption': 'Figure 3: Different number in caption.'},
        ):
            bad_pdf = pdf([bad_figure['caption']]) if bad_figure['caption'] != 'Figure 2' else pdf(['Figure 2'])
            bad_sources = {**self.sources, 'source.pdf': sha(bad_pdf)}
            with self.subTest(label=bad_figure['label'], caption=bad_figure['caption']), \
                    self.assertRaises(ValueError):
                self.derive(figure=bad_figure,
                            target={**target, 'sourceFiles': bad_sources},
                            sealed_caption=caption,
                            pdf_bytes=bad_pdf, source_files=bad_sources)

    def test_colonless_split_pdf_caption_block_remains_unique(self):
        # 2026-12-17 2612.27231 图 11：印刷 PDF 图注无冒号且只含正文块，HTML
        # 封存图注多出图内标签；完整前缀仍须唯一绑定同一图号页。
        block = ('Figure 2 Worked example showing the complete eight-layer pipeline and '
                 'every intermediate feature tensor is preserved across the full sequence; '
                 'the diagram and caption remain fully readable when the source figure is '
                 'extracted from a two-column page layout.')
        sealed = block + ' 0.5 s 2.0 s 3.5 s 5.0 s A chestnut horse by a stream at sunset'
        figure = {**self.figure, 'label': 'Figure 2', 'caption': sealed}
        target = {**self.target, 'caption': sealed, 'captionSha256': sha(sealed.encode())}
        with fitz.open() as document:
            page = document.new_page(width=612, height=792)
            page.insert_textbox(fitz.Rect(72, 100, 540, 420), block)
            pdf_bytes = document.tobytes()
        sources = {**self.sources, 'source.pdf': sha(pdf_bytes)}
        _pixels, proof = self.derive(figure=figure, target={**target, 'sourceFiles': sources},
                                     sealed_caption=sealed, pdf_bytes=pdf_bytes,
                                     source_files=sources)
        self.assertEqual(proof['page'], 1)
        self.assertEqual(proof['figureNumber'], 2)
        self.assertIn('原论文 PDF 第 1 页', proof['displayLabel'])

    def test_colonless_caption_head_requires_same_number_and_long_prefix(self):
        sealed = ('Figure 2 Worked example showing the complete eight-layer pipeline and '
                  'every intermediate feature tensor is preserved across the full sequence')
        for label, bad_text in (
                ('Figure 2', 'Figure 2 shows the complete eight-layer pipeline and preserved tensors.'),
                ('Figure 2', 'Figure 3 Worked example showing the complete eight-layer pipeline and all tensors.'),
                ('Figure 2', 'Figure 2 Worked example'),
        ):
            with self.subTest(bad_text=bad_text):
                with fitz.open() as document:
                    page = document.new_page(width=612, height=792)
                    page.insert_textbox(fitz.Rect(72, 100, 540, 420), bad_text)
                    bad_pdf = document.tobytes()
                with fitz.open(stream=bad_pdf, filetype='pdf') as parsed:
                    with self.assertRaisesRegex(ValueError, 'cropped_figure_full_caption_or_number_not_unique'):
                        _page_matches(parsed, label, sealed)

    def test_appendix_letter_number_and_vector_source_are_supported(self):
        caption = 'Figure A.1: Appendix pipeline diagram.'
        # 矢量原图记录的是清理后的矢量序列化 SHA，允许与当前原始响应字节不同；
        # 证明必须如实记录这层差异，而不是假装复算过清理器。
        recorded_svg_sha = sha(b'sanitized-vector-serialization')
        figure = {**self.figure, 'label': 'Figure A.1:', 'caption': caption,
                  'url': 'https://arxiv.org/html/2610.90001v1/pipeline.svg',
                  'mediaType': 'image/svg+xml', 'assetSha256': recorded_svg_sha}
        target = {**self.target, 'printedFigureNumber': 'A.1', 'sourceUrl': figure['url'],
                  'mediaType': 'image/svg+xml', 'originalReaderPixelSha256': recorded_svg_sha,
                  'caption': caption, 'captionSha256': sha(caption.encode()),
                  'cropObservation': '图片 1 疑似裁切残缺：顶部边缘切穿图内元素(top2_dark=0.104)。'}
        appendix_pdf = pdf([caption])
        appendix_sources = {**self.sources, 'source.pdf': sha(appendix_pdf)}
        pixels, proof = self.derive(figure=figure, target={**target, 'sourceFiles': appendix_sources},
                                    sealed_caption=caption, old_pixels=SVG, pdf_bytes=appendix_pdf,
                                    source_files=appendix_sources)
        self.assertEqual(proof['figureNumber'], 'A.1')
        self.assertEqual(proof['displayLabel'], '原论文 PDF 第 1 页（含图 A.1）')
        self.assertFalse(proof['cropDiagnostic']['recomputed'])
        self.assertEqual(proof['originalReaderPixelSha256'], recorded_svg_sha)
        self.assertEqual(proof['sourceResponseSha256'], sha(SVG))
        self.assertFalse(proof['sourceResponseMatchesReaderPixel'])
        self.assertTrue(pixels.startswith(b'\x89PNG\r\n\x1a\n'))

    def test_hatted_bold_glyph_pdf_b_artifact_is_recorded_and_bounded(self):
        # PDF 文本抽取会把带帽粗体单字母的帽记成前缀 b（印刷 ŵ → 抽取 bw）。
        # 仅对封存图注中显式 \widehat{\mathbf{单字母}} 允许该投影，并记录证明。
        sealed = 'Figure 2: The generator outputs \\widehat{\\mathbf{w}} for the control filter.'
        printed = 'Figure 2: The generator outputs bw for the control filter.'
        figure = {**self.figure, 'caption': sealed}
        target = {**self.target, 'caption': sealed, 'captionSha256': sha(sealed.encode())}
        raw = pdf([printed])
        sources = {**self.sources, 'source.pdf': sha(raw)}
        pixels, proof = self.derive(
            figure=figure, target={**target, 'sourceFiles': sources},
            sealed_caption=sealed, pdf_bytes=raw, source_files=sources,
        )
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        projection = proof['captionExtractionProjection']
        self.assertEqual(projection['contract'],
                         'reader-cropped-figure-hat-glyph-pdf-b-artifact-v1')
        self.assertEqual(projection['sourceCaptionSha256'], sha(sealed.encode()))
        self.assertRegex(projection['pdfRawCaptionSha256'], r'^[0-9a-f]{64}$')
        self.assertEqual(projection['pdfRawCaptionSha256'], proof['rawCaptionSha256'])
        self.assertIn('450dpi', projection['visualVerification'])
        # 反例：普通单词 w 不能借投影变成 bw；错误字母与多页重复图号仍拒绝。
        plain = 'Figure 2: The generator outputs w for the control filter.'
        wrong_letter = pdf([
            'Figure 2: The generator outputs bx for the control filter.'
        ])
        cases = [
            (plain, printed),
            (sealed, 'Figure 2: The generator outputs bx for the control filter.'),
            (sealed, printed),
        ]
        for index, (caption_text, pdf_text) in enumerate(cases):
            case_figure = {**self.figure, 'caption': caption_text}
            case_target = {**self.target, 'caption': caption_text,
                           'captionSha256': sha(caption_text.encode())}
            if index == 0:
                case_pdf = pdf([pdf_text])
            elif index == 1:
                case_pdf = wrong_letter
            else:
                case_pdf = pdf([pdf_text, pdf_text])
            case_sources = {**self.sources, 'source.pdf': sha(case_pdf)}
            with self.subTest(index=index), self.assertRaisesRegex(ValueError, 'not_unique'):
                self.derive(
                    figure=case_figure,
                    target={**case_target, 'sourceFiles': case_sources},
                    sealed_caption=caption_text, pdf_bytes=case_pdf,
                    source_files=case_sources,
                )



    def test_citation_list_order_projection_is_bounded(self):
        sealed = ('Figure 2: Scores across 9 models [7, 8, 56, 26, 41, 69] '
                  'and 3 audio models.')
        printed = ('Figure 2: Scores across 9 models [7, 8, 26, 41, 56, 69] '
                   'and 3 audio models.')
        figure = {**self.figure, 'caption': sealed}
        target = {**self.target, 'caption': sealed, 'captionSha256': sha(sealed.encode())}
        raw = pdf([printed])
        sources = {**self.sources, 'source.pdf': sha(raw)}
        _pixels, proof = self.derive(
            figure=figure, target={**target, 'sourceFiles': sources},
            sealed_caption=sealed, pdf_bytes=raw, source_files=sources,
        )
        projection = proof['captionCitationOrderProjection']
        self.assertEqual(projection['contract'],
                         'reader-cropped-figure-citation-order-projection-v1')
        self.assertEqual(projection['sourceCaptionSha256'], sha(sealed.encode()))
        self.assertRegex(projection['pdfRawCaptionSha256'], r'^[0-9a-f]{64}$')
        # 反例：集合不同、缺项、多项、非数字内容都必须拒绝。
        for bad in (
            'Figure 2: Scores across 9 models [7, 8, 26, 41, 56, 70] and 3 audio models.',
            'Figure 2: Scores across 9 models [7, 8, 26, 41, 56] and 3 audio models.',
            'Figure 2: Scores across 9 models [7, 8, 26, 41, 56, 69, 70] and 3 audio models.',
        ):
            bad_raw = pdf([bad])
            bad_sources = {**self.sources, 'source.pdf': sha(bad_raw)}
            with self.subTest(bad=bad[:40]), self.assertRaisesRegex(ValueError, 'not_unique'):
                self.derive(figure=figure, target={**target, 'sourceFiles': bad_sources},
                            sealed_caption=sealed, pdf_bytes=bad_raw,
                            source_files=bad_sources)
        letters_sealed = 'Figure 2: Appendix lists [A, B] references.'
        letters_printed = 'Figure 2: Appendix lists [B, A] references.'
        letters_figure = {**self.figure, 'caption': letters_sealed}
        letters_target = {**self.target, 'caption': letters_sealed,
                          'captionSha256': sha(letters_sealed.encode())}
        letters_raw = pdf([letters_printed])
        letters_sources = {**self.sources, 'source.pdf': sha(letters_raw)}
        with self.assertRaisesRegex(ValueError, 'not_unique'):
            self.derive(figure=letters_figure,
                        target={**letters_target, 'sourceFiles': letters_sources},
                        sealed_caption=letters_sealed, pdf_bytes=letters_raw,
                        source_files=letters_sources)

    def test_pdf_crop_page_asset_binds_original_crop_and_page(self):
        crop = self.old
        crop_sha = sha(crop)
        url = f'https://arxiv.org/pdf/2610.90001.pdf#pd-pdf-figure-2-{crop_sha[:16]}'
        figure = {**self.figure, 'url': url,
                  'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        target = {**self.target, 'sourceUrl': url,
                  'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        resource = {'kind': 'pdf_crop', 'cropContract': 'reader-pdf-figure-crop-v1',
                    'cropSha256': crop_sha, 'pdfSha256': sha(self.pdf), 'page': 1,
                    'bbox': [18.0, 32.0, 594.0, 461.0], 'dpi': 288,
                    'mediaType': 'image/png', 'url': url}
        pixels, proof = derive_pdf_crop_page_asset(
            paper_id='2610.90001', figure=figure, sealed_caption=CAPTION,
            target=target, old_pixels=crop, pdf_bytes=self.pdf,
            source_files=self.sources, page_view_manifest=self.manifest,
            crop_resource=resource,
        )
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        self.assertEqual(proof['contract'], PDF_CROP_PAGE_CONTRACT)
        self.assertEqual(proof['page'], 1)
        self.assertEqual(proof['originalPdfCrop']['page'], 1)
        self.assertEqual(proof['originalPdfCrop']['sourceSha256'], crop_sha)
        self.assertEqual(proof['originalPdfCrop']['pdfSha256'], sha(self.pdf))
        self.assertEqual(proof['originalPdfCrop']['originalReaderPixelSha256'],
                         figure['assetSha256'])
        self.assertEqual(proof['proofSha256'],
                         stable({k: v for k, v in proof.items() if k != 'proofSha256'}))
        # 补充材料从同一印刷图号重新编号（同号不同图注）：完整图注唯一命中裁切页
        # 时接受；重复完整图注仍拒绝，避免用图号歧义页替代原裁切来源页。
        supplement_pdf = pdf([CAPTION, 'Figure 2. Supplementary material with a different caption.'])
        supplement_sources = {**self.sources, 'source.pdf': sha(supplement_pdf)}
        supplement_resource = {**resource, 'pdfSha256': sha(supplement_pdf)}
        _pixels, supplement_proof = derive_pdf_crop_page_asset(
            paper_id='2610.90001', figure=figure, sealed_caption=CAPTION,
            target={**target, 'sourceFiles': supplement_sources}, old_pixels=crop,
            pdf_bytes=supplement_pdf, source_files=supplement_sources,
            page_view_manifest=self.manifest, crop_resource=supplement_resource,
        )
        self.assertEqual(supplement_proof['page'], 1)
        duplicate_pdf = pdf([CAPTION, CAPTION])
        duplicate_sources = {**self.sources, 'source.pdf': sha(duplicate_pdf)}
        with self.assertRaisesRegex(ValueError, 'not_unique'):
            derive_pdf_crop_page_asset(
                paper_id='2610.90001', figure=figure, sealed_caption=CAPTION,
                target={**target, 'sourceFiles': duplicate_sources}, old_pixels=crop,
                pdf_bytes=duplicate_pdf, source_files=duplicate_sources,
                page_view_manifest=self.manifest,
                crop_resource={**resource, 'pdfSha256': sha(duplicate_pdf)},
            )
        # 反例：缺裁切身份、换页、非 pdf_crop 资源都必须拒绝。
        for bad_figure, bad_target, bad_resource, expected in [
            (figure, {**target, 'pdfCropContract': 'other'}, resource,
             'pdf_crop_target_identity_changed'),
            (figure, target, {**resource, 'page': 2},
             'pdf_crop_page_differs_from_crop_source'),
            (figure, target, {**resource, 'kind': 'external_url'},
             'pdf_crop_resource_missing'),
        ]:
            with self.subTest(expected=expected), \
                    self.assertRaisesRegex(ValueError, expected):
                derive_pdf_crop_page_asset(
                    paper_id='2610.90001', figure=bad_figure, sealed_caption=CAPTION,
                    target=bad_target, old_pixels=crop, pdf_bytes=self.pdf,
                    source_files=self.sources, page_view_manifest=self.manifest,
                    crop_resource=bad_resource,
                )

    def test_pdf_crop_forced_source_page_view_requires_explicit_observation(self):
        # 2026-12-11 2612.14314：多模态审查判定图注拦腰切断且混入 arXiv 水印，
        # 但残留笔画过浅使 edge_crop_diagnostic 返回 None；仅授权 pdf_crop 目标
        # 显式写明“强制整页”时允许派生同页完整原页，并在证明中留痕。
        clean_crop = png_bytes(cropped=False)
        self.assertIsNone(edge_crop_diagnostic(clean_crop, 'image/png'))
        crop_sha = sha(clean_crop)
        url = f'https://arxiv.org/pdf/2610.90001.pdf#pd-pdf-figure-1-{crop_sha[:16]}'
        figure = {**self.figure, 'ordinal': 7, 'url': url, 'assetSha256': crop_sha,
                  'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        target = {**self.target, 'figureOrdinal': 7,
                  'sourceUrl': url, 'originalReaderPixelSha256': crop_sha,
                  'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        resource = {'kind': 'pdf_crop', 'cropContract': 'reader-pdf-figure-crop-v1',
                    'cropSha256': crop_sha, 'pdfSha256': sha(self.pdf), 'page': 1,
                    'bbox': [18.0, 32.0, 594.0, 461.0], 'dpi': 288,
                    'mediaType': 'image/png', 'url': url}
        with self.assertRaisesRegex(ValueError, 'cropped_figure_original_is_not_edge_cropped'):
            derive_pdf_crop_page_asset(
                paper_id='2610.90001', figure=figure, sealed_caption=CAPTION,
                target=target, old_pixels=clean_crop, pdf_bytes=self.pdf,
                source_files=self.sources, page_view_manifest=self.manifest,
                crop_resource=resource)
        forced_target = {**target,
                         'cropObservation': '强制整页：多模态审查判定底部图注拦腰切断且左侧混入 arXiv 水印。'}
        pixels, proof = derive_pdf_crop_page_asset(
            paper_id='2610.90001', figure=figure, sealed_caption=CAPTION,
            target=forced_target, old_pixels=clean_crop, pdf_bytes=self.pdf,
            source_files=self.sources, page_view_manifest=self.manifest,
            crop_resource=resource)
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        self.assertEqual(proof['contract'], PDF_CROP_PAGE_CONTRACT)
        self.assertEqual(proof['cropDiagnostic']['forcedSourcePageView'], True)
        self.assertEqual(proof['forcedSourcePageView']['contract'],
                         'reader-forced-source-page-view-v1')
        self.assertEqual(proof['forcedSourcePageView']['page'], 1)

    def test_math_script_extraction_order_is_normalized_only_inside_scripts(self):
        # LaTeXML 写「下标在前、上标在后」，PDF 抽取常先给上标：S_{m,j}^{l} →
        # 抽取为 Slmj。仅交换数学片段内的上下标组，允许该图注匹配；其余文字、
        # 数字与图号仍须逐字一致，且普通单词不能借此重排。
        sealed = 'Figure 2: Diagram where scores S_{m,j}^{l} decide the pruning order.'
        printed = 'Figure 2: Diagram where scores Slmj decide the pruning order.'
        caption = sealed
        figure = {**self.figure, 'caption': caption}
        target = {**self.target, 'caption': caption, 'captionSha256': sha(caption.encode())}
        raw = pdf([printed])
        sources = {**self.sources, 'source.pdf': sha(raw)}
        pixels, proof = self.derive(
            figure=figure, target={**target, 'sourceFiles': sources},
            sealed_caption=caption, pdf_bytes=raw, source_files=sources,
        )
        self.assertEqual(proof['page'], 1)
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        # 反例：词中改字、插入数字、普通单词重排与多页同图号都必须拒绝。
        for bad_raw in [
            pdf(['Figure 2: Diagram where values Slmj decide the pruning order.']),
            pdf(['Figure 2: Diagram where scores Slmj decide 3 the pruning order.']),
            pdf(['Figure 2: Diagram where scores mSjl decide the pruning order.']),
            pdf([printed, printed]),
        ]:
            bad_sources = {**self.sources, 'source.pdf': sha(bad_raw)}
            with self.subTest(sha=sha(bad_raw)), self.assertRaisesRegex(ValueError, 'not_unique'):
                self.derive(
                    figure=figure, target={**target, 'sourceFiles': bad_sources},
                    sealed_caption=caption, pdf_bytes=bad_raw, source_files=bad_sources,
                )

    def test_narrow_prefix_fallback_binds_unique_page_and_number(self):
        # HTML 图注尾部（引用编号）与 PDF 不同：完整骨架失配时，只允许
        # “图号唯一命中 + 图注前缀（≥160 字骨架）唯一包含于同一页”的窄回退。
        body = ('Overview of the distribution and performance of methods across tasks '
                'and datasets. ') * 4
        body = body.strip()
        self.assertGreaterEqual(len(body), 160)
        sealed = 'Figure 2: ' + body + ' An extra closing note absent from the printed PDF.'
        page_caption = 'Figure 2. ' + body
        with fitz.open() as document:
            page = document.new_page(width=612, height=792)
            page.insert_textbox(fitz.Rect(40, 80, 570, 720), page_caption, fontsize=8)
            number, raw, proof = _page_matches(document, '2', sealed)
            self.assertEqual(number, 1)
            self.assertTrue(raw)
            self.assertTrue(proof['prefixMatched'])
            self.assertEqual(proof['matchedPage'], 1)
            self.assertTrue(proof['figureNumberUnique'])
            self.assertEqual(proof['prefixLength'], 160)
            self.assertRegex(proof['prefixSha256'], r'^[a-f0-9]{64}$')

    def test_fig_dot_html_caption_matches_figure_colon_printed_caption(self):
        # HTML 图注用 "Fig. N."（点号）而印刷 PDF 用 "Figure N:"（冒号）：这是同一
        # 印刷图号的排版差异，归一后图注正文仍须逐字一致；正文不同依旧拒绝。
        body = ('Leave-one-language-out protocol. In each of the five folds, all '
                'corpora of one language are held out (T) and the corpora of the '
                'remaining four languages form the training set. ') * 2
        body = body.strip()
        sealed = 'Fig. 1. ' + body
        with fitz.open() as document:
            page = document.new_page(width=612, height=792)
            page.insert_textbox(fitz.Rect(40, 80, 570, 720), 'Figure 1: ' + body, fontsize=8)
            number, raw, proof = _page_matches(document, '1', sealed)
            self.assertEqual(number, 1)
            self.assertTrue(raw)
        with fitz.open() as document:
            page = document.new_page(width=612, height=792)
            page.insert_textbox(fitz.Rect(40, 80, 570, 720),
                                'Figure 1: Entirely different body text here.', fontsize=8)
            with self.assertRaises(ValueError):
                _page_matches(document, '1', sealed)

    def test_prefix_fallback_rejects_duplicate_number_and_short_prefix(self):
        body = ('Overview of the distribution and performance of methods across tasks '
                'and datasets. ') * 4
        body = body.strip()
        sealed = 'Figure 2: ' + body + ' An extra closing note absent from the printed PDF.'
        page_caption = 'Figure 2. ' + body
        # 多页同图号：拒绝。
        with fitz.open() as document:
            for caption in (page_caption, 'Figure 2. ' + body):
                page = document.new_page(width=612, height=792)
                page.insert_textbox(fitz.Rect(40, 80, 570, 720), caption, fontsize=8)
            with self.assertRaises(ValueError):
                _page_matches(document, '2', sealed)
        # 前缀不足 160 字：拒绝（图注与页面不完全一致，回退条件要求 ≥160 字）。
        short = 'Figure 2: Short note with an added tail'
        with fitz.open() as document:
            page = document.new_page(width=612, height=792)
            page.insert_textbox(fitz.Rect(40, 80, 570, 720), 'Figure 2. Short note', fontsize=8)
            with self.assertRaises(ValueError):
                _page_matches(document, '2', short)

    def test_wrong_page_wrong_number_and_duplicate_caption_are_rejected(self):
        for raw in [pdf(['Figure 2: A different caption entirely.']),
                    pdf([CAPTION, CAPTION]),
                    pdf(['Figure 3: Another capability diagram.'])]:
            sources = {**self.sources, 'source.pdf': sha(raw)}
            with self.subTest(pages=len(fitz.open(stream=raw, filetype='pdf'))), \
                    self.assertRaisesRegex(ValueError, 'not_unique'):
                self.derive(pdf_bytes=raw, source_files=sources,
                            target={**self.target, 'sourceFiles': sources})

    def test_prose_reference_does_not_conflict_but_second_caption_does(self):
        prose_pdf = pdf([CAPTION, 'Figure 2 shows the same pipeline in the text.'])
        sources = {**self.sources, 'source.pdf': sha(prose_pdf)}
        _pixels, proof = self.derive(pdf_bytes=prose_pdf, source_files=sources,
                                     target={**self.target, 'sourceFiles': sources})
        self.assertEqual(proof['page'], 1)
        duplicate_pdf = pdf([CAPTION,
                             'Fig. 2: Worked example showing the complete eight-layer pipeline.'])
        sources = {**self.sources, 'source.pdf': sha(duplicate_pdf)}
        with self.assertRaisesRegex(ValueError, 'not_unique'):
            self.derive(pdf_bytes=duplicate_pdf, source_files=sources,
                        target={**self.target, 'sourceFiles': sources})

    def test_wrong_caption_and_prefix_only_sealed_caption_are_rejected(self):
        for caption in [CAPTION + ' Extra.', CAPTION[1:],
                        CAPTION.replace('eight-layer', 'six-layer')]:
            figure = {**self.figure, 'caption': caption}
            target = {**self.target, 'caption': caption,
                      'captionSha256': sha(caption.encode())}
            with self.subTest(caption=caption), self.assertRaises(ValueError):
                self.derive(figure=figure, target=target)
        with self.assertRaises(ValueError):
            self.derive(sealed_caption='Figure 2: A different complete caption.')

    def test_identity_cross_paper_and_each_source_sha_are_bound(self):
        for changes in [
                {'paper_id': '2610.90002'},
                {'old_pixels': self.old + b'changed'},
                {'figure': {**self.figure, 'url': self.figure['url'] + '?wrong'}},
                {'figure': {**self.figure, 'sourceDomSha256': '1' * 64}},
                {'target': {**self.target, 'figureOrdinal': 3}},
                {'target': {**self.target, 'printedFigureNumber': 3}},
                {'target': {**self.target, 'mediaType': 'image/svg+xml'}},
                {'target': {**self.target, 'caption': 'Figure 2: Other caption.'}},
                {'pdf_bytes': self.pdf + b'changed'}]:
            with self.subTest(changes=list(changes)), self.assertRaises(ValueError):
                self.derive(**changes)
        for name in self.sources:
            changed = {**self.sources, name: '9' * 64}
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.derive(source_files=changed)

    def test_healthy_or_unreadable_source_cannot_claim_edge_crop(self):
        healthy = png_bytes(cropped=False)
        figure = {**self.figure, 'assetSha256': sha(healthy)}
        target = {**self.target, 'originalReaderPixelSha256': sha(healthy)}
        with self.assertRaisesRegex(ValueError, 'not_edge_cropped'):
            self.derive(figure=figure, target=target, old_pixels=healthy)
        self.assertIsNone(edge_crop_diagnostic(healthy, 'image/png'))
        with self.assertRaises(ValueError):
            self.derive(old_pixels=b'not an image')

    def test_rotation_and_crop_cannot_become_a_silent_page_view(self):
        for mutate in ('rotate', 'crop'):
            with fitz.open(stream=self.pdf, filetype='pdf') as document:
                if mutate == 'rotate':
                    document[0].set_rotation(90)
                else:
                    document[0].set_cropbox(fitz.Rect(0, 0, 612, 700))
                raw = document.tobytes()
            sources = {**self.sources, 'source.pdf': sha(raw)}
            with self.subTest(mutate=mutate), \
                    self.assertRaisesRegex(ValueError, 'media_box'):
                self.derive(pdf_bytes=raw, source_files=sources,
                            target={**self.target, 'sourceFiles': sources})

    def test_crop_observation_is_required_and_bounded(self):
        for observation in ['', 'x' * 4001, None]:
            with self.subTest(value=type(observation)), self.assertRaises(ValueError):
                self.derive(target={**self.target, 'cropObservation': observation})


class ReviewObservationTargetTests(unittest.TestCase):
    def test_negated_observation_is_not_a_crop_target(self):
        self.assertEqual(page_view_manifest_builder.NEGATED_CROP_PHRASES,
                         ('无裁切残缺', '非边缘裁切', '不构成裁切残缺', '不判为裁切残缺',
                          '未见裁切残缺', '不视为裁切残缺', '裁切残缺不成立'))
        description = '局部正文与像素矛盾；图像上下边缘完整无裁切残缺，故非边缘裁切导致缺行。'
        self.assertTrue(any(marker in description for marker in page_view_manifest_builder.CROP_ISSUES))
        self.assertTrue(any(phrase in description
                            for phrase in page_view_manifest_builder.NEGATED_CROP_PHRASES))

    def test_english_phrase_in_observation_binds_unique_figure_caption(self):
        figures = [
            {'ordinal': 1, 'label': 'Figure 1', 'caption': 'Fig. 1. SpeechForcing overview.'},
            {'ordinal': 3, 'label': 'Figure 3',
             'caption': 'Fig. 3. Online streaming generation and physical deployment.'},
        ]
        description = '图片底部边缘裁切残缺：主图Sim/Real序列与Online Streaming时间线箭头完整，下方图注被切断。'
        matched = page_view_manifest_builder.caption_phrase_matches(description, figures)
        self.assertEqual([figure['ordinal'] for figure in matched], [3])
        ambiguous = [{'ordinal': 1, 'label': 'Figure 1', 'caption': 'Online streaming A.'},
                     {'ordinal': 2, 'label': 'Figure 2', 'caption': 'Online streaming B.'}]
        # 多个图名都命中时返回多个候选，调用方据此按歧义拒绝，不猜唯一。
        self.assertEqual(len(page_view_manifest_builder.caption_phrase_matches(description, ambiguous)), 2)
        self.assertEqual(page_view_manifest_builder.caption_phrase_matches(
            '图片顶部裁切残缺，主体完整。', figures), [])


class PrintedFigureNumberTest(unittest.TestCase):
    def test_colon_omitted_pdf_caption_keeps_same_printed_number(self):
        self.assertEqual(page_view_manifest_builder.figure_number({
            'ordinal': 1, 'label': 'Figure 1',
            'caption': 'Figure 1 Beginning of an interleaved leadsheet.'}), 1)
        self.assertEqual(page_view_manifest_builder.figure_number({
            'ordinal': 2, 'label': 'Figure 2:', 'caption': 'Fig. 2. Worked example.'}), 2)
        for figure in (
            {'ordinal': 1, 'label': 'Figure 1', 'caption': 'Figure 2: Other number.'},
            {'ordinal': 1, 'label': 'Figure 1', 'caption': 'Figure 1'},
            {'ordinal': 1, 'label': 'Figure 2', 'caption': 'Figure 1: Mismatched label.'},
        ):
            with self.subTest(figure=figure), self.assertRaises(ValueError):
                page_view_manifest_builder.figure_number(figure)


class ManifestBuilderTests(unittest.TestCase):
    DATE = '2026-11-30'
    RUN = '3cddbc12-19ba-427e-8418-9721390ab5b8'

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='pd-page-view-build-')).resolve()
        self.runtime = self.root / 'runtime'
        self.runtime.mkdir()
        (self.root / 'data/current').mkdir(parents=True)
        self.papers = []
        self.issues = []
        for paper_id, ordinal, url, caption in (
                ('2610.90001', 2, 'https://arxiv.org/html/2610.90001v1/f2.png',
                 'Figure 2: Complete pipeline caption.'),
                ('2610.90002', 1, 'https://arxiv.org/html/2610.90002v1/f1.svg',
                 'Figure 1: Overview diagram.')):
            figure = {'ordinal': ordinal, 'label': f'Figure {ordinal}:', 'caption': caption,
                      'url': url, 'mediaType': 'image/png' if url.endswith('.png')
                      else 'image/svg+xml', 'sourceDomSha256': sha(url.encode()),
                      'assetSha256': sha(b'pixel-' + url.encode())}
            paper = {'arxivId': f'{paper_id}v1',
                     'freshRewriteProvenance': {'runId': self.RUN},
                     'apiReaderArticleSha256': 'c' * 64, 'apiReaderPlanSha256': 'd' * 64,
                     'apiReaderFigures': [figure],
                     'analysisManifest': {'stages': {'apiReaderArticle': {'figuresSha256': 'e' * 64}}}}
            self.papers.append(paper)
            directory = (self.root / 'data/runtime/daily-fresh-source-runs' / self.RUN
                         / 'sources' / paper_id / 'generation-000001')
            directory.mkdir(parents=True)
            runtime = json.dumps({'structuredArtifacts': {'figures': [{
                'ordinal': ordinal, 'label': f'Figure {ordinal}:', 'caption': caption,
                'recoveryStatus': 'complete', 'sourceDomSha256': figure['sourceDomSha256'],
                'images': [{'alt': '', 'kind': 'external_url',
                            'mediaType': figure['mediaType'], 'url': url}],
            }]}}).encode()
            for name, raw in (('source.txt', b'text'), ('source.pdf', b'%PDF-1.4 test'),
                              ('source-runtime.json', runtime),
                              ('source-manifest.json', b'{}')):
                (directory / name).write_bytes(raw)
            self.issues.append({'severity': 'error', 'description':
                                f'图片 1（{url}）疑似裁切残缺：顶部边缘切穿图内元素。'})
        # 同批可能夹带非新来源论文；它们不参与裁切目标，也不应让清单生成失败。
        self.papers.append({
            'arxivId': '2610.90003v1',
            'apiReaderArticleSha256': 'c' * 64, 'apiReaderPlanSha256': 'd' * 64,
            'apiReaderFigures': [{'ordinal': 1, 'label': 'Figure 1:',
                                  'caption': 'Figure 1: Untouched legacy figure.',
                                  'url': 'https://arxiv.org/html/2610.90003v1/f1.png',
                                  'mediaType': 'image/png', 'sourceDomSha256': '1' * 64,
                                  'assetSha256': '2' * 64}],
            'analysisManifest': {'stages': {'apiReaderArticle': {'figuresSha256': 'e' * 64}}},
        })
        self.generation = {'publishedPapers': self.papers}
        self.failure = {'files': [{'issues': self.issues}]}

    def tearDown(self):
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)

    def write_inputs(self, generation=None, failure=None):
        (self.root / f'data/current/blog-generation-manifest-{self.DATE}.json').write_text(
            json.dumps(generation if generation is not None else self.generation))
        (self.root / f'data/current/blog-review-failure-{self.DATE}.json').write_text(
            json.dumps(failure if failure is not None else self.failure))

    def test_builds_one_target_per_cropped_url_with_sealed_identity(self):
        self.write_inputs()
        value = page_view_manifest_builder.build(self.DATE, root=self.root)
        self.assertEqual(value['contract'], MANIFEST_CONTRACT)
        self.assertEqual(value['runId'], self.RUN)
        self.assertEqual([(t['paperId'], t['figureOrdinal']) for t in value['targets']],
                         [('2610.90001', 2), ('2610.90002', 1)])
        self.assertEqual(value['targets'][0]['printedFigureNumber'], 2)
        self.assertEqual(value['targets'][1]['printedFigureNumber'], 1)
        self.assertEqual(set(value['targets'][0]['sourceFiles']),
                         {'source.txt', 'source.pdf', 'source-runtime.json',
                          'source-manifest.json'})
        self.assertIn('裁切残缺', value['targets'][0]['cropObservation'])


    def test_builds_pdf_crop_target_from_published_asset_observation(self):
        paper_id = '2610.90009'
        crop_sha = '9' * 64
        pdf_bytes = b'%PDF-1.4 pdf-crop'
        url = f'https://arxiv.org/pdf/{paper_id}.pdf#pd-pdf-figure-1-{crop_sha[:16]}'
        figure = {'ordinal': 1, 'label': 'Figure 1:',
                  'caption': 'Figure 1: Cropped overview of the pipeline.',
                  'url': url, 'mediaType': 'image/png',
                  'sourceDomSha256': '8' * 64, 'assetSha256': crop_sha,
                  'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        paper = {'arxivId': f'{paper_id}v1',
                 'freshRewriteProvenance': {'runId': self.RUN},
                 'apiReaderArticleSha256': 'c' * 64, 'apiReaderPlanSha256': 'd' * 64,
                 'apiReaderFigures': [figure],
                 'analysisManifest': {'stages': {'apiReaderArticle': {'figuresSha256': 'e' * 64}}}}
        directory = (self.root / 'data/runtime/daily-fresh-source-runs' / self.RUN
                     / 'sources' / paper_id / 'generation-000001')
        directory.mkdir(parents=True)
        runtime = json.dumps({'structuredArtifacts': {'figures': [{
            'ordinal': 1, 'label': 'Figure 1:',
            'caption': figure['caption'], 'recoveryStatus': 'complete',
            'sourceDomSha256': figure['sourceDomSha256'],
            'images': [{'alt': '', 'kind': 'pdf_crop', 'mediaType': 'image/png',
                        'url': url, 'cropContract': 'reader-pdf-figure-crop-v1',
                        'cropSha256': crop_sha, 'pdfSha256': sha(pdf_bytes),
                        'page': 3, 'bbox': [18.0, 32.0, 594.0, 461.0], 'dpi': 288}],
        }]}}).encode()
        for name, raw in (('source.txt', b'text'), ('source.pdf', pdf_bytes),
                          ('source-runtime.json', runtime),
                          ('source-manifest.json', b'{}')):
            (directory / name).write_bytes(raw)
        self.write_inputs(
            generation={'publishedPapers': [paper]},
            failure={'files': [{'issues': [{
                'severity': 'error',
                'description': (f'图片 1（/audio-research-portal/images/papers/{paper_id}/'
                                f'figure-1-{crop_sha[:16]}.png）疑似裁切残缺：'
                                '底部边缘切穿图内元素或图注(bot2_dark=0.095)。')}]}]})
        value = page_view_manifest_builder.build(self.DATE, root=self.root)
        target = value['targets'][0]
        self.assertEqual((target['paperId'], target['figureOrdinal']), (paper_id, 1))
        # 审查在调用 LLM 前被预检阻断时，裁切观察只写在失败记录的顶层 issues；
        # 目标仍须从同一批 issues 解析，不能因 files[].issues 为空而漏掉整页回退。
        self.write_inputs(
            generation={'publishedPapers': [paper]},
            failure={'files': [], 'issues': [{
                'severity': 'error',
                'description': (f'图片 1（/audio-research-portal/images/papers/{paper_id}/'
                                f'figure-1-{crop_sha[:16]}.png）疑似裁切残缺：'
                                '底部边缘切穿图内元素或图注(bot2_dark=0.095)。')}]})
        top_level = page_view_manifest_builder.build(self.DATE, root=self.root)
        self.assertEqual((top_level['targets'][0]['paperId'], top_level['targets'][0]['figureOrdinal']),
                         (paper_id, 1))
        self.assertEqual(top_level['targets'][0]['cropObservation'], target['cropObservation'])
        self.write_inputs(
            generation={'publishedPapers': [paper]},
            failure={'files': [{'issues': [{
                'severity': 'error',
                'description': (f'图片 1（/audio-research-portal/images/papers/{paper_id}/'
                                f'figure-1-{crop_sha[:16]}.png）疑似裁切残缺：'
                                '底部边缘切穿图内元素或图注(bot2_dark=0.095)。')}]}]})
        self.assertEqual(target['pdfCropContract'], 'reader-pdf-figure-crop-v1')
        self.assertEqual(target['pdfCropSourceSha256'], crop_sha)
        self.assertIn('/audio-research-portal/images/papers/', target['cropObservation'])
        self.assertEqual(target['sourceUrl'], url)
        # 显式 prior 的“强制整页”授权优先于自动提取的审查描述，且仅限 pdf_crop。
        forced = {**target, 'cropObservation': '强制整页：审查判定图注拦腰切断，边缘阈值未触发。'}
        rebuilt = page_view_manifest_builder.build(self.DATE, root=self.root, previous=[forced])
        self.assertEqual(rebuilt['targets'][0]['cropObservation'], forced['cropObservation'])
        self.assertEqual(rebuilt['targets'][0]['pdfCropSourceSha256'], crop_sha)
        plain_previous = {**target, 'cropObservation': '既有整页目标说明。'}
        kept = page_view_manifest_builder.build(self.DATE, root=self.root, previous=[plain_previous])
        self.assertIn('/audio-research-portal/images/papers/', kept['targets'][0]['cropObservation'])
        # 反例：封存来源不是 pdf_crop 时拒绝。
        (directory / 'source-runtime.json').write_bytes(runtime.replace(b'"pdf_crop"', b'"external_url"'))
        with self.assertRaises(ValueError):
            page_view_manifest_builder.build(self.DATE, root=self.root)

    def test_rejects_missing_review_url_and_non_crop_issues(self):
        self.write_inputs(failure={'files': [{'issues': [
            {'severity': 'error', 'description': '表文计数矛盾。'}]}]})
        with self.assertRaises(ValueError):
            page_view_manifest_builder.build(self.DATE, root=self.root)
        self.write_inputs(failure={'files': [{'issues': [{
            'severity': 'error',
            'description': '图片 1（https://arxiv.org/html/2610.99999v1/x.png）疑似裁切残缺。'}]}]})
        with self.assertRaises(ValueError):
            page_view_manifest_builder.build(self.DATE, root=self.root)


class EphemeralPayloadIntegrationTests(unittest.TestCase):
    def test_payload_and_page_replace_remote_crop_with_labelled_local_page(self):
        paper = llm_api_ephemeral_figure_fixture()
        page_png = png_bytes(cropped=False)
        proof = {'displayLabel': '原论文 PDF 第 2 页（含图 1）'}
        page_view = {'file': '/private/page-view.json', 'sha256': 'a' * 64,
                     'target': {'figureOrdinal': 1}}
        with patch.object(publish, '_publication_figure_page_view_target',
                          return_value=page_view), \
                patch.object(publish, '_reader_cropped_figure_pdf_page_asset',
                             return_value=(page_png, proof)):
            payload = publish._api_reader_payload(paper)
            self.assertEqual(len(payload['assets']), 1)
            asset = payload['assets'][0]
            self.assertEqual(asset['sha256'], sha(page_png))
            self.assertEqual(asset['sourceUrl'],
                             paper['apiReaderFigures'][0]['url'])
            self.assertIn(asset['publicUrl'] + ')', payload['renderedArticle'])
            self.assertIn('> **图片来源：** 原论文 PDF 第 2 页（含图 1）',
                          payload['renderedArticle'])
            preview = publish._index_figure_preview(
                paper, paper['apiReaderArticle'], api_reader=payload)
            self.assertIn(asset['publicUrl'], preview)
            self.assertIn('图片来源：原论文 PDF 第 2 页（含图 1）', preview)
            page, *_rest = publish.generate_paper_page(paper, '2026-11-30')
            self.assertIn(asset['publicUrl'], page)
            self.assertIn('> **图片来源：** 原论文 PDF 第 2 页（含图 1）', page)
            # 同一份 payload 重算页面绑定时，本地地址与来源说明必须一致。
            self.assertIsNone(publish._api_reader_page_binding_issue(page, paper))


class IndexPreviewTests(unittest.TestCase):
    def test_summary_preview_uses_local_full_page_and_rejects_invented_label(self):
        url = 'https://arxiv.org/html/2610.90001v1/worked-example.png'
        page_png = png_bytes(cropped=False)
        pixel_sha = sha(page_png)
        destination = f'static/images/papers/2610.90001/figure-2-{pixel_sha[:16]}.png'
        public_url = f'{publish.BASE_PATH.rstrip("/")}/images/papers/2610.90001/figure-2-{pixel_sha[:16]}.png'
        figure = {'ordinal': 2, 'url': url, 'assetSha256': sha(png_bytes())}
        paper = {'arxivId': '2610.90001v1', 'apiReaderFigures': [figure]}
        article = f'![原论文 Figure 2：示例]({url})\n'

        def asset(label):
            return {'sourceUrl': url, 'generatedBytes': page_png, 'sha256': pixel_sha,
                    'destination': destination, 'publicUrl': public_url,
                    'derivedAssetProof': {'displayLabel': label}}

        good = asset('原论文 PDF 第 3 页（含图 2）')
        api_reader = {'figures': [figure], 'assets': [good]}
        with patch.object(publish, '_publication_figure_page_view_target',
                          return_value={'target': {'figureOrdinal': 2}}), \
                patch.object(publish, '_api_reader_payload', return_value=api_reader):
            preview = publish._index_figure_preview(paper, article, api_reader=api_reader)
        self.assertIn(public_url, preview)
        self.assertIn('原论文 PDF 第 3 页（含图 2）', preview)
        self.assertIn(f']({public_url})', preview)

        bad = asset('原论文 PDF 第 3 页（含图 2；随意后缀）')
        bad_reader = {'figures': [figure], 'assets': [bad]}
        with patch.object(publish, '_publication_figure_page_view_target',
                          return_value={'target': {'figureOrdinal': 2}}), \
                patch.object(publish, '_api_reader_payload', return_value=bad_reader):
            with self.assertRaises(publish.PublishDataValidationError):
                publish._index_figure_preview(paper, article, api_reader=bad_reader)


class PageViewManifestAndPublisherTests(unittest.TestCase):
    RUN_ID = '3cddbc12-19ba-427e-8418-9721390ab5b8'

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='pd-page-view-test-')).resolve()
        self.runtime = self.root / 'runtime'
        self.runtime.mkdir()
        self.old = png_bytes()
        self.figure = {'ordinal': 2, 'label': 'Figure 2:', 'caption': CAPTION,
                       'url': 'https://arxiv.org/html/2610.90001v1/worked-example.png',
                       'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                       'assetSha256': sha(self.old)}
        self.text = b'sealed source text for the cropped figure'
        self.pdf = pdf([CAPTION])
        self.runtime_meta = json.dumps({'structuredArtifacts': {'figures': [{
            'ordinal': 2, 'label': 'Figure 2:', 'caption': CAPTION,
            'recoveryStatus': 'complete', 'sourceDomSha256': 'a' * 64,
            'images': [{'alt': '', 'kind': 'external_url', 'mediaType': 'image/png',
                        'url': self.figure['url']}],
        }]}}).encode()
        self.source_manifest = json.dumps({
            'pdf': {'responseSha256': sha(self.pdf), 'responseBytes': len(self.pdf)},
            'runtimeMetadata': {'responseSha256': sha(self.runtime_meta),
                                'responseBytes': len(self.runtime_meta)},
            'text': {'responseSha256': sha(self.text), 'responseBytes': len(self.text)},
        }).encode()
        self.run = {'batchDate': '2026-11-30', 'runId': self.RUN_ID}
        self.paper = {
            'arxivId': '2610.90001v1',
            'freshRewriteProvenance': {'runId': self.RUN_ID,
                                       'sourceManifestSha256': sha(self.source_manifest)},
            'sourceSha256': sha(self.text),
            'apiReaderArticleSha256': 'c' * 64,
            'apiReaderPlanSha256': 'd' * 64,
            'apiReaderFigures': [self.figure],
            'analysisManifest': {'stages': {'apiReaderArticle': {
                'figuresSha256': 'e' * 64}}},
        }
        self.files = {'source.txt': self.text, 'source.pdf': self.pdf,
                      'source-runtime.json': self.runtime_meta,
                      'source-manifest.json': self.source_manifest}
        self.directory = (self.root / 'runs' / self.RUN_ID / 'sources' / '2610.90001'
                          / 'generation-000001')
        self.directory.mkdir(parents=True)
        for name, raw in self.files.items():
            (self.directory / name).write_bytes(raw)
            (self.directory / name).chmod(0o600)
        run_file = self.root / 'runs' / self.RUN_ID / 'run.json'
        run_file.write_bytes(json.dumps(self.run).encode())
        run_file.chmod(0o600)
        self.target = {
            'paperId': '2610.90001', 'figureOrdinal': 2, 'printedFigureNumber': 2,
            'sourceUrl': self.figure['url'], 'sourceDomSha256': 'a' * 64,
            'mediaType': 'image/png', 'originalReaderPixelSha256': sha(self.old),
            'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
            'readerFiguresSha256': 'e' * 64, 'caption': CAPTION,
            'captionSha256': sha(CAPTION.encode()),
            'sourceFiles': {name: sha(raw) for name, raw in self.files.items()},
            'cropObservation': '图片 2 疑似裁切残缺：顶部边缘切穿图内元素(top2_dark=0.508)。',
        }
        self.manifest_value = {'contract': MANIFEST_CONTRACT, 'runId': self.RUN_ID,
                               'batchDate': '2026-11-30',
                               'authorization': 'Explicit test page view recovery',
                               'targets': [self.target]}
        self.manifest_file = self.runtime / 'page-view.json'
        self.manifest_file.write_text(json.dumps(self.manifest_value))
        self.manifest_file.chmod(0o600)
        self.env = {'PD_PUBLISH_FIGURE_PAGE_VIEW_FILE': str(self.manifest_file)}
        publish._FIGURE_PAGE_VIEW_SOURCE_BYTES.clear()

    def tearDown(self):
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)

    def test_manifest_input_parses_and_rejects_tampering(self):
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict(os.environ, self.env):
            parsed = publish._publication_figure_page_view_input()
            self.assertEqual(parsed['sha256'], sha(self.manifest_file.read_bytes()))
            relative = self.env.copy()
            relative['PD_PUBLISH_FIGURE_PAGE_VIEW_FILE'] = 'page-view.json'
            with patch.dict(os.environ, relative):
                with self.assertRaises(publish.PublishDataValidationError):
                    publish._publication_figure_page_view_input()
            duplicate = copy.deepcopy(self.manifest_value)
            duplicate['targets'].append(copy.deepcopy(self.target))
            self.manifest_file.write_text(json.dumps(duplicate))
            with self.assertRaises(publish.PublishDataValidationError):
                publish._publication_figure_page_view_input()
            for mutation in ({'contract': 'other-contract'},
                             {'targets': []},
                             {'targets': [{**self.target, 'mediaType': 'text/html'}]},
                             {'targets': [{**self.target, 'cropObservation': ''}]},
                             {'targets': [{**self.target, 'printedFigureNumber': 0}]}):
                value = {**self.manifest_value, **mutation}
                self.manifest_file.write_text(json.dumps(value))
                with self.subTest(mutation=list(mutation)), \
                        self.assertRaises(publish.PublishDataValidationError):
                    publish._publication_figure_page_view_input()

    def test_manifest_accepts_only_scoped_explicit_page_and_binding_fields(self):
        explicit = {**self.target, 'paperId': '2612.03219',
                    'explicitPdfPage': 3,
                    'explicitPdfPageReason': 'HTML/PDF 图号不唯一，按显式页和逐字图注前缀定位。'}
        region = {**explicit, 'figureRegionContract': 'reader-pdf-layout-figure-region-target-v1',
                  'figureRegionBBox': [52.0, 52.093, 559.998, 301.348]}
        binding = {**self.target, 'paperId': '2612.02712', 'figureOrdinal': 4,
                   'assetBindingRewrite': 'current-reader-asset-sha256'}
        for target in (explicit, region, binding):
            value = {**self.manifest_value, 'targets': [target]}
            self.manifest_file.write_text(json.dumps(value))
            with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                    patch.dict(os.environ, self.env):
                parsed = publish._publication_figure_page_view_input()
                self.assertEqual(parsed['value']['targets'], [target])
        for target in (
            {**explicit, 'paperId': '2610.90001'},
            {**explicit, 'explicitPdfPageReason': ''},
            {**explicit, 'explicitPdfPage': 0},
            {**region, 'figureRegionBBox': [1.0, 2.0, 3.0]},
            {**binding, 'assetBindingRewrite': 'other-mode'},
            {**binding, 'paperId': '2612.03219'},
        ):
            value = {**self.manifest_value, 'targets': [target]}
            self.manifest_file.write_text(json.dumps(value))
            with self.subTest(target=target), \
                    patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                    patch.dict(os.environ, self.env), \
                    self.assertRaises(publish.PublishDataValidationError):
                publish._publication_figure_page_view_input()

    def test_manifest_binds_appended_emg_pdf_crop_to_its_original_index(self):
        target = {
            **self.target,
            'paperId': '2612.07782',
            'figureOrdinal': 13,
            'printedFigureNumber': 1,
            'sourceUrl': 'https://arxiv.org/pdf/2612.07782.pdf#pd-pdf-figure-1-76aec473b389e8f4',
            'sourceDomSha256': 'de57a2f252ed9660b32f270190c1acf6f4d419e31717b8549ae1a770dd72a60c',
            'sourceFiles': {**self.target['sourceFiles'], 'source.pdf':
                            '168b2d729c6930bfc7d4154faa0a826bd33e880fce595db3035a32cd93307297'},
            'pdfCropContract': 'reader-pdf-figure-crop-v1',
            'pdfCropSourceSha256': '76aec473b389e8f41a962aaabe2b9cf80d638d1bbc1642e26a24811d14eed53f',
        }
        changes = (
            {'paperId': '2612.07783'},
            {'sourceUrl': target['sourceUrl'].replace('figure-1-', 'figure-0-')},
            {'sourceUrl': target['sourceUrl'].replace('76aec473b389e8f4', '0' * 16)},
            {'pdfCropContract': 'other-crop-contract'},
        )
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict(os.environ, self.env):
            self.manifest_file.write_text(json.dumps({**self.manifest_value, 'targets': [target]}))
            parsed = publish._publication_figure_page_view_input()
            self.assertEqual(parsed['value']['targets'], [target])
            for change in changes:
                value = {**self.manifest_value, 'targets': [{**target, **change}]}
                self.manifest_file.write_text(json.dumps(value))
                with self.subTest(change=list(change)), \
                        self.assertRaises(publish.PublishDataValidationError):
                    publish._publication_figure_page_view_input()
            # 完整 cropSha256、四源 SHA、当前 Reader 图序与父稿 SHA 的绑定在目标匹配层核验。
            self.manifest_file.write_text(json.dumps({**self.manifest_value, 'targets': [target]}))
            paper = {
                'arxivId': '2612.07782v1',
                'freshRewriteProvenance': {'runId': self.manifest_value['runId']},
                'apiReaderArticleSha256': target['readerArticleSha256'],
                'apiReaderPlanSha256': target['readerPlanSha256'],
                'sourceSha256': target['sourceFiles']['source.txt'],
                'analysisManifest': {'stages': {'apiReaderArticle': {
                    'figuresSha256': target['readerFiguresSha256']}}},
            }
            figure = {'ordinal': 13, 'url': target['sourceUrl'],
                      'sourceDomSha256': target['sourceDomSha256'], 'assetSha256': 'a' * 64}
            self.assertEqual(publish._publication_figure_page_view_target(paper, figure)['target'], target)
            for bad_paper in (
                {**paper, 'sourceSha256': '0' * 64},
                {**paper, 'apiReaderArticleSha256': '0' * 64},
                {**paper, 'analysisManifest': {'stages': {'apiReaderArticle': {'figuresSha256': '0' * 64}}}},
            ):
                with self.subTest(bad_paper=bad_paper), \
                        self.assertRaises(publish.PublishDataValidationError):
                    publish._publication_figure_page_view_target(bad_paper, figure)
            for bad_figure in (
                {**figure, 'ordinal': 14},
                {**figure, 'sourceDomSha256': '0' * 64},
            ):
                self.assertIsNone(publish._publication_figure_page_view_target(paper, bad_figure))

    def test_manifest_accepts_html_merged_pdf_crop_local_index_without_relaxing_parent_cas(self):
        # 2026-12-11 2612.14314：arXiv HTML 从 Figure 2 开始，PDF Figure 1 补入后排 Reader
        # 序号 7，URL 保留 PDF 局部序号 1；2612.14389 还存在 21/15/16 三者均不同的情况。
        crop_sha = '88b81b1c80eab182a4830c711986c9995c4e147d40718d3518278da6588a773a'
        for ordinal, local_index, printed, figure_label in ((7, 1, 1, 'Figure 1'), (21, 15, 16, 'Figure 16')):
            target = {
                **self.target,
                'paperId': '2612.14314',
                'figureOrdinal': ordinal,
                'printedFigureNumber': printed,
                'sourceUrl': f'https://arxiv.org/pdf/2612.14314.pdf#pd-pdf-figure-{local_index}-{crop_sha[:16]}',
                'caption': f'{figure_label}. Overview of conventional and proposed multimodal forensics.',
                'pdfCropContract': 'reader-pdf-figure-crop-v1',
                'pdfCropSourceSha256': crop_sha,
            }
            target['captionSha256'] = sha(target['caption'].encode())
            with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                    patch.dict(os.environ, self.env):
                self.manifest_file.write_text(json.dumps({**self.manifest_value, 'targets': [target]}))
                parsed = publish._publication_figure_page_view_input()
                self.assertEqual(parsed['value']['targets'], [target])
                paper = {
                    'arxivId': '2612.14314v1',
                    'freshRewriteProvenance': {'runId': self.manifest_value['runId']},
                    'apiReaderArticleSha256': target['readerArticleSha256'],
                    'apiReaderPlanSha256': target['readerPlanSha256'],
                    'sourceSha256': target['sourceFiles']['source.txt'],
                    'analysisManifest': {'stages': {'apiReaderArticle': {
                        'figuresSha256': target['readerFiguresSha256']}}},
                }
                figure = {'ordinal': ordinal, 'url': target['sourceUrl'],
                          'sourceDomSha256': target['sourceDomSha256'], 'assetSha256': 'a' * 64}
                self.assertEqual(publish._publication_figure_page_view_target(paper, figure)['target'], target)
                for bad_paper in (
                    {**paper, 'apiReaderPlanSha256': '0' * 64},
                    {**paper, 'analysisManifest': {'stages': {'apiReaderArticle': {'figuresSha256': '0' * 64}}}},
                ):
                    with self.subTest(ordinal=ordinal, bad_paper=bad_paper), \
                            self.assertRaises(publish.PublishDataValidationError):
                        publish._publication_figure_page_view_target(bad_paper, figure)
                for bad_figure in (
                    {**figure, 'ordinal': ordinal + 1},
                    {**figure, 'url': target['sourceUrl'].replace(f'figure-{local_index}-', f'figure-{local_index + 1}-')},
                    {**figure, 'sourceDomSha256': '0' * 64},
                ):
                    with self.subTest(ordinal=ordinal, bad_figure=bad_figure):
                        self.assertIsNone(publish._publication_figure_page_view_target(paper, bad_figure))

    def test_target_requires_current_reader_identity_and_exact_figure(self):
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict(os.environ, self.env):
            selected = publish._publication_figure_page_view_target(self.paper, self.figure)
            self.assertEqual(selected['target'], self.target)
            self.assertIsNone(publish._publication_figure_page_view_target(
                self.paper, {**self.figure, 'ordinal': 1}))
            with self.assertRaises(publish.PublishDataValidationError):
                publish._publication_figure_page_view_target(
                    {**self.paper, 'apiReaderArticleSha256': '9' * 64}, self.figure)
            with self.assertRaises(publish.PublishDataValidationError):
                publish._publication_figure_page_view_target(
                    {**self.paper, 'freshRewriteProvenance': {'runId': 'x'}}, self.figure)

    def test_publisher_replays_sealed_sources_and_detects_late_source_change(self):
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.object(publish, 'DAILY_FRESH_SOURCE_RUNS_DIR', self.root / 'runs'), \
                patch.object(publish, '_daily_fresh_validate_bundle'), \
                patch.object(publish, '_download_review_image',
                             return_value={'media_type': 'image/png', 'raw': self.old}), \
                patch.dict(os.environ, self.env):
            page_view = publish._publication_figure_page_view_target(self.paper, self.figure)
            pixels, proof = publish._reader_cropped_figure_pdf_page_asset(
                self.paper, self.figure, page_view)
            self.assertEqual(proof['page'], 1)
            self.assertEqual(proof['assetSha256'], sha(pixels))
            self.assertEqual(proof['pageViewManifest'],
                             {'file': str(self.manifest_file), 'sha256': sha(self.manifest_file.read_bytes())})
            # 派生后来源字节变化必须被 CAS 检查拒绝，而不是沿用旧结果。
            import reader_cropped_figure_page_asset as derived
            actual = derived.derive_page_asset

            def derive_then_drift(**kwargs):
                result = actual(**kwargs)
                (self.directory / 'source.txt').write_bytes(b'changed during derive')
                return result

            publish._FIGURE_PAGE_VIEW_SOURCE_BYTES.clear()
            with patch('reader_cropped_figure_page_asset.derive_page_asset',
                       side_effect=derive_then_drift):
                with self.assertRaisesRegex(publish.PublishDataValidationError, '原四份来源字节发生变化'):
                    publish._reader_cropped_figure_pdf_page_asset(
                        self.paper, self.figure, page_view)

    def test_publisher_accepts_vector_recorded_digest_but_binds_response(self):
        recorded = sha(b'sanitized-vector-serialization')
        figure = {**self.figure, 'url': 'https://arxiv.org/html/2610.90001v1/pipeline.svg',
                  'mediaType': 'image/svg+xml', 'assetSha256': recorded}
        runtime_meta = json.dumps({'structuredArtifacts': {'figures': [{
            'ordinal': 2, 'label': 'Figure 2:', 'caption': CAPTION,
            'recoveryStatus': 'complete', 'sourceDomSha256': 'a' * 64,
            'images': [{'alt': '', 'kind': 'external_url', 'mediaType': 'image/svg+xml',
                        'url': figure['url']}],
        }]}}).encode()
        source_manifest = json.dumps({
            'pdf': {'responseSha256': sha(self.pdf), 'responseBytes': len(self.pdf)},
            'runtimeMetadata': {'responseSha256': sha(runtime_meta),
                                'responseBytes': len(runtime_meta)},
            'text': {'responseSha256': sha(self.text), 'responseBytes': len(self.text)},
        }).encode()
        for name, raw in (('source-runtime.json', runtime_meta),
                          ('source-manifest.json', source_manifest)):
            (self.directory / name).write_bytes(raw)
            (self.directory / name).chmod(0o600)
        proof = {'runId': self.RUN_ID, 'sourceManifestSha256': sha(source_manifest)}
        paper = {**self.paper, 'freshRewriteProvenance': proof, 'apiReaderFigures': [figure]}
        target = {**self.target, 'sourceUrl': figure['url'], 'mediaType': 'image/svg+xml',
                  'originalReaderPixelSha256': recorded,
                  'sourceFiles': {name: sha(raw) for name, raw in (
                      ('source.txt', self.text), ('source.pdf', self.pdf),
                      ('source-runtime.json', runtime_meta),
                      ('source-manifest.json', source_manifest))}}
        self.manifest_file.write_text(json.dumps({
            **self.manifest_value, 'targets': [target]}))
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.object(publish, 'DAILY_FRESH_SOURCE_RUNS_DIR', self.root / 'runs'), \
                patch.object(publish, '_daily_fresh_validate_bundle'), \
                patch.object(publish, '_download_review_image',
                             return_value={'media_type': 'image/svg+xml', 'raw': SVG}), \
                patch.dict(os.environ, self.env):
            page_view = publish._publication_figure_page_view_target(paper, figure)
            _pixels, derived = publish._reader_cropped_figure_pdf_page_asset(
                paper, figure, page_view)
            self.assertEqual(derived['page'], 1)
            self.assertEqual(derived['originalReaderPixelSha256'], recorded)
            self.assertEqual(derived['sourceResponseSha256'], sha(SVG))
            self.assertFalse(derived['sourceResponseMatchesReaderPixel'])

    def test_generation_manifest_cannot_drop_page_view_input(self):
        expected_input = {'file': str(self.manifest_file),
                          'sha256': sha(self.manifest_file.read_bytes())}
        manifest = {'figurePageViewInput': expected_input, 'derivedFigureAssets': [],
                    'derivedFigureAssetsFingerprint': publish._stable_json_sha256([]),
                    'files': []}
        with patch.object(publish, '_publication_raster_recovery_input', return_value=None), \
                patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict(os.environ, self.env):
            publish._validate_derived_figure_asset_manifest(manifest, [])
            without = {k: v for k, v in manifest.items() if k != 'figurePageViewInput'}
            with self.assertRaises(publish.PublishDataValidationError):
                publish._validate_derived_figure_asset_manifest(without, [])
            with self.assertRaises(publish.PublishDataValidationError):
                publish._legacy_reader_pixel_assets({'files': []}, [])
        # 进程环境没有清单时，已保存的页面派生输入不能被静默忽略。
        with patch.object(publish, '_publication_raster_recovery_input', return_value=None), \
                patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict(os.environ, {'PD_PUBLISH_FIGURE_PAGE_VIEW_FILE': ''}):
            with self.assertRaises(publish.PublishDataValidationError):
                publish._validate_derived_figure_asset_manifest(manifest, [])

    def test_missing_target_file_is_not_a_silent_fallback(self):
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict(os.environ, self.env):
            self.manifest_file.unlink()
            with self.assertRaises(publish.PublishDataValidationError):
                publish._publication_figure_page_view_input()


if __name__ == '__main__':
    unittest.main()


class ControlledExplicitPageTests(unittest.TestCase):
    def test_28192_explicit_page_4_is_authorized_for_cropped_original(self):
        clean = png_bytes(cropped=False)
        caption = 'Figure 3: Synthetic transcription figure for explicit page 4.'
        with fitz.open() as document:
            for _ in range(3):
                document.new_page(width=612, height=792)
            page = document.new_page(width=612, height=792)
            page.draw_rect(fitz.Rect(72, 100, 540, 280), color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
            page.insert_text((72, 320), caption)
            raw_pdf = document.tobytes()
        crop_sha = sha(clean)
        url = f'https://arxiv.org/pdf/2612.28192.pdf#pd-pdf-figure-3-{crop_sha[:16]}'
        figure = {'ordinal': 3, 'label': 'Figure 3:', 'caption': caption, 'url': url,
                  'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                  'assetSha256': crop_sha, 'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        sources = {name: 'b' * 64 for name in ('source.txt', 'source.pdf',
                                               'source-runtime.json', 'source-manifest.json')}
        sources['source.pdf'] = sha(raw_pdf)
        target = {'paperId': '2612.28192', 'figureOrdinal': 3, 'printedFigureNumber': 3,
                  'sourceUrl': url, 'sourceDomSha256': figure['sourceDomSha256'],
                  'mediaType': 'image/png', 'originalReaderPixelSha256': crop_sha,
                  'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
                  'readerFiguresSha256': 'e' * 64, 'caption': caption,
                  'captionSha256': sha(caption.encode()),
                  'sourceFiles': dict(sources),
                  'cropObservation': '图像底部边缘存在裁切缺陷，按显式 PDF 第 4 页整页派生。',
                  'explicitPdfPage': 4, 'explicitPdfPageReason': '复核整页后按第 4 页派生。'}
        pixels, proof = derive_explicit_page_asset(
            paper_id='2612.28192', figure=figure, sealed_caption=caption, target=target,
            old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
            page_view_manifest={'file': '/private/page-view.json', 'sha256': 'f' * 64})
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        self.assertEqual(proof['page'], 4)
        self.assertTrue(proof['cropDiagnostic']['forcedSourcePageView'])

    def test_28904_explicit_page_3_is_authorized_for_cropped_original(self):
        clean = png_bytes(cropped=False)
        caption = 'Figure 1: Synthetic architecture figure for explicit page 3.'
        with fitz.open() as document:
            for _ in range(2):
                document.new_page(width=612, height=792)
            page = document.new_page(width=612, height=792)
            page.draw_rect(fitz.Rect(72, 100, 540, 620), color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
            page.insert_text((72, 650), caption)
            raw_pdf = document.tobytes()
        crop_sha = sha(clean)
        url = f'https://arxiv.org/pdf/2612.28904.pdf#pd-pdf-figure-1-{crop_sha[:16]}'
        figure = {'ordinal': 1, 'label': 'Figure 1:', 'caption': caption, 'url': url,
                  'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                  'assetSha256': crop_sha, 'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        sources = {name: 'b' * 64 for name in ('source.txt', 'source.pdf',
                                               'source-runtime.json', 'source-manifest.json')}
        sources['source.pdf'] = sha(raw_pdf)
        target = {'paperId': '2612.28904', 'figureOrdinal': 1, 'printedFigureNumber': 1,
                  'sourceUrl': url, 'sourceDomSha256': figure['sourceDomSha256'],
                  'mediaType': 'image/png', 'originalReaderPixelSha256': crop_sha,
                  'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
                  'readerFiguresSha256': 'e' * 64, 'caption': caption,
                  'captionSha256': sha(caption.encode()),
                  'sourceFiles': dict(sources),
                  'cropObservation': '图像底部边缘存在裁切缺陷，按显式 PDF 第 3 页整页派生。',
                  'explicitPdfPage': 3, 'explicitPdfPageReason': '复核整页后按第 3 页派生。'}
        pixels, proof = derive_explicit_page_asset(
            paper_id='2612.28904', figure=figure, sealed_caption=caption, target=target,
            old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
            page_view_manifest={'file': '/private/page-view.json', 'sha256': 'f' * 64})
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        self.assertEqual(proof['page'], 3)
        self.assertTrue(proof['cropDiagnostic']['forcedSourcePageView'])
        wrong = {**target, 'explicitPdfPage': 2}
        with self.assertRaisesRegex(ValueError, 'explicit_page|caption|figure'):
            derive_explicit_page_asset(
                paper_id='2612.28904', figure=figure, sealed_caption=caption, target=wrong,
                old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
                page_view_manifest={'file': '/private/page-view.json', 'sha256': 'f' * 64})

    def test_28948_explicit_page_2_is_authorized_for_cropped_original(self):
        clean = png_bytes(cropped=False)
        caption = 'Figure 1: Synthetic overview figure for explicit page 2.'
        with fitz.open() as document:
            document.new_page(width=612, height=792)
            target_page = document.new_page(width=612, height=792)
            target_page.draw_rect(fitz.Rect(72, 100, 540, 240), color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
            target_page.insert_text((72, 260), caption)
            document.new_page(width=612, height=792)
            raw_pdf = document.tobytes()
        crop_sha = sha(clean)
        url = f'https://arxiv.org/pdf/2612.28948.pdf#pd-pdf-figure-1-{crop_sha[:16]}'
        figure = {'ordinal': 1, 'label': 'Figure 1:', 'caption': caption, 'url': url,
                  'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                  'assetSha256': crop_sha, 'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        sources = {name: 'b' * 64 for name in ('source.txt', 'source.pdf',
                                               'source-runtime.json', 'source-manifest.json')}
        sources['source.pdf'] = sha(raw_pdf)
        target = {'paperId': '2612.28948', 'figureOrdinal': 1, 'printedFigureNumber': 1,
                  'sourceUrl': url, 'sourceDomSha256': figure['sourceDomSha256'],
                  'mediaType': 'image/png', 'originalReaderPixelSha256': crop_sha,
                  'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
                  'readerFiguresSha256': 'e' * 64, 'caption': caption,
                  'captionSha256': sha(caption.encode()),
                  'sourceFiles': dict(sources),
                  'cropObservation': '图像顶部外框和圆角存在裁切缺陷，按显式 PDF 第 2 页整页派生。',
                  'explicitPdfPage': 2, 'explicitPdfPageReason': '复核整页后按第 2 页派生。'}
        pixels, proof = derive_explicit_page_asset(
            paper_id='2612.28948', figure=figure, sealed_caption=caption, target=target,
            old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
            page_view_manifest={'file': '/private/page-view.json', 'sha256': 'f' * 64})
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        self.assertEqual(proof['page'], 2)
        self.assertTrue(proof['cropDiagnostic']['forcedSourcePageView'])
        wrong = {**target, 'explicitPdfPage': 1}
        with self.assertRaisesRegex(ValueError, 'explicit_page|caption|figure'):
            derive_explicit_page_asset(
                paper_id='2612.28948', figure=figure, sealed_caption=caption, target=wrong,
                old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
                page_view_manifest={'file': '/private/page-view.json', 'sha256': 'f' * 64})

    def test_26953_explicit_page_1_only_for_authorized_full_page(self):
        clean = png_bytes(cropped=False)
        caption = 'Figure 1: Worked example showing the complete eight-layer pipeline.'
        with fitz.open() as document:
            page = document.new_page(width=612, height=792)
            page.insert_image(fitz.Rect(120, 160, 480, 360), stream=png_bytes(cropped=True))
            page.insert_text((72, 400), caption)
            raw_pdf = document.tobytes()
        crop_sha = sha(clean)
        url = f'https://arxiv.org/pdf/2612.26953.pdf#pd-pdf-figure-1-{crop_sha[:16]}'
        figure = {'ordinal': 1, 'label': 'Figure 1:', 'caption': caption, 'url': url,
                  'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                  'assetSha256': crop_sha, 'pdfCropContract': 'reader-pdf-figure-crop-v1',
                  'pdfCropSourceSha256': crop_sha}
        sources = {name: 'b' * 64 for name in ('source.txt', 'source.pdf',
                                               'source-runtime.json', 'source-manifest.json')}
        sources['source.pdf'] = sha(raw_pdf)
        target = {'paperId': '2612.26953', 'figureOrdinal': 1, 'printedFigureNumber': 1,
                  'sourceUrl': url, 'sourceDomSha256': figure['sourceDomSha256'],
                  'mediaType': 'image/png', 'originalReaderPixelSha256': crop_sha,
                  'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
                  'readerFiguresSha256': 'e' * 64, 'caption': caption,
                  'captionSha256': sha(caption.encode()),
                  'pdfCropContract': 'reader-pdf-figure-crop-v1', 'pdfCropSourceSha256': crop_sha,
                  'sourceFiles': dict(sources), 'cropObservation': '已保存审查：页眉残留且左缘裁切残缺。',
                  'explicitPdfPage': 1, 'explicitPdfPageReason': '该页唯一包含 Figure 1 完整图注。'}
        manifest = {'file': '/private/cropped-figure-page-view.json', 'sha256': 'f' * 64}
        pixels, proof = derive_explicit_page_asset(
            paper_id='2612.26953', figure=figure, sealed_caption=caption, target=target,
            old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
            page_view_manifest=manifest)
        self.assertTrue(pixels.startswith(b'\x89PNG'))
        self.assertEqual(proof['page'], 1)
        self.assertTrue(proof['cropDiagnostic']['forcedSourcePageView'])
        self.assertEqual(proof['explicitPdfPage']['page'], 1)
        wrong = {**target, 'explicitPdfPage': 2}
        with self.assertRaisesRegex(ValueError, 'explicit_page|caption|figure'):
            derive_explicit_page_asset(
                paper_id='2612.26953', figure=figure, sealed_caption=caption, target=wrong,
                old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
                page_view_manifest=manifest)
        with self.assertRaisesRegex(ValueError, 'explicit_page_paper_not_authorized'):
            derive_explicit_page_asset(
                paper_id='2610.90001', figure={**figure, 'url': url}, sealed_caption=caption,
                target={**target, 'paperId': '2610.90001'}, old_pixels=clean,
                pdf_bytes=raw_pdf, source_files=sources, page_view_manifest=manifest)
        no_contract = {k: v for k, v in figure.items() if k != 'pdfCropContract'}
        with self.assertRaisesRegex(ValueError, 'explicit_page_original_is_not_edge_cropped'):
            derive_explicit_page_asset(
                paper_id='2612.26953', figure=no_contract, sealed_caption=caption, target=target,
                old_pixels=clean, pdf_bytes=raw_pdf, source_files=sources,
                page_view_manifest=manifest)
