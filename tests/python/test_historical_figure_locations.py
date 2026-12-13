"""Historical HTML figures must resolve against their own sealed PDF generation."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_publish_to_blog import publish_to_blog as pub


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


class HistoricalFigureLocations(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        daily = root / 'daily-fresh-source-runs'
        self.enterContext(patch.object(pub, 'DAILY_FRESH_SOURCE_RUNS_DIR', daily))
        aid = '2611.99999'
        run = '11111111-2222-3333-4444-555555555555'
        self.directory = root / 'fetched-arxiv-sources' / aid / 'generation-000002'
        self.daily = daily / run / 'sources' / aid / 'generation-000001'
        self.directory.mkdir(parents=True)
        caption = 'The complete signal processing architecture used in this experiment.'
        with pymupdf.open() as doc:
            doc.new_page().insert_text((40, 80), 'Figure 9: ' + caption)
            pdf = doc.tobytes()
        self.figures = [dict(ordinal=1, label='Figure 3', caption='Figure 3: ' + caption,
                             url=f'https://arxiv.org/html/{aid}v1/image.png')]
        files = {'source.txt': b'Original paper text', 'source.pdf': pdf,
                 'source-runtime.json': json.dumps({'structuredArtifacts': {'payloadSha256': 'b'*64}}).encode()}
        manifest = dict(arxivId=aid, generation=2)
        for key, name in [('text', 'source.txt'), ('runtimeMetadata', 'source-runtime.json'), ('pdf', 'source.pdf')]:
            manifest[key] = {'responseSha256': digest(files[name])}
        files['source-manifest.json'] = json.dumps(manifest).encode()
        for name, raw in files.items():
            path = self.directory / name
            path.write_bytes(raw)
            path.chmod(0o600)
        proof = dict(runId=run, sourceGeneration=2, sourceSha256=digest(files['source.txt']),
                     sourceManifestSha256=digest(files['source-manifest.json']), structuredArtifactsSha256='b'*64)
        self.paper = dict(arxivId=aid, directPaperId='arxiv:' + aid, sourceSha256=proof['sourceSha256'],
                          apiReaderFigures=self.figures, freshRewriteProvenance=proof,
                          analysisManifest=dict(freshRewriteProvenance=proof, stages={
                              'apiReaderArticle': {'evidenceSelectionVersion': 'complete-source-rows-v2'}}))

    def test_history_uses_bound_generation_even_if_daily_directory_exists(self):
        self.daily.mkdir(parents=True)
        row, = pub._daily_printed_locations(self.paper, self.figures)
        self.assertEqual((row['htmlNumber'], row['pdfNumber'], row['pdfPage']), (3, 9, 1))
        self.assertIsNone(pub._api_reader_payload_input_identity(self.paper))
        for path in self.directory.iterdir():
            with self.subTest(path=path.name):
                raw = path.read_bytes()
                path.write_bytes(raw + b' ')
                try:
                    with self.assertRaises(pub.PublishDataValidationError):
                        pub._daily_printed_locations(self.paper, self.figures)
                finally:
                    path.write_bytes(raw)

    def test_daily_does_not_borrow_history_or_allow_reverse_fallback(self):
        paper = dict(self.paper)
        del paper['directPaperId']
        with self.assertRaises(pub.PublishDataValidationError):
            pub._daily_printed_locations(paper, self.figures)
        proof = dict(paper['freshRewriteProvenance'], sourceGeneration=1)
        self.daily.mkdir(parents=True)
        for name in ('source.pdf', 'source-manifest.json'):
            path = self.daily / name
            raw = (self.directory / name).read_bytes()
            if name.endswith('.json'):
                raw = json.dumps(dict(json.loads(raw), generation=1)).encode()
                proof['sourceManifestSha256'] = digest(raw)
            path.write_bytes(raw)
            path.chmod(0o600)
        paper.update(freshRewriteProvenance=proof, analysisManifest=dict(paper['analysisManifest'], freshRewriteProvenance=proof))
        self.assertEqual(pub._daily_printed_locations(paper, self.figures)[0]['pdfNumber'], 9)
        for direct in (self.paper['directPaperId'], 'arxiv:2611.99998'):
            with self.assertRaises(pub.PublishDataValidationError):
                pub._daily_printed_locations(dict(paper, directPaperId=direct), self.figures)
