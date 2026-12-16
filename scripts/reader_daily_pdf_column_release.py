"""Verify an explicit two-line author release split by the opposite PDF column."""
import base64
import hashlib
import json
import os
import re
import stat
import sys

import fitz

LEAD = "Our code and models are available at"


def normalized(text):
    return " ".join(text.split())


def visible(page, line):
    # Do not accept hidden OCR overlays or a separate invisible resource statement.
    box = fitz.Rect(line["bbox"])
    trace = page.get_texttrace()
    spans = [s for s in trace if fitz.Rect(s["bbox"]).intersects(box)]
    if any(s.get("type") != 0 or s.get("opacity", 0) != 1 for s in spans):
        return False
    glyphs = "".join(chr(c[0]) for s in spans for c in s["chars"]
                     if fitz.Rect(c[3]).get_area() > 0
                     and (fitz.Rect(c[3]) & box).get_area() >= .6 * fitz.Rect(c[3]).get_area())
    return "".join(glyphs.split()) == "".join(line["text"].split())


def project(raw, url):
    if not re.fullmatch(r"https://github\.com/[\w-]+/[\w.-]+", url, flags=re.ASCII):
        return None
    with fitz.open(stream=raw, filetype="pdf") as doc:
        if doc.needs_pass or not 1 <= len(doc) <= 500:
            return None
        lines = []
        for page in doc:
            if page.rotation:
                return None
            for block in page.get_text("dict", flags=fitz.TEXTFLAGS_DICT & ~fitz.TEXT_PRESERVE_IMAGES)["blocks"]:
                for i, line in enumerate(block.get("lines", [])):
                    text = normalized("".join(span["text"] for span in line["spans"]))
                    lines.append(dict(page=page.number + 1, block=block["number"], line=i, text=text,
                                      bbox=list(line["bbox"]), direction=list(line["dir"])))
        full = " ".join(line["text"] for line in lines)
        candidates = [i for i, line in enumerate(lines) if line["text"] == LEAD]
        targets = [i for i, line in enumerate(lines) if line["text"] == url + "."]
        if (len(candidates) != 1 or len(targets) != 1 or full.count(url) != 1 or
                full.count(LEAD) != 1 or targets[0] != candidates[0] + 1):
            return None
        index = candidates[0]
        if index < 1 or index + 2 >= len(lines):
            return None
        prior, lead, target, after = lines[index-1:index+3]
        page = doc[0]
        middle = page.rect.width / 2
        if (not all(s["page"] == 1 and s["direction"] == [1, 0] for s in (prior, lead, target, after))
                or len({s["block"] for s in (prior, lead, target)}) != 1
                or not all(0 <= s["bbox"][0] < s["bbox"][2] < middle for s in (prior, lead, target, after))
                or not prior["text"].endswith(".") or not after["text"].startswith("Index Terms")
                or not (0 < target["bbox"][1] - lead["bbox"][3] < 6)
                or not (abs(prior["bbox"][1] - lead["bbox"][1]) <= 1
                        and prior["bbox"][2] < lead["bbox"][0])
                or not visible(page, lead) or not visible(page, target)):
            return None
        # Account for each text item on the same row, including the foreign citation.
        foreign = []
        for role in (lead, target):
            right = [s for s in lines if s["page"] == 1 and s["bbox"][0] > middle
                     and abs(s["bbox"][1] - role["bbox"][1]) <= 1]
            if len(right) != 1 or right[0]["direction"] != [1, 0]:
                return None
            foreign.extend(right)
        for s in lines:
            if (s["page"] != 1 or s in [prior, lead, target, *foreign] or
                    s["bbox"][2] < min(target["bbox"][0], prior["bbox"][0])):
                continue
            if s["bbox"][3] > lead["bbox"][1] and s["bbox"][1] < target["bbox"][3]:
                return None
        if re.search(r"\b(?:unavailable|retract(?:ed)?|withdrawn|revoked|not released|not available|"
                     r"available upon request|no longer available|will be released)\b", full, re.I):
            return None
        return dict(backend=fitz.VersionBind, pageCount=len(doc), width=page.rect.width, pageNumber=1,
                    prior=prior, lead=lead, target=target, after=after, opposite=foreign,
                    textSha256=hashlib.sha256(full.encode()).hexdigest())


def main():
    from runtime_guard import require_external_runtime
    require_external_runtime("reader-daily-pdf-column-release")
    if len(sys.argv) != 2 or not sys.argv[1].isdigit() or int(sys.argv[1]) < 3:
        raise ValueError("private descriptor required")
    fd = int(sys.argv[1])
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_nlink != 1 or
            info.st_uid != os.getuid() or not 2 <= info.st_size <= 96 * 1024 * 1024):
        raise ValueError("private bounded descriptor required")
    packet = json.loads(os.read(fd, info.st_size))
    if set(packet) != {"pdfBase64", "pdfSha256", "url"}:
        raise ValueError("invalid descriptor fields")
    raw = base64.b64decode(packet["pdfBase64"], validate=True)
    if hashlib.sha256(raw).hexdigest() != packet["pdfSha256"]:
        raise ValueError("PDF digest differs")
    fitz.TOOLS.mupdf_display_errors(False)
    fitz.TOOLS.mupdf_display_warnings(False)
    print(json.dumps(dict(pdfSha256=packet["pdfSha256"], projection=project(raw, packet["url"]))))


if __name__ == "__main__":
    main()
