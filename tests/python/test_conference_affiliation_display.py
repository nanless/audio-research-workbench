"""用合成的跨行机构和错列反例测试显示层，不需要生产数据。"""
import copy
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from conference_affiliation_display import needs_display, project
from test_publish_conference import M as publication

STANDARD = ('North University', 'London, UK')
OTHER = ('South University', 'Paris, France')
WRAPPED = ('The University of New', 'York, Springfield', 'Springfield, USA')
PEOPLE = [('Ava Hall', STANDARD + WRAPPED), ('Brett Bell', STANDARD + OTHER),
          ('Chen Yu', WRAPPED), ('Di Chen', STANDARD), ('Elena Xu', STANDARD)]


def signed():
    return [dict(name=name, affiliations=[', '.join(lines)]) for name, lines in PEOPLE]


def fixture(people=PEOPLE, shift=0, duplicate=False, end=True):
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=650, height=800)
        for i, (name, lines) in enumerate(people):
            x, y = [(125, 105), (325, 105), (525, 105), (225, 215), (425, 215)][i]

            def put(value, line, size, dx=0):
                width = pymupdf.get_text_length(value, fontname='helv', fontsize=size)
                page.insert_text((x - width / 2 + dx, y + line * 12), value, fontsize=size, fontname='helv')

            put(name + ('*' if i == 2 else ''), 0, 12)
            for j, value in enumerate(lines, 1):
                put(value, j, 10, shift if (i, j) == (2, 2) else 0)
            if end:
                put('fixture@example.invalid', len(lines) + 1, 10)
        if duplicate:
            page.insert_text((100, 350), people[0][0], fontsize=12)
        return pdf.tobytes()


def digest(content):
    return hashlib.sha256(content).hexdigest()


class AffiliationDisplayTest(unittest.TestCase):
    def test_all_authors_and_separate_campus_address(self):
        raw = signed()
        before = copy.deepcopy(raw)
        pdf = fixture()
        view = project(raw, pdf, digest(pdf))
        self.assertEqual(raw, before)
        self.assertEqual([x['name'] for x in view], [x['name'] for x in raw])
        campus = 'The University of New York, Springfield（Springfield, USA）'
        self.assertEqual(view[0]['affiliations'], [', '.join(STANDARD), campus])
        self.assertEqual(view[1]['affiliations'], [', '.join(STANDARD), ', '.join(OTHER)])
        self.assertEqual(view[2]['affiliations'], [campus])
        self.assertEqual(view[3:], raw[3:])

    def test_unknown_layout_and_ownership_rejected(self):
        pdf = fixture()
        for wrong in (fixture(shift=35), fixture(duplicate=True), fixture(end=False),
                      fixture([PEOPLE[1], PEOPLE[0], *PEOPLE[2:]]),
                      fixture([('Ava Hall', OTHER + WRAPPED), *PEOPLE[1:]])):
            with self.assertRaises(ValueError):
                project(signed(), wrong, digest(wrong))
        with self.assertRaisesRegex(ValueError, '摘要'):
            project(signed(), pdf, 'a' * 64)
        for original in [signed()[:1], signed()[:3], signed() + [signed()[0]], list(reversed(signed()))]:
            with self.assertRaises(ValueError):
                project(original, pdf, digest(pdf))
        switched = signed()
        switched[3]['affiliations'] = switched[1]['affiliations']
        with self.assertRaises(ValueError):
            project(switched, pdf, digest(pdf))
        self.assertFalse(needs_display(signed()[3:]))

    def test_visible_section_must_match_original_and_independent_projection(self):
        raw = signed()
        pdf = fixture()
        view = project(raw, pdf, digest(pdf))
        block = '\n'.join('- ' + a['name'] + '：' + '；'.join(a['affiliations']) for a in view)
        page = '---\ntitle: Example\n---\n\n## 👥 作者与机构\n\n' + block + '\n\n## 正文\n'
        target = 'conference:demo:2026:conference-paper-id:item'
        member = {'paperId': target, 'rank': 8, 'url': '/posts/demo/'}
        summary = ('### 8. [Example](/posts/demo/)\n\n👥 **作者与机构**\n\n' + block + '\n\n📌 **核心摘要**\n')
        with tempfile.TemporaryDirectory() as folder:
            filename = Path(folder) / 'paper.pdf'
            filename.write_bytes(pdf)
            manifest = {'analysisSha256': 'a' * 64, 'completionReceiptSha256': 'b' * 64,
                        'sourceSnapshotSha256': 'c' * 64, 'authors': raw}
            proof = {**manifest, 'affiliationPdf': {'path': str(filename), 'sha256': digest(pdf)}}
            manifest['authorDisplay'] = view
            self.assertEqual(publication.validate_staged_authors(manifest, page, proof), view)
            publication.validate_aggregate_author_display({'members': [member], 'markdown': summary}, target, view)
            for bad in [summary + summary, summary.replace('New York', 'New, York'),
                        summary.replace('South University', 'North University'),
                        summary.replace('8.', '9.'), summary.replace('demo/', 'other/')]:
                with self.assertRaises(publication.ConferencePublicationError):
                    publication.validate_aggregate_author_display({'members': [member], 'markdown': bad}, target, view)
            for other in [dict(manifest, authorDisplay=raw), dict(manifest, authors=view)]:
                with self.assertRaises(publication.ConferencePublicationError):
                    publication.validate_staged_authors(other, page, proof)
            with self.assertRaises(publication.ConferencePublicationError):
                publication.validate_staged_authors(manifest, page.replace('Ava Hall', 'A. Hall'), proof)
            filename.write_bytes(pdf + b'drift')
            with self.assertRaisesRegex(ValueError, '摘要'):
                publication.validate_staged_authors(manifest, page, proof)


    def test_affiliation_module_in_publication_fingerprint(self):
        original = publication.read_bytes
        prior = publication.gate_fingerprint()
        def changed(path):
            data = original(path)
            return data + b'\\n# changed' if Path(path).name == 'conference_affiliation_display.py' else data
        with patch.object(publication, 'read_bytes', side_effect=changed):
            self.assertNotEqual(publication.gate_fingerprint(), prior)
