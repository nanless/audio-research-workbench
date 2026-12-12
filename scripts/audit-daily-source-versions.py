"""Offline audit of a daily release. Read only the explicitly selected data and Git objects."""
import argparse
import collections
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import UUID

from daily_version_evidence import BASE, pdf_evidence, verdict, verify_bundle_version


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def unique(items):
    result = {}
    for name, value in items:
        require(name not in result, f"重复键 {name}")
        result[name] = value
    return result


def load(data):
    return json.loads(data, object_pairs_hook=unique)


def read(path, expected=None):
    require(not path.is_symlink() and path.is_file(), f"缺少普通文件 {path}")
    data = path.read_bytes()
    require(expected is None or sha(data) == expected, f"摘要不符 {path}")
    return data


def base_id(value):
    require(re.fullmatch(BASE + r"(?:v[1-9][0-9]*)?", value), "编号无效")
    return value.partition("v")[0]


def indexed(rows):
    return unique((base_id(p["arxivId"]), p) for p in rows)


def git_files(repo, oid, paths):
    require(re.fullmatch("[a-f0-9]{40}", oid), "发布提交无效")
    names = list(paths)
    require(all(re.fullmatch(r"(?:content/posts|static/client/papers)/[^\r\n:]+", n)
                and ".." not in Path(n).parts for n in names), "发布路径无效")
    # Disable partial-clone lazy fetching. Never read the current working copy.
    result = subprocess.run(["git", "--no-replace-objects", "-C", str(repo), "cat-file", "--batch"],
                            input="".join(f"{oid}:{n}\n" for n in names).encode(),
                            env={"PATH": os.environ["PATH"], "GIT_NO_LAZY_FETCH": "1",
                                 "GIT_ALLOW_PROTOCOL": "", "GIT_TERMINAL_PROMPT": "0"},
                            check=True, capture_output=True, timeout=90)
    offset = 0
    for name in names:
        end = result.stdout.index(b"\n", offset)
        header = result.stdout[offset:end].split()
        require(len(header) == 3 and header[1] == b"blob", f"缺发布对象 {name}")
        offset = end + 1
        data = result.stdout[offset:offset + int(header[2])]
        offset += len(data) + 1
        require(sha(data) == paths[name], f"发布文件不符 {name}")
        yield name, data.decode("utf-8")


def page_fields(text):
    header = text.split("\n---\n", 1)[0]
    return unique((k, json.loads(v)) for k, v in re.findall(
        r"^paper_digest_arxiv_(id|version|versioned_id|abs_url|pdf_url): (.+)$", header, re.M))


def sidecar_ids(name, data):
    if name.endswith(".json"):
        obj = load(data)
        ids = [obj["arxivVersionedId"] or obj["arxivId"], obj["arxivId"]]
        if name == "citation.json":
            ids.append(obj["id"])
        urls = [obj["absUrl"], obj["pdfUrl"]]
    elif name.endswith(".bib"):
        ids = [re.search(r"(?m)^\s*eprint\s*=\s*\{([^}]+)\}", data)[1]]
        urls = [re.search(r"(?m)^\s*url\s*=\s*\{([^}]+)\}", data)[1]]
    else:
        ids = [re.search(r"(?m)^ID  - (\S+)", data)[1]]
        urls = [re.search(r"(?m)^" + field + r"  - (\S+)", data)[1] for field in ("UR", "L1")]
    return ids + [url_id(u) for u in urls]


def url_id(value):
    match = re.fullmatch(rf"https://arxiv\.org/(?:abs|pdf|html)/({BASE}(?:v[1-9][0-9]*)?)(?:\.pdf)?", value)
    require(match, "原文地址无效")
    return match[1]


def bundle(directory, paper, ref):
    base = base_id(paper["arxivId"])
    proof = paper["freshRewriteProvenance"]
    require(proof == paper["analysisManifest"]["freshRewriteProvenance"]
            and all(proof[k] == ref[k] for k in ("sourceGeneration", "runId")), "来源证明不符")
    folder = directory / "sources" / base / f"generation-{ref['sourceGeneration']:06d}"
    manifest = load(read(folder / "source-manifest.json", proof["sourceManifestSha256"]))
    require(manifest["arxivId"] == base and manifest["generation"] == ref["sourceGeneration"]
            and manifest["paperId"] == "arxiv:" + base, "清单身份不符")
    files = {}
    for k, name in (("pdf", "source.pdf"), ("text", "source.txt"), ("runtimeMetadata", "source-runtime.json")):
        item = manifest[k]
        require(item["filename"] == name, "文件名不符")
        files[k] = read(folder / name, item["responseSha256"])
        require(len(files[k]) == item["responseBytes"], "来源长度不符")
    runtime = load(files["runtimeMetadata"])
    require(runtime["textSha256"] == manifest["text"]["responseSha256"], "正文摘要不符")
    return manifest, runtime, pdf_evidence(files["pdf"])


def audit(data, portal, date):
    require(datetime.date.fromisoformat(date).isoformat() == date, "日期无效")
    current = data / "current"
    archive = data / "archive" / date
    folder = archive if (archive / "deep-analysis-result.json").exists() else current
    def record(name):
        return load(read(folder / (name + ".json")))
    raw, selected, analysis = map(record, ("raw-candidates", "filtered-papers", "deep-analysis-result"))
    ref = analysis["dailyFreshSourceRun"]
    directory = data / "runtime/daily-fresh-source-runs" / str(UUID(ref["runId"]))
    plan = load(read(directory / "run.json", ref["runManifestSha256"]))
    require(all(obj["batchDate"] == date and obj["batchId"] == ref["batchId"]
                for obj in [raw, selected, analysis, ref, plan]), "批次不符")
    require(plan["runId"] == ref["runId"] and plan["sourceSetSha256"] == ref["sourceSetSha256"]
            and ref["sourceGeneration"] == 1, "运行身份不符")
    receipt = load(read(current / f"blog-review-receipt-{date}.json"))
    oid = receipt["publicationCommit"]
    generation = load(read(current / f"blog-generation-manifest-{date}.json", receipt["generationManifestSha256"]))
    require(receipt["remoteVerifiedOid"] == oid and generation["date"] == receipt["date"] == date, "发布证明不符")
    candidates, kept, papers, published = map(indexed, (raw["papers"], selected["papers"], analysis["papers"], generation["publishedPapers"]))
    require(sorted(kept) == plan["paperIds"] and papers.keys() == published.keys() and papers.keys() <= kept.keys() <= candidates.keys(), "集合不符")
    def hashes(obj):
        return unique((f["path"], f["sha256"]) for f in obj["files"]
                      if not f.get("deleted") and f["path"].startswith(("content/posts/", "static/client/papers/")))
    paths = hashes(generation)
    require(paths == hashes(receipt), "生成及审查文件集合不同")
    blobs = dict(git_files(portal, oid, paths))
    pages = unique((fields["id"], (name, fields)) for name, text in blobs.items()
                   if name.startswith("content/posts/") and "id" in (fields := page_fields(text)))
    require(pages.keys() == papers.keys(), "独立页集合不符")
    for base, paper in papers.items():
        row = dict(date=date, batchId=ref["batchId"], runId=ref["runId"], generation=1, baseId=base, commit=oid)
        try:
            manifest, runtime, pdf = bundle(directory, paper, ref)
            candidate = candidates[base]["arxivId"]
            expected = plan["sourceExpectations"][base].get("candidateId")
            if expected is not None or "versionEvidence" in runtime:
                require(expected == candidate, "原候选与运行版本不符")
                verify_bundle_version(base, expected, runtime, manifest,
                                      read(directory / "sources" / base / "generation-000001/source.pdf",
                                           manifest["pdf"]["responseSha256"]))
            name, fields = pages[base]
            page = fields["versioned_id"] or base
            declared = [base + ("v" + str(fields["version"]) if fields["version"] else ""),
                        url_id(fields["abs_url"]), url_id(fields["pdf_url"])]
            prefix = f"static/client/papers/{date}/{base.replace('.', '-')}/"
            sidecars = {k: sidecar_ids(k, blobs[prefix + k]) for k in
                        ("citation.json", "citation.bib", "citation.ris", "rethink-context.json")}
            for k, ids in sidecars.items():
                declared.extend(ids[:1] + ids[2:] if k.endswith(".json") else ids)
                require(all(base_id(i) == base for i in ids), f"附件基础号错误 {k}")
            status, missing = verdict(base, candidate, page, pdf, declared)
            if any(i != page for i in declared) or any(v[base]["arxivId"] != candidate for v in [kept, published, papers]):
                status = "conflict"
            row.update(status=status, missing=missing, candidate=candidate, pageId=page, page=name, pdf=pdf,
                       sidecars=sidecars, source=manifest["text"]["source"],
                       urls={k: manifest[k]["url"] for k in ("pdf", "text")},
                       requests=runtime.get("versionEvidence", {}).get("requests"),
                       htmlDeclaration=runtime.get("versionEvidence", {}).get("htmlId"),
                       htmlStatus=("match" if runtime.get("versionEvidence", {}).get("htmlId") else
                                   "unknown" if manifest["text"]["source"] == "html" else "notApplicable"))
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, IndexError) as error:
            row.update(status="integrityFailure", error=str(error))
        yield row


def main():
    parser = argparse.ArgumentParser(description="只读核对本地封存和对应发布提交，每篇输出一行 JSON")
    parser.add_argument("--data", required=True, type=Path)
    parser.add_argument("--portal", required=True, type=Path)
    parser.add_argument("--date", action="append", required=True)
    args = parser.parse_args()
    counts = collections.Counter()
    for date in dict.fromkeys(args.date):
        try:
            for row in audit(args.data, args.portal, date):
                print(json.dumps(row, ensure_ascii=False))
                counts[row["status"]] += 1
        except (OSError, ValueError, KeyError, TypeError, RuntimeError, IndexError, subprocess.SubprocessError) as error:
            counts["integrityFailure"] += 1
            print(json.dumps(dict(date=date, status="integrityFailure", error=str(error)), ensure_ascii=False))
    print(json.dumps(dict(counts)), file=sys.stderr)
    return 2 if counts["integrityFailure"] else int(bool(counts["unknown"] or counts["conflict"]))


if __name__ == "__main__":
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
    sys.exit(main())
