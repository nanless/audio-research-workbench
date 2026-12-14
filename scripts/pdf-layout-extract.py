#!/usr/bin/env python3
"""只有 PDF 的论文来源共用的 PyMuPDF 抽取逻辑。

两个子命令分别提取文字与审计记录、渲染临时 PNG：

* ``extract`` 返回页面文字和一份视觉审计，不带 PNG base64。审计是长期保留的
  元数据，可以拿源 PDF 重新核对。
* ``render`` 把选中的页面写成临时 PNG，专供那一次需要像素的模型请求。这个
  目录由调用方负责创建和删除。

PDF 里没有作者的原始 TeX，也没有 HTML DOM。所以这个工具从不声称公式已经还原
成可发布的 TeX，也不会把不完整的表格候选当成语义表格。
"""

from __future__ import annotations

import argparse
import copy
import contextlib
import hashlib
import json
import os
import stat
import sys
from pathlib import Path

import fitz

import conference_extractor
from conference_extractor import (
    ConferencePdfExtractionError,
    MAX_DERIVED_BYTES,
    MAX_PAGES,
    PAGE_SEPARATOR,
    VISUAL_RENDER_DPI,
    _bbox,
    _caption_candidate,
    _formula_layout_candidates,
    _header_for_request,
    _json_safe_deep,
    _normalize_page_text,
    _quiet_pymupdf_output,
    _stable_hash,
    _visual_text,
    load_pypdf_backend,
    sha256_bytes,
)
from runtime_guard import require_external_runtime


CONTRACT = "pdf-layout-extraction-result-v1"
VERSION = 1
RENDER_DPI = 144
MAX_PDF_BYTES = 512 * 1024 * 1024


def fail(message: str) -> "NoReturn":
    raise SystemExit(f"pdf-layout-extract: {message}")


def sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def read_pdf(path: Path) -> bytes:
    if not path.is_absolute():
        fail("PDF 路径必须是绝对路径")
    try:
        info = path.lstat()
    except OSError as exc:
        fail(f"读不到 PDF 的文件状态：{exc}")
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_nlink != 1:
        fail("PDF 必须是普通文件、不是符号链接、硬链接数为 1")
    if info.st_size > MAX_PDF_BYTES:
        fail(f"PDF 超过体积上限 {MAX_PDF_BYTES} 字节")
    try:
        data = path.read_bytes()
    except OSError as exc:
        fail(f"PDF 读不出来：{exc}")
    if len(data) != info.st_size or not data.startswith(b"%PDF-"):
        fail("读 PDF 的过程中文件被改过，或者文件头不是 %PDF-")
    return data


def strip_pixels(audit: dict) -> dict:
    """写长期 JSON 之前，先去掉抽取器带出来的页面 PNG 数据。"""
    result = copy.deepcopy(audit)
    for page in result.get("pages", []):
        page.pop("pngBase64", None)
    body = dict(result)
    body.pop("auditSha256", None)
    result["auditSha256"] = _stable_hash(body)
    return result


def extract_visual_audit_without_page_pngs(pdf_bytes: bytes, backend_version: str) -> dict:
    """在 conference_extractor 触发无像素模式下的 48 MiB PNG 预算上限时，生成同构无像素视觉审计。

    ``extract`` 永不保存页面 ``pngBase64``，每页 72 DPI PNG 仅用于计算 ``sha256`` 后即丢弃；
    因此这里不套用给内嵌 base64 PNG 设定的 48 MiB 上限，但保留加密 PDF、页数上限与实际
    序列化 JSON 体积（``MAX_DERIVED_BYTES``）三道护栏。
    """
    with _quiet_pymupdf_output():
        document = fitz.open(stream=pdf_bytes, filetype="pdf")
        try:
            if document.needs_pass:
                raise ConferencePdfExtractionError("encrypted PDFs are unsupported")
            if len(document) > MAX_PAGES:
                raise ConferencePdfExtractionError(
                    f"PDF page count exceeds limit ({MAX_PAGES}): {len(document)}"
                )
            pages = []
            table_candidates = []
            formula_candidates = []
            figure_candidates = []
            embedded_images = []
            visual_bytes = 0
            for page_number, page in enumerate(document, start=1):
                pixmap = page.get_pixmap(matrix=None, dpi=VISUAL_RENDER_DPI, alpha=False)
                png_bytes = pixmap.tobytes("png")
                visual_bytes += len(png_bytes)
                render_sha = sha256_bytes(png_bytes)
                pages.append({
                    "page": page_number,
                    "mediaType": "image/png",
                    "dpi": VISUAL_RENDER_DPI,
                    "width": int(pixmap.width),
                    "height": int(pixmap.height),
                    "sha256": render_sha,
                    "bytes": len(png_bytes),
                })

                for candidate in _formula_layout_candidates(page, None):
                    formula_candidates.append({
                        "page": page_number, "bbox": candidate["layout"]["bbox"],
                        "text": "".join(g["text"] for g in candidate["layout"]["glyphs"]),
                        "renderSha256": render_sha,
                        "sourceRef": f"pdf://page/{page_number}/formula/{len(formula_candidates) + 1}",
                        "status": "visual-only-no-tex", **candidate,
                    })

                for image_index, image in enumerate(page.get_images(full=True), start=1):
                    xref = int(image[0])
                    try:
                        extracted = document.extract_image(xref)
                        image_bytes = bytes(extracted["image"])
                        embedded_images.append({
                            "page": page_number,
                            "ordinal": image_index,
                            "xref": xref,
                            "mediaType": str(extracted.get("ext", "bin")),
                            "width": int(extracted.get("width", 0)),
                            "height": int(extracted.get("height", 0)),
                            "sha256": sha256_bytes(image_bytes),
                            "bytes": len(image_bytes),
                            "renderSha256": render_sha,
                        })
                    except Exception as exc:
                        embedded_images.append({
                            "page": page_number,
                            "ordinal": image_index,
                            "xref": xref,
                            "mediaType": "unavailable",
                            "width": 0,
                            "height": 0,
                            "sha256": "0" * 64,
                            "bytes": 0,
                            "renderSha256": render_sha,
                            "error": type(exc).__name__,
                        })

                blocks = page.get_text("dict", sort=True).get("blocks", [])
                for block in blocks:
                    if block.get("type") != 0:
                        continue
                    for line in block.get("lines", []):
                        line_text = _normalize_page_text(
                            "".join(span.get("text", "") for span in line.get("spans", []))
                        )
                        caption = _caption_candidate(line_text)
                        if caption:
                            label, number = caption
                            target = table_candidates if label == "table" else figure_candidates
                            if any(item.get("number") == number for item in target):
                                continue
                            target.append({
                                "page": page_number,
                                "number": number,
                                "bbox": _bbox(line.get("bbox", (0, 0, 0, 0))),
                                "caption": _visual_text(line_text, 1000),
                                "renderSha256": render_sha,
                                "sourceRef": f"pdf://page/{page_number}/{label}/{number}",
                                "status": "caption-detected",
                            })

                try:
                    finder = page.find_tables()
                    for table_index, table in enumerate(finder.tables, start=1):
                        matrix = table.extract()
                        rectangular = bool(matrix) and all(
                            isinstance(row, list) and row and len(row) == len(matrix[0])
                            and all(isinstance(cell, str) and cell.strip() for cell in row)
                            for row in matrix
                        )
                        table_candidates.append({
                            "page": page_number,
                            "ordinal": table_index,
                            "bbox": _bbox(table.bbox),
                            "rows": len(matrix),
                            "columns": len(matrix[0]) if matrix else 0,
                            "matrixSha256": _stable_hash(matrix) if rectangular else None,
                            "rawCells": matrix,
                            "cellBboxes": [(_bbox(cell) if cell is not None else None)
                                           for cell in table.cells],
                            "status": "needs-review",
                            "renderSha256": render_sha,
                        })
                except Exception as exc:
                    table_candidates.append({
                        "page": page_number,
                        "ordinal": 1,
                        "bbox": [0, 0, 0, 0],
                        "rows": 0,
                        "columns": 0,
                        "matrixSha256": None,
                        "status": "needs-review",
                        "renderSha256": render_sha,
                        "error": type(exc).__name__,
                    })

            body = {
                **_header_for_request(None, "conference-pdf-visual-audit", "rendered-page-and-layout"),
                "backend": {"name": "pymupdf", "version": backend_version},
                "renderDpi": VISUAL_RENDER_DPI,
                "pages": pages,
                "embeddedImages": embedded_images,
                "tableCandidates": table_candidates,
                "formulaCandidates": formula_candidates,
                "figureCandidates": figure_candidates,
                "visualBytes": visual_bytes,
                "limitations": [
                    "PDF 没有作者原始 TeX；公式仅保存原页视觉证据和抽取文本，不转写为可发布 TeX。",
                    "表格候选保留原始单元格和坐标，仅供复核；不得将启发式矩阵作为可发布原表。",
                    "Figure/图片通过原页 PNG SHA 和 PDF 内嵌图片 SHA 绑定，未把坐标或曲线语义交给自动推断。",
                ],
            }
            body = _json_safe_deep(body)
            body["auditSha256"] = _stable_hash(body)
        finally:
            document.close()

    serialized = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(serialized) > MAX_DERIVED_BYTES:
        raise ConferencePdfExtractionError(
            f"pixel-free visual audit JSON exceeds the derived artifact limit ({MAX_DERIVED_BYTES} bytes): actual {len(serialized)}"
        )
    return body


def extract(path: Path) -> dict:
    data = read_pdf(path)
    backend = load_pypdf_backend()
    with contextlib.redirect_stdout(sys.stderr):
        pages = backend.extract_pages(data)
        if load_pypdf_backend is conference_extractor.load_pypdf_backend:
            # 直接单次遍历生成无像素视觉审计，避免先跑满 48 MiB PNG 预算失败后再整本重渲染导致超时。
            visual = extract_visual_audit_without_page_pngs(data, backend.version)
        else:
            try:
                visual = backend.extract_visual_audit(data, include_page_pngs=False)
            except TypeError:
                # 兼容外部测试注入的仅接收单参数的 extract_visual_audit double。
                visual = strip_pixels(backend.extract_visual_audit(data))
            except ConferencePdfExtractionError as exc:
                if "visual audit exceeds the derived artifact limit" not in str(exc):
                    raise
                visual = extract_visual_audit_without_page_pngs(data, backend.version)
    text = "".join(f"{page}{PAGE_SEPARATOR}" for page in pages)
    return {
        "contract": CONTRACT,
        "version": VERSION,
        "backend": {"name": backend.name, "version": backend.version},
        "pageCount": len(pages),
        "pdfSha256": sha256(data),
        "textSha256": sha256(text.encode("utf-8")),
        "text": text,
        "visualAudit": visual,
    }


def safe_output_directory(path: Path) -> Path:
    if not path.is_absolute():
        fail("输出目录必须是绝对路径")
    try:
        info = path.lstat()
    except OSError as exc:
        fail(f"读不到输出目录的文件状态：{exc}")
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
        fail("输出目录必须是真实目录，不能是符号链接")
    return path


def render(path: Path, directory: Path, pages: list[int], dpi: int) -> dict:
    data = read_pdf(path)
    output = safe_output_directory(directory)
    if not pages or any(page < 1 for page in pages):
        fail("要渲染的页码必须都是正整数")
    with contextlib.redirect_stdout(sys.stderr):
        document = fitz.open(stream=data, filetype="pdf")
        try:
            if document.needs_pass:
                fail("不支持加密的 PDF")
            if any(page > len(document) for page in pages):
                fail("要渲染的页码超出 PDF 总页数")
            files = []
            for index, page_number in enumerate(pages, start=1):
                pixmap = document[page_number - 1].get_pixmap(dpi=dpi, alpha=False)
                filename = output / f"page-{index}.png"
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                fd = os.open(filename, flags, 0o600)
                try:
                    payload = pixmap.tobytes("png")
                    written = os.write(fd, payload)
                    if written != len(payload):
                        fail("写 PNG 时没有写全")
                    os.fsync(fd)
                finally:
                    os.close(fd)
                files.append({
                    "ordinal": index,
                    "page": page_number,
                    "filename": filename.name,
                    "sha256": sha256(payload),
                    "bytes": len(payload),
                    "mediaType": "image/png",
                })
        finally:
            document.close()
    return {"contract": CONTRACT, "version": VERSION, "renderDpi": dpi, "files": files}


def main() -> None:
    require_external_runtime('pdf-layout-extract.py')
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    extract_parser = subparsers.add_parser("extract")
    extract_parser.add_argument("--pdf", required=True, type=Path)
    render_parser = subparsers.add_parser("render")
    render_parser.add_argument("--pdf", required=True, type=Path)
    render_parser.add_argument("--directory", required=True, type=Path)
    render_parser.add_argument("--pages", required=True)
    render_parser.add_argument("--dpi", default=str(RENDER_DPI), type=int)
    args = parser.parse_args()
    if args.command == "extract":
        result = extract(args.pdf)
    else:
        try:
            pages = [int(item) for item in args.pages.split(",") if item]
        except ValueError:
            fail("--pages 必须是逗号分隔的整数列表")
        result = render(args.pdf, args.directory, pages, args.dpi)
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
