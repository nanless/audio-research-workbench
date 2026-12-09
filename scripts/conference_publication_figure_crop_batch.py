#!/usr/bin/env python3
"""Bounded parallel batch runner for deterministic publication figure crops.

Imports the exact unchanged conference_publication_figure_crop module inside
isolated worker processes so every PNG and proofSha256 is byte-for-byte
identical to single-invocation runs. Accepts only a private FD descriptor
pointing inside a caller-owned 0700 temp directory; never grants source,
review, or publication authority.
"""

import base64
from concurrent.futures import ProcessPoolExecutor
import json
import multiprocessing
import os
from pathlib import Path
import re
import stat
import sys

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from conference_publication_figure_crop import (  # noqa: E402
    MAX_PDF_BYTES,
    _ALLOW_SOURCE_LINE_CAPTIONS,
    derive_attested_source_page,
    derive_authenticated_complete_page,
    derive_supported_crop,
    need,
)
from runtime_guard import require_external_runtime  # noqa: E402

_PDF_FILE_RE = re.compile(r'^pdf-[a-f0-9]{64}\.pdf$')
_SHA_RE = re.compile(r'^[a-f0-9]{64}$')
_MAX_MANIFEST_BYTES = 64 * 1024 * 1024
_MAX_WORKERS = 6
_MAX_TASKS = 10000


def _assert_private_dir(work_dir_str):
    need(isinstance(work_dir_str, str) and os.path.isabs(work_dir_str), 'batch_workdir_not_absolute')
    work_dir = Path(work_dir_str)
    info = os.lstat(work_dir)
    need(stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode)
         and stat.S_IMODE(info.st_mode) == 0o700 and info.st_uid == os.getuid(),
         'batch_workdir_unsafe')
    return work_dir


def _read_private_pdf(work_dir, pdf_file):
    need(isinstance(pdf_file, str) and _PDF_FILE_RE.fullmatch(pdf_file), 'batch_pdf_filename_invalid')
    full_path = work_dir / pdf_file
    fd = os.open(str(full_path), os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
             and (stat.S_IMODE(info.st_mode) & 0o077) == 0
             and 5 <= info.st_size <= MAX_PDF_BYTES, 'batch_pdf_file_invalid')
        chunks = []
        remaining = info.st_size
        while remaining > 0:
            chunk = os.read(fd, min(remaining, 4 * 1024 * 1024))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b''.join(chunks)
        need(len(data) == info.st_size, 'batch_pdf_size_changed')
        return data
    finally:
        os.close(fd)


def _write_private_png(work_dir, index, pixels):
    png_file = f'out-{index}.png'
    full_path = work_dir / png_file
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(str(full_path), flags, 0o600)
    try:
        view = memoryview(pixels)
        written = 0
        while written < len(pixels):
            written += os.write(fd, view[written:])
    finally:
        os.close(fd)
    return png_file


def _execute_task(work_dir_str, task):
    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    work_dir = _assert_private_dir(work_dir_str)
    index = task['index']
    pdf_bytes = _read_private_pdf(work_dir, task['pdfFile'])
    pdf_sha256 = task['pdfSha256']
    figure_number = task['figureNumber']
    full_caption = task['fullCaption']
    title = task['title']
    authors = task['authors']
    attested_source_ref = task.get('attestedSourceRef')

    if task['completePage']:
        # Mirrors conference_publication_original_page.derive_original_page exactly.
        token = _ALLOW_SOURCE_LINE_CAPTIONS.set(True)
        try:
            try:
                pixels, proof = derive_authenticated_complete_page(
                    pdf_bytes=pdf_bytes, pdf_sha256=pdf_sha256,
                    figure_number=figure_number, full_caption=full_caption,
                    title=title, authors=authors,
                )
            except ValueError:
                if not attested_source_ref:
                    raise
                pixels, proof = derive_attested_source_page(
                    pdf_bytes=pdf_bytes, pdf_sha256=pdf_sha256,
                    figure_number=figure_number, full_caption=full_caption,
                    attested_source_ref=attested_source_ref,
                )
        except ValueError as error:
            return {
                'index': index,
                'eligible': False,
                'reasonCode': 'unsupported_complete_figure_geometry',
                'reason': str(error),
            }
        finally:
            _ALLOW_SOURCE_LINE_CAPTIONS.reset(token)
    else:
        try:
            pixels, proof = derive_supported_crop(
                pdf_bytes=pdf_bytes, pdf_sha256=pdf_sha256,
                figure_number=figure_number, full_caption=full_caption,
                title=title, authors=authors,
                attested_source_ref=attested_source_ref,
            )
        except ValueError as error:
            if not str(error).startswith('no_supported_complete_figure_geometry:'):
                raise
            return {
                'index': index,
                'eligible': False,
                'reasonCode': 'unsupported_complete_figure_geometry',
                'reason': str(error),
            }

    png_file = _write_private_png(work_dir, index, pixels)
    body = {key: value for key, value in proof.items() if key != 'proofSha256'}
    canonical_bytes = json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    return {
        'index': index,
        'eligible': True,
        'pngFile': png_file,
        'proofCanonicalBytesBase64': base64.b64encode(canonical_bytes).decode(),
        'proof': proof,
    }


def _read_request(descriptor):
    info = os.fstat(descriptor)
    need(stat.S_ISREG(info.st_mode) and (stat.S_IMODE(info.st_mode) & 0o077) == 0
         and 2 <= info.st_size <= _MAX_MANIFEST_BYTES, 'private_batch_input_invalid')
    with os.fdopen(os.dup(descriptor), 'rb') as stream:
        request = json.loads(stream.read(info.st_size + 1))
    need(isinstance(request, dict) and set(request) == {'workDir', 'maxWorkers', 'tasks'},
         'unexpected_batch_request_fields')
    _assert_private_dir(request['workDir'])
    max_workers = request['maxWorkers']
    need(type(max_workers) is int and 1 <= max_workers <= _MAX_WORKERS, 'invalid_max_workers')
    tasks = request['tasks']
    need(isinstance(tasks, list) and 1 <= len(tasks) <= _MAX_TASKS, 'invalid_batch_tasks')
    base_fields = {'index', 'completePage', 'pdfFile', 'pdfSha256', 'figureNumber',
                   'fullCaption', 'title', 'authors'}
    for expected_index, task in enumerate(tasks):
        need(isinstance(task, dict)
             and set(task) in (base_fields, base_fields | {'attestedSourceRef'})
             and type(task['index']) is int and task['index'] == expected_index
             and type(task['completePage']) is bool
             and isinstance(task['pdfFile'], str) and _PDF_FILE_RE.fullmatch(task['pdfFile'])
             and isinstance(task['pdfSha256'], str) and _SHA_RE.fullmatch(task['pdfSha256']),
             f'invalid_batch_task_{expected_index}')
    return request


def main():
    require_external_runtime(Path(__file__).name, enforce_workspace_role=True)
    try:
        need(len(sys.argv) == 2 and sys.argv[1].isdigit() and int(sys.argv[1]) >= 3,
             'private_input_descriptor_required')
        request = _read_request(int(sys.argv[1]))
        work_dir_str = request['workDir']
        tasks = request['tasks']
        workers = min(_MAX_WORKERS, max(1, min(request['maxWorkers'], len(tasks))))
        if workers == 1 or len(tasks) == 1:
            results = [_execute_task(work_dir_str, task) for task in tasks]
        else:
            mp_context = multiprocessing.get_context('spawn')
            with ProcessPoolExecutor(max_workers=workers, mp_context=mp_context) as pool:
                futures = [pool.submit(_execute_task, work_dir_str, task) for task in tasks]
                results = [future.result() for future in futures]
        need(len(results) == len(tasks)
             and all(result.get('index') == idx for idx, result in enumerate(results)),
             'batch_results_incomplete')
        print(json.dumps({'results': results}, ensure_ascii=False))
    except Exception as error:
        print(str(error)[:2000], file=sys.stderr)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
