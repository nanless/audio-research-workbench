import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import verify_conference_restores as vr


class RestoreAudit(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = Path(tmp.name).resolve()
        self.inventory = d/'inventory.json'
        self.store = d/'official'
        self.restore = d/'restore'
        self.restore.mkdir()
        self.provider = 'sample-2026'
        self.base = self.store/self.provider
        (self.base/'receipts').mkdir(parents=True)
        (self.base/'metadata.json').write_text('{}')
        self.file = self.restore/'a.pdf'
        self.file.write_bytes(b'%PDF-data')
        digest = lambda b: hashlib.sha256(b).hexdigest()
        row = dict(contract='official-conference-pdf-receipt-extended',providerId=self.provider,
                   paperId='a',pdfBytes=9,pdfSha256=digest(self.file.read_bytes()),responseStatus=200,
                   metadataSha256=digest(b'{}'),pdfFile='pdfs/a.pdf')
        row['receiptSha256']=digest(json.dumps(row,sort_keys=True,separators=(',',':')).encode())
        (self.base/'receipts/a.json').write_text(json.dumps(row))
        self.rows = [['data/runtime/official-conference-acquisitions/sample-2026/pdfs/a.pdf',9,row['pdfSha256'],0,384]]
        self.inventory.write_text(json.dumps(self.rows))
        self.args = (self.inventory,self.store,self.provider)

    def test_sample_includes_both_names_of_first_duplicate(self):
        entries = {x:(i+1,x) for i,x in enumerate('abcdef')}
        entries['g']=entries['b']
        self.assertEqual(vr.sample(entries), ['a','c','f','b','g'])

    def test_bytes_and_receipts_are_distinct_checks(self):
        self.assertEqual(vr.audit(*self.args)['mode'],'receipt-only')
        self.assertEqual(vr.audit(*self.args,self.restore)['mode'],'restored-bytes')
        self.file.write_bytes(b'%PDF-datb')
        with self.assertRaises(ValueError):
            vr.audit(*self.args,self.restore)
        self.assertEqual(self.file.read_bytes(),b'%PDF-datb')

    def test_metadata_drift_aborts(self):
        (self.base/'metadata.json').write_text('[]')
        with self.assertRaises(ValueError):
            vr.audit(*self.args,self.restore)

    def test_no_originals_links_or_duplicate_names(self):
        with self.assertRaises(ValueError):
            vr.audit(*self.args,self.base)
        self.file.unlink()
        self.file.symlink_to(self.base/'metadata.json')
        with self.assertRaises(ValueError):
            vr.audit(*self.args,self.restore)
        self.inventory.write_text(json.dumps(self.rows*2))
        with self.assertRaises(ValueError):
            vr.audit(*self.args)
