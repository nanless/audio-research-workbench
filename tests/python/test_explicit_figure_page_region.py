"""显式 PDF 页/版面图区裁切与旧资产绑定重写的正反测试。"""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import fitz
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_publish_to_blog import publish_to_blog as publish
from reader_cropped_figure_page_asset import (
    EXPLICIT_PAGE_CONTRACT,
    LAYOUT_REGION_TARGET_CONTRACT,
    _apply_page_asset_binding_rewrite,
    _explicit_page_match,
    derive_explicit_page_asset,
    detect_figure_region,
    stable,
)

BUILDER_PATH = Path(__file__).resolve().parents[2] / 'scripts' / 'build-figure-page-view-manifest.py'
BUILDER_SPEC = importlib.util.spec_from_file_location('explicit_page_manifest_builder', BUILDER_PATH)
builder = importlib.util.module_from_spec(BUILDER_SPEC)
BUILDER_SPEC.loader.exec_module(builder)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def broken_edge_png():
    image = Image.new('RGB', (160, 100), 'white')
    draw = ImageDraw.Draw(image)
    draw.rectangle([0, 0, 159, 2], fill=(0, 0, 0))
    output = io.BytesIO()
    image.save(output, format='PNG')
    return output.getvalue()


def layout_pdf(caption='Figure 2: Complete synthetic layout caption for the target figure.',
               *, two_clusters=False, caption_page=1):
    with fitz.open() as document:
        page = document.new_page(width=612, height=792)
        page.insert_text((72, 40), 'Paper header not part of the figure')
        if two_clusters:
            # Two same-column panels separated by a gap larger than the merge
            # tolerance: each is a plausible figure for the same caption.
            page.draw_rect(fitz.Rect(72, 100, 540, 180), color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
            page.draw_rect(fitz.Rect(72, 205, 540, 285), color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
        else:
            for index in range(3):
                page.draw_rect(fitz.Rect(72 + index * 150, 100, 200 + index * 150, 280),
                               color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
        page.insert_textbox(fitz.Rect(72, 315, 540, 400), caption, fontsize=10)
        page.insert_text((300, 760), str(caption_page))
        if caption_page != 1:
            document.new_page(width=612, height=792)
        return document.tobytes()


CAPTION = 'Figure 1: Overview of the synthetic target pipeline.'
PRINTED_CAPTION = 'Figure 2: Overview of the synthetic target pipeline.'


def target_and_sources(pdf_bytes, *, page=1, bbox=None):
    old = broken_edge_png()
    figure = {
        'ordinal': 1, 'label': 'Figure 1:', 'caption': CAPTION,
        'url': 'https://arxiv.org/html/2612.03219v1/pipeline.png',
        'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
        'assetSha256': sha(old),
    }
    files = {name: sha(raw) for name, raw in (
        ('source.txt', b'txt'), ('source.pdf', pdf_bytes),
        ('source-runtime.json', b'{}'), ('source-manifest.json', b'{}'))}
    target = {
        'paperId': '2612.03219', 'figureOrdinal': 1, 'printedFigureNumber': 1,
        'sourceUrl': figure['url'], 'sourceDomSha256': figure['sourceDomSha256'],
        'mediaType': 'image/png', 'originalReaderPixelSha256': sha(old),
        'readerArticleSha256': 'c' * 64, 'readerPlanSha256': 'd' * 64,
        'readerFiguresSha256': 'e' * 64, 'caption': CAPTION,
        'captionSha256': sha(CAPTION.encode()), 'sourceFiles': files,
        'cropObservation': '图片 1（' + figure['url'] + '）疑似裁切残缺：顶部边缘切穿图内元素。',
        'explicitPdfPage': page,
        'explicitPdfPageReason': 'HTML/PDF 图号不唯一，按显式页和逐字图注前缀定位。',
    }
    if bbox is not None:
        target['figureRegionContract'] = LAYOUT_REGION_TARGET_CONTRACT
        target['figureRegionBBox'] = bbox
    return figure, target, old, files


class LayoutRegionDetectionTests(unittest.TestCase):
    def test_region_includes_figure_and_caption_but_not_header_or_page_number(self):
        pdf_bytes = layout_pdf(PRINTED_CAPTION)
        with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
            match = _explicit_page_match(document, CAPTION, 1, 'Figure 1:')
            region = detect_figure_region(document, 1, CAPTION, match=match)
        self.assertEqual(region['candidateCount'], 1)
        self.assertEqual(region['pdfPrintedFigureNumber'], 2)
        self.assertEqual(region['htmlPrintedFigureNumber'], 1)
        bbox = region['bbox']
        self.assertLess(bbox[1], 100)          # includes figure top
        self.assertGreater(bbox[3], 315)       # includes caption
        self.assertLess(bbox[3], 740)          # excludes footer/page number
        self.assertGreater(bbox[0], 50)
        self.assertLess(bbox[2], 560)
        self.assertNotIn('Paper header', str(region))

    def test_two_separated_figure_clusters_are_rejected(self):
        pdf_bytes = layout_pdf(PRINTED_CAPTION, two_clusters=True)
        with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
            match = _explicit_page_match(document, CAPTION, 1, 'Figure 1:')
            with self.assertRaisesRegex(ValueError, 'layout_figure_region_not_unique'):
                detect_figure_region(document, 1, CAPTION, match=match)

    def test_explicit_page_requires_caption_prefix_and_page_number(self):
        pdf_bytes = layout_pdf(PRINTED_CAPTION)
        with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
            match = _explicit_page_match(document, CAPTION, 1, 'Figure 1:')
            self.assertEqual(match['page'], 1)
            with self.assertRaisesRegex(ValueError, 'out_of_range'):
                _explicit_page_match(document, CAPTION, 9, 'Figure 1:')
        wrong = layout_pdf('Figure 2: A completely different synthetic caption for another figure.')
        with fitz.open(stream=wrong, filetype='pdf') as document:
            with self.assertRaisesRegex(ValueError, 'caption_prefix_not_found'):
                _explicit_page_match(document, CAPTION, 1, 'Figure 1:')


class ExplicitPageDerivationTests(unittest.TestCase):
    def derive(self, **changes):
        pdf_bytes = changes.pop('pdf_bytes', layout_pdf(PRINTED_CAPTION))
        figure, target, old, files = target_and_sources(pdf_bytes, **changes)
        return derive_explicit_page_asset(
            paper_id='2612.03219', figure=figure, sealed_caption=CAPTION,
            target=target, old_pixels=old, pdf_bytes=pdf_bytes, source_files=files,
            page_view_manifest={'file': '/private/page-view.json', 'sha256': 'f' * 64},
        )

    def test_full_page_and_region_crop_proofs_bind_page_bbox_sources_and_pixels(self):
        pdf_bytes = layout_pdf(PRINTED_CAPTION)
        with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
            region = detect_figure_region(
                document, 1, CAPTION,
                match=_explicit_page_match(document, CAPTION, 1, 'Figure 1:'))
        pixels, proof = self.derive(pdf_bytes=pdf_bytes)
        self.assertEqual(proof['contract'], EXPLICIT_PAGE_CONTRACT)
        self.assertEqual(proof['renderMode'], 'full-page')
        self.assertEqual(proof['page'], 1)
        self.assertEqual(proof['explicitPdfPage']['pdfPrintedFigureNumber'], 2)
        self.assertTrue(proof['explicitPdfPage']['printedNumberMismatch'])
        self.assertEqual(proof['layoutFigureRegion']['bbox'], region['bbox'])
        self.assertEqual(proof['assetSha256'], sha(pixels))
        self.assertEqual(proof['sourceFiles'], target_and_sources(pdf_bytes)[3])
        self.assertEqual(proof['proofSha256'],
                         stable({k: v for k, v in proof.items() if k != 'proofSha256'}))

        cropped, crop_proof = self.derive(pdf_bytes=pdf_bytes, bbox=region['bbox'])
        self.assertEqual(crop_proof['renderMode'], 'figure-region')
        self.assertEqual(crop_proof['renderedBBox'], region['bbox'])
        self.assertEqual(crop_proof['figureRegionCrop']['bbox'], region['bbox'])
        self.assertNotEqual(sha(cropped), proof['assetSha256'])
        self.assertEqual(crop_proof['assetSha256'], sha(cropped))
        self.assertLess(crop_proof['assetWidth'], proof['assetWidth'])
        self.assertLess(crop_proof['assetHeight'], proof['assetHeight'])

    def test_wrong_page_or_bbox_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'out_of_range'):
            self.derive(page=2)
        pdf_bytes = layout_pdf(PRINTED_CAPTION)
        with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
            region = detect_figure_region(
                document, 1, CAPTION,
                match=_explicit_page_match(document, CAPTION, 1, 'Figure 1:'))
        wrong = list(region['bbox'])
        wrong[0] += 1
        with self.assertRaisesRegex(ValueError, 'bbox_changed'):
            self.derive(pdf_bytes=pdf_bytes, bbox=wrong)

    def test_binding_rewrite_records_old_and_new_paths_without_claiming_new_bytes(self):
        # Direct proof-level test: the rewrite only renames the binding path.
        base = {'paperId': '2612.02712', 'figureOrdinal': 4,
                'assetSha256': '1' * 64, 'originalReaderPixelSha256': '2' * 64,
                'sourceUrl': 'https://arxiv.org/html/2612.02712v1/fig_appendix_rae_c1.png',
                'sourceDomSha256': '3' * 64, 'proofSha256': '4' * 64}
        rewritten, binding = _apply_page_asset_binding_rewrite(
            base, {'assetBindingRewrite': 'current-reader-asset-sha256'},
            {'assetSha256': '2' * 64})
        self.assertEqual(binding['oldPath'],
                         'static/images/papers/2612.02712/figure-4-1111111111111111.png')
        self.assertEqual(binding['newPath'],
                         'static/images/papers/2612.02712/figure-4-2222222222222222.png')
        self.assertEqual(rewritten['assetSha256'], '1' * 64)
        self.assertEqual(rewritten['pageAssetBindingRewrite']['displayPixelSha256'], '1' * 64)
        self.assertEqual(rewritten['pageAssetBindingRewrite']['newPathBindingSha256'], '2' * 64)
        self.assertEqual(rewritten['proofSha256'],
                         stable({k: v for k, v in rewritten.items() if k != 'proofSha256'}))
        # 非 02712 或非当前资产 SHA 不受理。
        with self.assertRaises(ValueError):
            _apply_page_asset_binding_rewrite(
                base, {'assetBindingRewrite': 'current-reader-asset-sha256'},
                {'assetSha256': 'not-a-sha'})


class ExplicitManifestBuilderTests(unittest.TestCase):
    DATE = '2026-12-03'
    RUN = '0c3c7f7d-6da3-42a7-9ae5-e2c8726c73bc'

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='pd-explicit-build-')).resolve()
        (self.root / 'data/current').mkdir(parents=True)
        self.pdf = layout_pdf(PRINTED_CAPTION)
        url = 'https://arxiv.org/html/2612.03219v1/pipeline.png'
        figure = {'ordinal': 1, 'label': 'Figure 1:', 'caption': CAPTION, 'url': url,
                  'mediaType': 'image/png', 'sourceDomSha256': 'a' * 64,
                  'assetSha256': 'b' * 64}
        paper = {'arxivId': '2612.03219v1',
                 'freshRewriteProvenance': {'runId': self.RUN},
                 'apiReaderArticleSha256': 'c' * 64, 'apiReaderPlanSha256': 'd' * 64,
                 'apiReaderFigures': [figure],
                 'analysisManifest': {'stages': {'apiReaderArticle': {'figuresSha256': 'e' * 64}}}}
        directory = (self.root / 'data/runtime/daily-fresh-source-runs' / self.RUN
                     / 'sources' / '2612.03219' / 'generation-000001')
        directory.mkdir(parents=True)
        runtime = json.dumps({'structuredArtifacts': {'figures': [{
            'ordinal': 1, 'label': 'Figure 1:', 'caption': CAPTION,
            'recoveryStatus': 'complete', 'sourceDomSha256': figure['sourceDomSha256'],
            'images': [{'alt': '', 'kind': 'external_url', 'mediaType': 'image/png',
                        'url': url}],
        }]}}).encode()
        for name, raw in (('source.txt', b'text'), ('source.pdf', self.pdf),
                          ('source-runtime.json', runtime), ('source-manifest.json', b'{}')):
            (directory / name).write_bytes(raw)
        (self.root / f'data/current/blog-generation-manifest-{self.DATE}.json').write_text(
            json.dumps({'publishedPapers': [paper]}))
        (self.root / f'data/current/blog-review-failure-{self.DATE}.json').write_text(
            json.dumps({'files': [{'issues': [{'severity': 'error',
                'description': f'图片 1（{url}）疑似裁切残缺：顶部边缘切穿图内元素。'}]}]}))
        with fitz.open(stream=self.pdf, filetype='pdf') as document:
            self.region = detect_figure_region(
                document, 1, CAPTION,
                match=_explicit_page_match(document, CAPTION, 1, 'Figure 1:'))

    def tearDown(self):
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)

    def test_builder_writes_explicit_page_and_bbox_after_rechecking_pdf(self):
        spec = {('2612.03219', 1): {'paperId': '2612.03219', 'figureOrdinal': 1,
                                    'page': 1, 'bbox': self.region['bbox'],
                                    'reason': '显式页测试'}}
        value = builder.build(self.DATE, root=self.root, explicit_pages=spec)
        target = value['targets'][0]
        self.assertEqual(target['explicitPdfPage'], 1)
        self.assertEqual(target['explicitPdfPageReason'], '显式页测试')
        self.assertEqual(target['figureRegionContract'], LAYOUT_REGION_TARGET_CONTRACT)
        self.assertEqual(target['figureRegionBBox'], self.region['bbox'])
        wrong = {('2612.03219', 1): {**spec[('2612.03219', 1)],
                                     'bbox': [0.0, 0.0, 10.0, 10.0]}}
        with self.assertRaisesRegex(ValueError, 'bbox'):
            builder.build(self.DATE, root=self.root, explicit_pages=wrong)

    def test_explicit_page_on_pdf_crop_figure_omits_crop_fields_for_publication(self):
        generation_path = (self.root / f'data/current/blog-generation-manifest-{self.DATE}.json')
        generation = json.loads(generation_path.read_text())
        figure = generation['publishedPapers'][0]['apiReaderFigures'][0]
        figure['pdfCropContract'] = 'reader-pdf-figure-crop-v1'
        figure['pdfCropSourceSha256'] = 'f' * 64
        generation_path.write_text(json.dumps(generation))
        spec = {('2612.03219', 1): {'paperId': '2612.03219', 'figureOrdinal': 1,
                                    'page': 1, 'reason': '显式页测试'}}
        value = builder.build(self.DATE, root=self.root, explicit_pages=spec)
        target = value['targets'][0]
        self.assertEqual(target['explicitPdfPage'], 1)
        self.assertNotIn('pdfCropContract', target)
        self.assertNotIn('pdfCropSourceSha256', target)
        view_root = self.root / 'data/runtime'
        view_root.mkdir(parents=True, exist_ok=True)
        manifest = view_root / 'page-view.json'
        manifest.write_text(json.dumps(value))
        manifest.chmod(0o600)
        with patch.object(publish, 'CURRENT_DIR', self.root / 'data/current'), \
                patch.dict('os.environ', {
                    'PD_PUBLISH_FIGURE_PAGE_VIEW_FILE': str(manifest)}):
            parsed = publish._publication_figure_page_view_input()
        self.assertEqual(parsed['value']['targets'], [target])

    def test_explicit_pages_allow_reviewed_targets_but_not_unknown(self):
        spec = {
            'contract': 'daily-publication-explicit-figure-pages-v1',
            'targets': [
                {'paperId': '2612.28192', 'figureOrdinal': 3, 'page': 4,
                 'reason': '核验 PDF 第 4 页 Figure 3 底部裁切。'},
                {'paperId': '2612.27757', 'figureOrdinal': 2, 'page': 7,
                 'reason': '核验 PDF 第 7 页 Figure 3 左缘裁切。'},
                {'paperId': '2612.29415', 'figureOrdinal': 3, 'page': 9,
                 'reason': '核验 PDF 第 9 页 Figure 3 底部裁切。'},
                {'paperId': '2612.29323', 'figureOrdinal': 1, 'page': 1,
                 'reason': '核验 PDF 第 1 页 Figure 1 底部裁切。'},
                {'paperId': '2612.27501', 'figureOrdinal': 1, 'page': 4,
                 'reason': '核验 PDF 第 4 页 Figure 2 顶部裁切。'},
            ],
        }
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as handle:
            json.dump(spec, handle)
            path = handle.name
        try:
            loaded = builder.load_explicit_pages(path)
            self.assertEqual(set(loaded), {('2612.28192', 3), ('2612.27757', 2),
                                           ('2612.29415', 3), ('2612.29323', 1),
                                           ('2612.27501', 1)})
            bad = {'contract': spec['contract'], 'targets': [
                {**spec['targets'][0], 'paperId': '2612.99999'}]}
            bad_path = path + '.bad'
            with open(bad_path, 'w') as handle:
                json.dump(bad, handle)
            with self.assertRaisesRegex(ValueError, '不在允许显式页的论文清单内'):
                builder.load_explicit_pages(bad_path)
        finally:
            Path(path).unlink(missing_ok=True)
            Path(path + '.bad').unlink(missing_ok=True)


if __name__ == '__main__':
    unittest.main()


class DisplayCorrectionTests(unittest.TestCase):
    def setUp(self):
        import shutil
        self.root = Path(tempfile.mkdtemp(prefix='pd-display-correction-')).resolve()
        (self.root / 'current').mkdir(parents=True)
        (self.root / 'runtime').mkdir()
        self.manifest = self.root / 'runtime' / 'display-corrections.json'
        self.manifest.write_text(json.dumps({
            'contract': 'daily-publication-display-corrections-v1',
            'batchDate': '2026-12-03',
            'corrections': [{
                'paperId': '2612.02712',
                'oldText': '深蓝视觉行在 90.00% 至 96.00% 之间',
                'newText': '深蓝视觉行在 79.30% 至 96.00% 之间',
                'reason': '像素核对：整行实际 79.3%-96.0%。',
                'evidence': {'kind': 'review-pixel-observation'},
            }],
        }, ensure_ascii=False))
        self.manifest.chmod(0o600)
        self.paper = {'arxivId': '2612.02712v1', 'fetchBatchDate': '2026-12-03'}
        self.old = '前文。深蓝视觉行在 90.00% 至 96.00% 之间。后文。'

    def tearDown(self):
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)

    def test_exact_replacement_applies_once_and_records_hashes(self):
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict('os.environ', {
                    'PD_PUBLISH_DISPLAY_CORRECTIONS_FILE': str(self.manifest)}):
            text, proof = publish._apply_publication_display_corrections(self.old, self.paper)
        self.assertIn('79.30% 至 96.00%', text)
        self.assertNotIn('90.00% 至 96.00%', text)
        self.assertEqual(len(proof), 1)
        self.assertEqual(proof[0]['oldTextSha256'], sha('深蓝视觉行在 90.00% 至 96.00% 之间'.encode()))
        self.assertEqual(proof[0]['newTextSha256'], sha('深蓝视觉行在 79.30% 至 96.00% 之间'.encode()))
        self.assertEqual(proof[0]['manifestSha256'], sha(self.manifest.read_bytes()))

    def test_missing_or_duplicate_target_is_rejected_and_wrong_date_is_ignored(self):
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict('os.environ', {
                    'PD_PUBLISH_DISPLAY_CORRECTIONS_FILE': str(self.manifest)}):
            with self.assertRaisesRegex(publish.PublishDataValidationError, '恰好一次'):
                publish._apply_publication_display_corrections('没有目标句子。', self.paper)
            with self.assertRaisesRegex(publish.PublishDataValidationError, '恰好一次'):
                publish._apply_publication_display_corrections(self.old + self.old, self.paper)
            text, proof = publish._apply_publication_display_corrections(
                self.old, {**self.paper, 'fetchBatchDate': '2026-12-02'})
            self.assertEqual(text, self.old)
            self.assertEqual(proof, [])

    def test_table_cell_display_correction_is_validated_on_saved_reader_article(self):
        from test_publish_to_blog import llm_api_publication_fixture
        self.manifest.write_text(json.dumps({
            'contract': 'daily-publication-display-corrections-v1',
            'batchDate': '2026-12-03',
            'corrections': [{
                'paperId': '2608.30002',
                'oldText': '| Ours | 8.4 |',
                'newText': '| Ours (corrected) | 8.4 |',
                'reason': '测试表格显示修正。',
                'evidence': {'kind': 'review-table-observation'},
            }],
        }, ensure_ascii=False))
        self.manifest.chmod(0o600)
        paper = llm_api_publication_fixture()
        paper['fetchBatchDate'] = '2026-12-03'
        with patch.object(publish, 'CURRENT_DIR', self.root / 'current'), \
                patch.dict('os.environ', {
                    'PD_PUBLISH_DISPLAY_CORRECTIONS_FILE': str(self.manifest)}):
            page, _ = publish.generate_paper_page(paper, '2026-12-03')
            self.assertIn('| Ours (corrected) | 8.4 |', page)
            self.assertIsNone(publish._api_reader_page_binding_issue(page, paper))
            tampered = page.replace('| Ours (corrected) | 8.4 |', '| Ours (tampered) | 9.9 |')
            self.assertIsNotNone(publish._api_reader_page_binding_issue(tampered, paper))


if __name__ == '__main__':
    unittest.main()
