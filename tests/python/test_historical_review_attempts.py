import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import historical_review_attempts as probe  # noqa: E402

review = probe.review


class Attempts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve() / 'publication'
        self.cp = self.root / 'semantic-review-checkpoints'
        self.shared = self.root.parent / 'shared'
        self.bundle = self.root / 'generation' / 'bundle'
        for d in (self.cp, self.shared, self.bundle):
            d.mkdir(parents=True)
        schema = review.declared_schema(review.PROTOCOL_CONTRACT, review.PROTOCOL_CONTRACT)
        body = {**review.current_header(review.PROTOCOL_CONTRACT),
                'model': 'test', 'secondaryModel': '', 'endpointSha256': 'a'*64,
                'implementationSha256': 'b'*64, 'promptSha256': 'c'*64,
                'textReview': schema['textReview'], 'imageReview': schema['imageReview'],
                'budgets': {'chunkChars': 20000, 'maxTokens': 32000, 'timeoutSeconds': 300, 'maxRetries': 5,
                            'temperature': 0.1, 'imageMaxBytes': 8*1024*1024, 'pageConcurrency': 16}}
        self.protocol = {**body, 'protocolSha256': review.stable(body)}
        self.data = '---\ntitle: 正文\n---\n图文。'.encode()
        self.page = {'path': 'test.md', 'sha256': hashlib.sha256(self.data).hexdigest()}
        (self.bundle / 'test.md').write_bytes(self.data)
        req = {**review.current_header(review.REQUEST_CONTRACT), 'files': [self.page],
               'publicationId': self.root.name, 'bundleRoot': str(self.bundle), 'semanticProtocol': self.protocol,
               'fileSetSha256': review.stable([self.page])}
        (self.root / 'semantic-review-request.json').write_text(json.dumps(req))
        self.reader = mock.Mock()
        self.reader.split_review_content.return_value = ['第一段', '第二段']
        self.reader.parse_markdown_images.return_value = [{'alt': '图', 'url': '/test.png'}]

    def replay(self):
        with mock.patch.object(review, 'load_publish_to_blog', return_value=self.reader):
            result = probe.replay(self.root, self.shared)
        self.reader._llm_review_post_chunk.assert_not_called()
        self.reader.multimodal_review_images.assert_not_called()
        return result['rows'][0]

    def record(self, unit, idx, sha, passed):
        result = {'passed': passed, 'issues': [] if passed else
                  [{'severity': 'error', 'description': '图像边缘不完整。'}]}
        review.checkpoint(self.cp, self.page['path'], unit, idx, sha, self.protocol, lambda: result,
                          shared_checkpoint_root=self.shared)

    def test_complete_image_rejection_needs_no_page_checkpoint_or_trace(self):
        for unit, idx, sha in probe.inputs(self.page, self.data, self.reader, self.protocol):
            self.record(unit, idx, sha, unit == 'text')
        row = self.replay()
        self.assertEqual(len(row['unitsPassed']), 2)
        self.assertEqual(row['missing'], [])
        self.assertEqual(row['failed'][0]['unit'], 'images')
        self.assertIsNone(row['failed'][0]['reviewEvidence'])
        original = next(self.cp.glob('*.attempt-*'))
        self.assertEqual(row['failed'][0]['fileSha256'], hashlib.sha256(original.read_bytes()).hexdigest())
        changed = json.loads(original.read_bytes())
        changed['result']['issues'][0]['description'] = '试图替换拒稿内容'
        original.write_text(json.dumps(changed))
        with self.assertRaises(ValueError):
            self.replay()

    def test_no_image_requires_no_image_unit_but_missing_text_still_blocks(self):
        self.reader.parse_markdown_images.return_value = []
        missing = self.replay()['missing']
        self.assertEqual([m[:2] for m in missing], [['text', 0], ['text', 1]])
        self.record(*missing[0], False)
        row = self.replay()
        self.assertEqual(row['missing'], [missing[1]])
        self.assertEqual(len(row['failed']), 1)

    def test_all_chunks_without_page_still_pending_and_changed_bytes_rejected(self):
        for unit, idx, sha in probe.inputs(self.page, self.data, self.reader, self.protocol):
            self.record(unit, idx, sha, True)
        self.assertEqual(self.replay()['missing'], [['page', 0, self.page['sha256']]])
        (self.bundle / 'test.md').write_bytes(self.data + b'!')
        with self.assertRaises(ValueError):
            self.replay()


if __name__ == '__main__':
    unittest.main()
