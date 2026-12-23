"""Read document declarations, never infer an edition from dates or figure URLs."""
import contextlib
import hashlib
import io
import json
import os
import re
import sys
from xml.etree import ElementTree

BASE = r"[0-9]{4}\.[0-9]{4,5}"
VERSION = BASE + r"v[1-9][0-9]*"
DC_IDENTIFIER = "{http://purl.org/dc/elements/1.1/}identifier"
OFFICIAL_VERSIONED_PDF_CONTRACT = "daily-version-evidence-official-versioned-pdf"
OFFICIAL_VERSION_EVIDENCE_CONTRACT = "official-versioned-pdf-evidence-v1"
SHA = re.compile(r"[a-f0-9]{64}")


def declarations(first_page, xmp):
    # arXiv's page stamp is a stand-alone line. Ignore inline references.
    stamp = re.compile(rf"^\s*arXiv:\s*({VERSION})(?=\s*\[|\s*$)", re.I)
    homepage = [{"id": match[1].lower(), "line": n}
                for n, line in enumerate(first_page.splitlines(), 1)
                if (match := stamp.match(line))]
    identifiers = []
    if xmp.strip():
        if "<!DOCTYPE" in xmp or "<!ENTITY" in xmp:
            raise ValueError("XMP 不允许外部声明")
        xml = ElementTree.fromstring(xmp)
        for item in xml.iter():
            values = []
            if DC_IDENTIFIER in item.attrib:
                values.append(("attribute", item.attrib[DC_IDENTIFIER]))
            if item.tag == DC_IDENTIFIER:
                values.extend(("element", v) for v in item.itertext())
            for kind, raw in values:
                match = re.fullmatch(rf"(?:https?://arxiv\.org/abs/|arxiv:)?({VERSION})", raw.strip(), re.I)
                if match:
                    identifiers.append({"id": match[1].lower(), "location": "dc:identifier/" + kind})
    return {"firstPage": homepage, "xmp": identifiers}


@contextlib.contextmanager
def _quiet_pymupdf_output():
    """别让 MuPDF 的原生诊断混进版本证据 stdout 上的 JSON。"""
    try:
        sys.stdout.flush()
    except Exception:
        pass
    try:
        saved_stdout = os.dup(1)
    except OSError:
        # Some review worker threads have no usable process stdout fd. Native
        # silencing is optional; version evidence and return values are not.
        saved_stdout = None
    redirected = False
    try:
        if saved_stdout is not None:
            try:
                # PyMuPDF 会绕过 Python 层，把 C 层诊断直接写到 fd 1。
                # 版本证据由 Node 以 stdout JSON 解析，诊断改送 stderr 才不污染结果。
                os.dup2(2, 1)
                redirected = True
            except OSError:
                pass
        with contextlib.redirect_stdout(io.StringIO()):
            yield
    finally:
        try:
            sys.stdout.flush()
        except Exception:
            pass
        if saved_stdout is not None:
            try:
                if redirected:
                    os.dup2(saved_stdout, 1)
            except OSError:
                pass
            finally:
                try:
                    os.close(saved_stdout)
                except OSError:
                    pass


def pdf_evidence(binary):
    import pymupdf
    with _quiet_pymupdf_output():
        with pymupdf.open(stream=binary, filetype="pdf") as doc:
            if not doc.is_pdf or not len(doc) or doc.needs_pass:
                raise ValueError("PDF 无可读首页")
            return declarations(doc[0].get_text(), doc.get_xml_metadata() or "")


def _validate_official_version_evidence(evidence, base, candidate_id, pdf):
    def fail(message):
        raise ValueError(message)

    keys = {"contract", "candidateId", "api", "abs", "html", "pdf", "pdfEvidence"}
    if (not isinstance(evidence, dict) or set(evidence) != keys
            or evidence.get("contract") != OFFICIAL_VERSION_EVIDENCE_CONTRACT):
        fail("官方版本化 PDF 证据字段不完整或包含未知字段")
    match = re.fullmatch(r"(\d{4}\.\d{4,5})(v[1-9][0-9]*)", str(evidence.get("candidateId") or ""))
    if not match or match.group(1) != base or evidence.get("candidateId") != candidate_id:
        fail("官方版本化 PDF 证据的候选版本与论文编号不符")

    def exact(value, expected, label):
        if not isinstance(value, dict) or set(value) != set(expected):
            fail(f"官方版本化 PDF 证据 {label} 字段不符")

    api = evidence.get("api")
    exact(api, ["url", "httpStatus", "totalResults", "entryId"], "api")
    if (api.get("url") != f"https://export.arxiv.org/api/query?id_list={base}"
            or type(api.get("httpStatus")) is not int or api["httpStatus"] != 200
            or type(api.get("totalResults")) is not int or api["totalResults"] != 1
            or api.get("entryId") != candidate_id):
        fail("arXiv API 证据不是唯一同一版本")
    abs_record = evidence.get("abs")
    exact(abs_record, ["url", "httpStatus", "metadataId", "versionedId"], "abs")
    if (abs_record.get("url") != f"https://arxiv.org/abs/{candidate_id}"
            or type(abs_record.get("httpStatus")) is not int or abs_record["httpStatus"] != 200
            or abs_record.get("metadataId") != base
            or abs_record.get("versionedId") != candidate_id):
        fail("abs 证据不是同一版本")
    html = evidence.get("html")
    exact(html, ["baseUrl", "baseHttpStatus", "versionedUrl", "versionedHttpStatus"], "html")
    if (html.get("baseUrl") != f"https://arxiv.org/html/{base}"
            or html.get("versionedUrl") != f"https://arxiv.org/html/{candidate_id}"
            or type(html.get("baseHttpStatus")) is not int or html["baseHttpStatus"] != 404
            or type(html.get("versionedHttpStatus")) is not int or html["versionedHttpStatus"] != 404):
        fail("HTML 并未同时 404")
    pdf_record = evidence.get("pdf")
    exact(pdf_record, ["baseUrl", "baseHttpStatus", "baseBytes", "baseSha256",
                       "versionedUrl", "versionedHttpStatus", "versionedBytes",
                       "versionedSha256", "bytesIdentical"], "pdf")
    if (pdf_record.get("baseUrl") != f"https://arxiv.org/pdf/{base}.pdf"
            or pdf_record.get("versionedUrl") != f"https://arxiv.org/pdf/{candidate_id}.pdf"
            or type(pdf_record.get("baseHttpStatus")) is not int or pdf_record["baseHttpStatus"] != 200
            or type(pdf_record.get("versionedHttpStatus")) is not int or pdf_record["versionedHttpStatus"] != 200
            or pdf_record.get("bytesIdentical") is not True):
        fail("base/版本化 PDF 证据不完整")
    if (type(pdf_record.get("baseBytes")) is not int or pdf_record["baseBytes"] < 5
            or type(pdf_record.get("versionedBytes")) is not int
            or pdf_record["versionedBytes"] != pdf_record["baseBytes"]
            or not SHA.fullmatch(str(pdf_record.get("baseSha256") or ""))
            or pdf_record.get("baseSha256") != pdf_record.get("versionedSha256")):
        fail("PDF 字节或 SHA 不一致")
    pdf_decl = evidence.get("pdfEvidence")
    exact(pdf_decl, ["firstPage", "xmp"], "pdfEvidence")
    if (not isinstance(pdf_decl.get("firstPage"), list) or pdf_decl["firstPage"]
            or not isinstance(pdf_decl.get("xmp"), list) or pdf_decl["xmp"]):
        fail("PDF 无版号证据不成立")
    actual = pdf_evidence(pdf)
    if (len(pdf) != pdf_record["baseBytes"]
            or hashlib.sha256(pdf).hexdigest() != pdf_record["baseSha256"]
            or actual != pdf_decl):
        fail("官方版本化 PDF 证据与封存字节不符")
    return evidence


def _verify_official_versioned_pdf(base, candidate_id, runtime, manifest, pdf):
    import protocol_codec
    evidence = runtime.get("versionEvidence")
    expected_keys = {"contract", "schemaFingerprint", "candidateId", "resolvedId",
                     "htmlId", "pdf", "requests", "officialVersionEvidence"}
    if (not isinstance(evidence, dict) or set(evidence) != expected_keys
            or not protocol_codec.is_current_header(evidence, OFFICIAL_VERSIONED_PDF_CONTRACT)
            or not re.fullmatch(BASE, base)
            or not isinstance(candidate_id, str) or not re.fullmatch(BASE + r"v[1-9][0-9]*", candidate_id)
            or evidence.get("candidateId") != candidate_id
            or evidence.get("resolvedId") != candidate_id
            or evidence.get("htmlId") is not None):
        raise ValueError("官方版本化 PDF 版本证据缺失或格式未知")
    actual = pdf_evidence(pdf)
    if evidence.get("pdf") != actual or actual.get("firstPage") or actual.get("xmp"):
        raise ValueError("与封存 PDF 重放不符")
    _validate_official_version_evidence(evidence.get("officialVersionEvidence"), base, candidate_id, pdf)
    requests = evidence.get("requests")
    if (not isinstance(requests, dict)
            or set(requests) != {"html", "htmlFinal", "pdf", "pdfFinal"}):
        raise ValueError("版本证据请求字段不完整")
    for field, url in requests.items():
        if field == "htmlFinal" and url is None:
            continue
        kind = "pdf" if field.startswith("pdf") else "html"
        suffix = ".pdf" if kind == "pdf" else "/"
        ids = [candidate_id]
        if not isinstance(url, str):
            raise ValueError("版本证据请求地址无效")
        if url not in {f"https://arxiv.org/{kind}/{i}{end}" for i in ids for end in ("", suffix)}:
            raise ValueError("版本证据请求地址指向其他论文或修订版")
    html = manifest.get("text", {}).get("source") == "html"
    if (html or manifest.get("text", {}).get("source") != "pdf"
            or requests.get("pdf") != f"https://arxiv.org/pdf/{candidate_id}.pdf"
            or requests.get("html") != f"https://arxiv.org/html/{candidate_id}"
            or requests.get("pdfFinal") != manifest.get("pdf", {}).get("url")
            or manifest.get("text", {}).get("url") != requests.get("pdfFinal")
            or manifest.get("text", {}).get("sourceId") not in (candidate_id, evidence.get("resolvedId"))):
        raise ValueError("官方版本化 PDF 正文来源或地址不符")
    return evidence["resolvedId"]


def verdict(base, candidate, page, observation, others=()):
    explicit = {row["id"] for rows in observation.values() for row in rows}
    missing = []
    for name, value in (("candidate", candidate), ("page", page)):
        if value in (None, base):
            missing.append(name)
        else:
            explicit.add(value)
    if not explicit or not any(observation.values()):
        missing.append("pdf")
    explicit.update(v for v in others if v and v != base)
    if len(explicit) > 1 or any(not re.fullmatch(re.escape(base) + r"v[1-9][0-9]*", v) for v in explicit):
        return "conflict", missing
    return ("unknown" if missing else "match"), missing


def verify_bundle_version(base, candidate_id, runtime, manifest, pdf):
    """Replay the document evidence after the caller has verified all file hashes."""
    import protocol_codec
    evidence = runtime.get("versionEvidence")
    if isinstance(evidence, dict) and evidence.get("contract") == OFFICIAL_VERSIONED_PDF_CONTRACT:
        return _verify_official_versioned_pdf(base, candidate_id, runtime, manifest, pdf)
    if (not isinstance(evidence, dict) or not protocol_codec.is_current_header(evidence, "daily-version-evidence")
            or set(evidence) != {"contract", "schemaFingerprint", "candidateId", "resolvedId", "htmlId", "pdf", "requests"}
            or "sourceVersion" in runtime or not re.fullmatch(BASE, base)):
        raise ValueError("版号凭证缺失或格式错误")
    resolved = evidence["resolvedId"]
    actual = pdf_evidence(pdf)
    if (not isinstance(resolved, str) or not re.fullmatch(re.escape(base) + r"v[1-9][0-9]*", resolved)
            or candidate_id not in (base, resolved) or evidence["candidateId"] != candidate_id
            or json.dumps(evidence["pdf"], sort_keys=True) != json.dumps(actual, sort_keys=True)
            or {v["id"] for rows in actual.values() for v in rows} != {resolved}):
        raise ValueError("PDF 与候选版本证据不符")
    requests = evidence["requests"]
    html = manifest["text"]["source"] == "html"
    if (not isinstance(requests, dict) or set(requests) != {"html", "htmlFinal", "pdf", "pdfFinal"}
            or evidence["htmlId"] != (resolved if html else None)
            or requests["pdfFinal"] != manifest["pdf"]["url"]
            or manifest["text"]["url"] != requests["htmlFinal" if html else "pdfFinal"]
            or manifest["text"]["sourceId"] not in (candidate_id, resolved)):
        raise ValueError("正式正文未绑定到已确认版号")
    for field, url in requests.items():
        if field == "htmlFinal" and url is None and not html:
            continue
        kind = "pdf" if field.startswith("pdf") else "html"
        ids = [resolved, candidate_id] if field.endswith("Final") else [candidate_id]
        suffix = ".pdf" if kind == "pdf" else "/"
        if url not in {f"https://arxiv.org/{kind}/{i}{end}" for i in ids for end in ("", suffix)}:
            raise ValueError("请求或返回地址与封存证明不符")
    return resolved


if __name__ == "__main__":
    import argparse
    from pathlib import Path
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
    parser = argparse.ArgumentParser(description="读取 PDF 首页与 XMP 的版号声明")
    parser.add_argument("--pdf", type=Path, help="已封存 PDF 的绝对路径（不传则从 stdin 读取）")
    options = parser.parse_args()
    binary = options.pdf.read_bytes() if options.pdf is not None else sys.stdin.buffer.read()
    print(json.dumps(pdf_evidence(binary), ensure_ascii=False))
