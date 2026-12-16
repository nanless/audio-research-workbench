"""只对合成的文字与图片记录验证原件复用，不使用外部模型。"""
import copy
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import historical_review_reuse as reuse


def original(kind, position=None):
    decision = str(uuid.uuid4())
    return dict(kind=kind, passed=True, origin='review', decisionEventId=decision,
                inputSha256='a'*64, resultSha256='a'*64,
                events=[dict(eventId=decision, stage='publish.text' if kind == 'text' else 'publish.figure',
                             outcome='completed')],
                evidence={'pagePosition': position} if kind == 'image' else {'originalPassed': True})


class ReuseChecks(unittest.TestCase):
    def setUp(self):
        self.text = original('text')
        self.image = original('image', 1)

    def parts(self):
        return [(reuse.trace.summary([self.text]), 'text'), (reuse.trace.summary([self.image]), 'image')]

    def test_real_decision_is_required(self):
        self.assertEqual(2, len(reuse.decisions(self.parts(), 1)))
        self.image['origin'] = 'unit-cache'
        self.assertIsNone(reuse.decisions(self.parts(), 1))

    def test_absent_unit_keeps_page_unreviewed(self):
        self.assertIsNone(reuse.decisions([(None, 'text')], 0))
        self.assertIsNone(reuse.decisions([(reuse.trace.summary([]), 'text')], 0))

    def test_wrong_last_response(self):
        self.text['events'].append(dict(self.text['events'][0], eventId=str(uuid.uuid4())))
        with self.assertRaises(ValueError):
            reuse.decisions(self.parts(), 1)

    def test_rejected_text_or_wrong_image_stage(self):
        self.text['passed'] = False
        with self.assertRaises(ValueError):
            reuse.decisions(self.parts(), 1)
        self.text['passed'] = True
        self.image['events'][0]['stage'] = 'publish.text'
        with self.assertRaises(ValueError):
            reuse.decisions(self.parts(), 1)

    def test_image_position_is_exact(self):
        for value in [True, 0, 2]:
            self.image['evidence']['pagePosition'] = value
            with self.assertRaises(ValueError):
                reuse.decisions(self.parts(), 1)

    def test_missing_or_extra_image(self):
        for count in (0, 2):
            with self.assertRaises(ValueError):
                reuse.decisions(self.parts(), count)

    def test_drifted_unit_digest(self):
        parts = self.parts()
        parts[0][0]['unitsSha256'] = 'a'*64
        with self.assertRaises(ValueError):
            reuse.decisions(parts, 1)

    def test_all_units_must_reconstruct_original_page_result(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            (root/'page.md').write_bytes(b'paper')
            page = dict(path='page.md', sha256=reuse.hashlib.sha256(b'paper').hexdigest())
            module = SimpleNamespace(parse_markdown_images=lambda content: [])
            text = reuse.trace.summary([self.text])
            result = dict(**page, textChunks=1, imageCount=0, imageReviewMode='not-required',
                          passed=True, issues=[], reviewEvidence=[text])
            result['resultSha256'] = reuse.review.stable(result)
            cell = dict(result=dict(passed=True, issues=[], reviewEvidence=text))
            def run(top, unit):
                with mock.patch.object(reuse.attempts, 'inputs', return_value=[('text', 0, 'a'*64)]), \
                     mock.patch.object(reuse, 'verified_record', side_effect=[(dict(result=top), {}), unit]):
                    return reuse.verify_page(page, root, module, root, {})
            self.assertEqual(run(result, (cell, {}))['path'], 'page.md')
            self.assertIsNone(run(result, None))
            with self.assertRaises(ValueError):
                run(dict(result, textChunks=2), (cell, {}))
            with self.assertRaises(ValueError):
                run(result, (dict(result=dict(cell['result'], issues=[{'severity':'error'}])), {}))

    def test_wrong_protocol_or_corrupted_record(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            proto = {'protocolSha256': 'a'*64}
            file = reuse.review.shared_checkpoint_path(root, 'page.md', 'b'*64, proto)
            file.parent.mkdir()
            doc = dict(unit='page', index=0, protocol=proto, checkpointSha256='a'*64,
                       result=dict(passed=True), sharedCacheKey=file.stem)
            with mock.patch.object(reuse.attempts, 'checkpoint_record', return_value='a'*64):
                for patch in [dict(sharedCacheKey='wrong'), dict(protocol={}), dict(result=dict(passed=False)),
                              dict(index=True), dict(checkpointSha256='b'*64)]:
                    changed = copy.deepcopy(doc)
                    changed.update(patch)
                    file.write_text(json.dumps(changed))
                    with self.assertRaises(ValueError):
                        reuse.verified_record(root,'page.md','page',0,'b'*64,proto)


if __name__ == '__main__':
    unittest.main()
