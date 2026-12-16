"""Read document declarations, never infer an edition from dates or figure URLs."""
import json
import re
import sys
from xml.etree import ElementTree

BASE = r"[0-9]{4}\.[0-9]{4,5}"
VERSION = BASE + r"v[1-9][0-9]*"
DC_IDENTIFIER = "{http://purl.org/dc/elements/1.1/}identifier"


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


def pdf_evidence(binary):
    import pymupdf
    with pymupdf.open(stream=binary, filetype="pdf") as doc:
        if not doc.is_pdf or not len(doc) or doc.needs_pass:
            raise ValueError("PDF 无可读首页")
        return declarations(doc[0].get_text(), doc.get_xml_metadata() or "")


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
