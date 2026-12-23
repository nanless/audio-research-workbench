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

    def test_mupdf_native_warnings_do_not_pollute_stdout_json(self):
        import json
        import subprocess
        code = ("import json, os, sys\n"
                f"sys.path.insert(0, {str(scripts)!r})\n"
                "from daily_version_evidence import _quiet_pymupdf_output\n"
                "with _quiet_pymupdf_output():\n"
                "    os.write(1, b\"MuPDF error: syntax error: unknown keyword: 'minorversion'\\n\")\n"
                "print(json.dumps({'ok': True}))\n")
        result = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), {"ok": True})
        self.assertNotIn("MuPDF", result.stdout)
        self.assertIn("MuPDF error", result.stderr)

    def test_quiet_output_degrades_safely_when_fd1_cannot_be_duplicated_or_redirected(self):
        import errno
        import io
        from contextlib import redirect_stdout
        from unittest.mock import patch
        from daily_version_evidence import _quiet_pymupdf_output
        output = io.StringIO()
        with redirect_stdout(output):
            with patch('daily_version_evidence.os.dup', side_effect=OSError(errno.EBADF, 'Bad file descriptor')):
                with _quiet_pymupdf_output():
                    print('inside')
            print('after')
        self.assertEqual(output.getvalue(), 'after\n')
        with redirect_stdout(output):
            with patch('daily_version_evidence.os.dup', return_value=987654), \
                    patch('daily_version_evidence.os.dup2', side_effect=OSError(errno.EBADF, 'Bad file descriptor')), \
                    patch('daily_version_evidence.os.close') as closed:
                with _quiet_pymupdf_output():
                    print('inside')
                closed.assert_called_once_with(987654)
            print('after')
        self.assertEqual(output.getvalue(), 'after\nafter\n')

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

    def test_official_versioned_pdf_without_document_stamp(self):
        import hashlib
        import pymupdf
        import protocol_codec
        from daily_version_evidence import pdf_evidence, verify_bundle_version

        base = "2612.90001"
        candidate = base + "v1"
        with pymupdf.open() as d:
            d.new_page().insert_text((60, 70), "plain figure page")
            pdf = d.tobytes()
        digest = hashlib.sha256(pdf).hexdigest()
        official = {
            "contract": "official-versioned-pdf-evidence-v1",
            "candidateId": candidate,
            "api": {"url": f"https://export.arxiv.org/api/query?id_list={base}",
                    "httpStatus": 200, "totalResults": 1, "entryId": candidate},
            "abs": {"url": f"https://arxiv.org/abs/{candidate}",
                    "httpStatus": 200, "metadataId": base, "versionedId": candidate},
            "html": {"baseUrl": f"https://arxiv.org/html/{base}", "baseHttpStatus": 404,
                     "versionedUrl": f"https://arxiv.org/html/{candidate}", "versionedHttpStatus": 404},
            "pdf": {"baseUrl": f"https://arxiv.org/pdf/{base}.pdf", "baseHttpStatus": 200,
                    "baseBytes": len(pdf), "baseSha256": digest,
                    "versionedUrl": f"https://arxiv.org/pdf/{candidate}.pdf", "versionedHttpStatus": 200,
                    "versionedBytes": len(pdf), "versionedSha256": digest, "bytesIdentical": True},
            "pdfEvidence": {"firstPage": [], "xmp": []},
        }
        evidence = protocol_codec.record("daily-version-evidence-official-versioned-pdf", {
            "candidateId": candidate,
            "resolvedId": candidate,
            "htmlId": None,
            "pdf": pdf_evidence(pdf),
            "requests": {"html": f"https://arxiv.org/html/{candidate}", "htmlFinal": None,
                         "pdf": f"https://arxiv.org/pdf/{candidate}.pdf",
                         "pdfFinal": f"https://arxiv.org/pdf/{candidate}.pdf"},
            "officialVersionEvidence": official,
        })
        manifest = {"text": {"source": "pdf", "sourceId": candidate,
                             "url": f"https://arxiv.org/pdf/{candidate}.pdf"},
                    "pdf": {"url": f"https://arxiv.org/pdf/{candidate}.pdf"}}
        verify = lambda runtime, raw: verify_bundle_version(base, candidate, runtime, manifest, raw)
        self.assertEqual(verify({"versionEvidence": evidence}, pdf), candidate)
        with self.assertRaises(ValueError):
            verify({"versionEvidence": evidence}, pdf + b"x")
        tampered = dict(evidence)
        tampered["requests"] = dict(evidence["requests"], pdfFinal=f"https://arxiv.org/pdf/{base}v2.pdf")
        with self.assertRaises(ValueError):
            verify({"versionEvidence": tampered}, pdf)
        tampered = dict(evidence)
        tampered["officialVersionEvidence"] = dict(official, candidateId=base + "v2")
        with self.assertRaises(ValueError):
            verify({"versionEvidence": tampered}, pdf)


if __name__ == "__main__":
    unittest.main()
