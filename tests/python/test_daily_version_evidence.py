import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

scripts = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(scripts))
spec = importlib.util.spec_from_file_location("audit", scripts / "audit-daily-source-versions.py")
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)
from daily_version_evidence import declarations, verdict


class VersionTests(unittest.TestCase):
    base = "2612.10000"
    first = "arXiv:2612.10000v2 [cs.SD] 1 Dec 2026"
    xml = '<root xmlns:dc="http://purl.org/dc/elements/1.1/">{}</root>'

    def test_conflicting_xmp(self):
        for x in ('<item dc:identifier="https://arxiv.org/abs/2612.10000v1"/>',
                  '<dc:identifier>arXiv:2612.10000v1</dc:identifier>'):
            evidence = declarations(self.first, self.xml.format(x))
            self.assertEqual(verdict(self.base, self.base+"v2", self.base+"v2", evidence)[0], "conflict")

    def test_unknown_is_not_match(self):
        version = self.base + "v2"
        self.assertEqual(verdict(self.base, version, version, declarations(
            "see arXiv:2612.10000v2\nhttps://arxiv.org/html/2612.10000v2/1.png", "")), ("unknown", ["pdf"]))
        observed = declarations(self.first, "")
        self.assertEqual(verdict(self.base, self.base, self.base, observed)[0], "unknown")
        self.assertEqual(verdict(self.base, version, version, observed)[0], "match")
        self.assertEqual(verdict(self.base, version, version, observed, [self.base+"v1"])[0], "conflict")

    def test_integrity(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "source.txt"
            p.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                audit.read(p, audit.sha(b"original"))
        with self.assertRaises(ValueError):
            audit.load('{"id":"v1","id":"v2"}')
        with self.assertRaises(ValueError):
            audit.url_id("https://example.org/abs/2612.10000v1")


class BundleTests(unittest.TestCase):
    def test_pinned_and_legacy(self):
        import pymupdf
        import protocol_codec
        from daily_version_evidence import pdf_evidence, verify_bundle_version
        from daily_source_format import expected_bundles

        base = "2612.10000"
        edition = base + "v2"
        pdf_url = "https://arxiv.org/pdf/" + edition
        html = "https://arxiv.org/html/" + edition
        with pymupdf.open() as d:
            d.new_page().insert_text((60, 70), VersionTests.first)
            pdf = d.tobytes()
        contract = "daily-version-evidence"
        evidence = dict(protocol_codec.record_header(contract, contract), candidateId=edition,
                        resolvedId=edition, htmlId=edition, pdf=pdf_evidence(pdf),
                        requests=dict(html=html, htmlFinal=html, pdf=pdf_url+".pdf", pdfFinal=pdf_url))
        manifest = dict(text=dict(source="html", sourceId=edition, url=html), pdf=dict(url=pdf_url))
        verify = lambda candidate: verify_bundle_version(base, candidate, {"versionEvidence": evidence}, manifest, pdf)
        self.assertEqual(verify(edition), edition)
        with self.assertRaises(ValueError):
            verify(base + "v3")
        evidence["pdf"]["firstPage"][0]["line"] = 7
        with self.assertRaises(ValueError):
            verify(edition)
        run = {"sourceExpectations": {base: {"candidateId": edition}}}
        self.assertEqual(expected_bundles(run, [base], original=False)[base]["candidateId"], edition)
        with self.assertRaises(ValueError):
            expected_bundles(run, [base, "2612.10001"], original=False)
        with self.assertRaises(ValueError):
            expected_bundles(run, [base], original=True)


if __name__ == "__main__":
    unittest.main()
