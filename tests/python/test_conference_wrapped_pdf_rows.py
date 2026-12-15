"""核验同一认证 PDF 线框内的多行片段。"""
from pathlib import Path
import sys
import unittest

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from conference_pdf_table_header_display import _merge_grid_lines, _wrapped_pdf_rows


class WrappedRowsTest(unittest.TestCase):
    def test_same_column_and_unique_displaced_continuation(self):
        matrix = [['Name', 'Count', 'Scope'], ['A', '7 anno-', 'Level 1'],
                  ['', 'tated', 'Level 2'], ['Level 3', '', '']]
        grid = [['Name', 'Count', 'Scope'], ['A', '7 anno-\ntated', 'Level 1\nLevel 2\nLevel 3']]
        self.assertEqual(_merge_grid_lines(matrix, grid)[1], ['A', '7 annotated', 'Level 1 Level 2 Level 3'])

    def test_duplicate_targets_changed_unit_and_orphan_are_rejected(self):
        header = ['Name', 'Count', 'Scope']
        matrix = [header, ['A', '7 Hz', '5 Hz'], ['total', '', ''], ['total', '', '']]
        for grid in ([header, ['A', '7 Hz\ntotal', '5 Hz\ntotal']],
                     [header, ['A', '7 kHz', '5 Hz\ntotal\ntotal']],
                     [header, ['A', '7 Hz', '5 Hz\ntotal']],
                     [header, ['A', '7 Hz', '5 Hz\ntotal\ntotal\ntotal']]):
            with self.subTest(grid=grid), self.assertRaises(ValueError):
                _merge_grid_lines(matrix, grid)

    def _pdf_fixture(self):
        table = {'header': ['Name', 'Score', 'Rate'],
                 'rows': [['Method', '', ''], ['', '0.42', '12 Hz'], ['(Subset)', '', '']]}
        entries = [dict(sourceRow=i, renderedRow=i, sourceColumn=j, renderedColumn=j,
                        sourceText=text, renderedText=text)
                   for i, row in enumerate([table['header'], *table['rows']]) for j, text in enumerate(row)]
        caption = 'TABLE IV PERFORMANCE'
        def pdf_bytes(pages=1, score='0.42', border=True):
            with fitz.open() as doc:
                for _ in range(pages):
                    p = doc.new_page()
                    p.insert_text((106, 70), caption, fontsize=10)
                    for x in ([40, 120, 200, 280] if border else [40, 120, 280]):
                        p.draw_line((x, 80), (x, 138))
                    for y in (80, 100, 138):
                        p.draw_line((40, y), (280, y))
                    for x, text in zip((45, 125, 205), table['header']):
                        p.insert_text((x, 94), text, fontsize=9)
                    for x, y, text in [(45, 114, 'Method'), (45, 128, '(Subset)'),
                                       (125, 120, score), (205, 120, '12 Hz')]:
                        p.insert_text((x, y), text, fontsize=9)
                return doc.tobytes()
        return table, entries, caption, pdf_bytes

    def test_pdf_rule_geometry_and_unchanged_values(self):
        table, entries, caption, pdf_bytes = self._pdf_fixture()
        binding = {'cellBindings': entries}
        rows = _wrapped_pdf_rows(pdf_bytes(), caption, table, binding)
        self.assertEqual(rows, [table['header'], ['Method (Subset)', '0.42', '12 Hz']])
        for options in ({'pages': 2}, {'score': '0.43'}, {'border': False}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                _wrapped_pdf_rows(pdf_bytes(**options), caption, table, binding)
        entries[3]['sourceColumn'] = 1
        with self.assertRaises(ValueError):
            _wrapped_pdf_rows(pdf_bytes(), caption, table, binding)

    def test_tex_projection_uses_original_coordinates_before_merging(self):
        _, entries, caption, pdf_bytes = self._pdf_fixture()
        binding = {'cellBindings': entries}
        # 原表格第 3 数据行存在合法坐标。若先合并，再跑 TeX 逐格投影，这些坐标会失效。
        import base64
        import hashlib
        import importlib.util
        import protocol_codec as protocols
        from conference_pdf_table_header_display import project_article_headers
        spec = importlib.util.spec_from_file_location(
            'conference_wrap_renderer', Path(__file__).resolve().parents[2] / 'scripts/conference-page-render.py')
        renderer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(renderer)
        publisher = renderer.load_publish_to_blog()
        raw = pdf_bytes()
        sha = lambda data: hashlib.sha256(data).hexdigest()
        header = lambda name: protocols.record_header(protocols.contract(name), name)
        original = ('| Name | Score | Rate |\n| --- | --- | --- |\n'
                    '| Method |  |  |\n|  | 0.42 | 12 Hz |\n| (Subset) |  |  |')
        record = dict(tableIndex=1, sourceTableOrdinal=4, sourceTableDomSha256=sha(original.encode()),
                      caption=caption, wrappedRows=True)
        binding.update(tableIndex=1, sourceType='artifact_table', sourceTableOrdinal=4,
                       sourceTableDomSha256=record['sourceTableDomSha256'], renderedTableSha256=sha(original.encode()))
        plan = {'tableBindings': [binding], 'sections': []}
        descriptor = dict(header('conference-pdf-source'), kind='local_pdf', pdfSha256=sha(raw), pdfBytes=len(raw))
        descriptor['descriptorSha256'] = renderer.reader_record_sha(descriptor, 'PDF')
        identity = 'conference:demo:2026:conference-paper-id:demo2026-1'
        with fitz.open(stream=raw, filetype='pdf') as doc:
            text = doc[0].get_text()
        source_sha = sha(text.encode())
        snapshot = dict(header('conference-source-snapshot-binding'), paperId=identity,
                        pdfDescriptor=descriptor, sourceBinding=dict(pdfSha256=sha(raw), textSha256=source_sha,
                        pdfDescriptorSha256=descriptor['descriptorSha256']))
        packet = dict(sourceText=text, pdfTableHeaderInput=dict(pdfSha256=sha(raw),
                      pdfBase64=base64.b64encode(raw).decode(), sourceSnapshotBinding=snapshot, tables=[record]))
        def display():
            return renderer._project_reader_display(
                original, plan, publisher, packet, renderer.PDF_VISUAL_TABLES,
                dict(paper_id=identity, sourceSha256=source_sha),
                dict(sourceSnapshotSha256=renderer.reader_record_sha(snapshot, 'snapshot')),
                dict(sourceBindingsSourceTextSha256=source_sha))
        premature = project_article_headers(original, plan, raw, [record], publisher.extract_markdown_tables)
        with self.assertRaisesRegex(publisher.PublishDataValidationError, '坐标超出表格范围'):
            publisher._project_artifact_table_cell_tex_display(premature, plan)
        self.assertEqual(display(), premature)
        self.assertIn('| Method (Subset) | 0.42 | 12 Hz |', premature)
        binding['renderedTableSha256'] = sha(b'changed')
        with self.assertRaisesRegex(ValueError, '表格已变化'):
            display()
        binding['renderedTableSha256'] = sha(original.encode())
        packet['pdfTableHeaderInput']['pdfSha256'] = sha(b'wrong')
        with self.assertRaisesRegex(ValueError, '内容指纹不一致'):
            display()


if __name__ == '__main__':
    unittest.main()
