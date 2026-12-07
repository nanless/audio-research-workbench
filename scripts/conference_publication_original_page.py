#!/usr/bin/env python3
"""Render a complete, authenticated conference PDF page for publication review."""

import base64
import json
import os
from pathlib import Path
import stat
import sys

from conference_publication_figure_crop import (
    MAX_PDF_BYTES,
    _ALLOW_SOURCE_LINE_CAPTIONS,
    derive_attested_source_page,
    derive_authenticated_complete_page,
    need,
)
from runtime_guard import require_external_runtime


def read_request(descriptor):
    info = os.fstat(descriptor)
    need(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) & 0o077 == 0
         and 2 <= info.st_size <= MAX_PDF_BYTES * 4 // 3 + 65536, 'private_input_file_invalid')
    with os.fdopen(os.dup(descriptor), 'rb') as stream:
        request = json.loads(stream.read(info.st_size + 1))
    fields = {'pdfBase64', 'pdfSha256', 'figureNumber', 'fullCaption', 'title', 'authors'}
    need(set(request) in (fields, fields | {'attestedSourceRef'}), 'unexpected_source_page_request_fields')
    return request


def derive_original_page(request):
    inputs = {'pdf_bytes': base64.b64decode(request['pdfBase64'], validate=True),
              'pdf_sha256': request['pdfSha256'], 'figure_number': request['figureNumber'],
              'full_caption': request['fullCaption']}
    token = _ALLOW_SOURCE_LINE_CAPTIONS.set(True)
    try:
        try:
            return derive_authenticated_complete_page(**inputs, title=request['title'], authors=request['authors'])
        except ValueError:
            reference = request.get('attestedSourceRef')
            if not reference:
                raise
            return derive_attested_source_page(**inputs, attested_source_ref=reference)
    finally:
        _ALLOW_SOURCE_LINE_CAPTIONS.reset(token)


def main():
    require_external_runtime(Path(__file__).name, enforce_workspace_role=True)
    need(len(sys.argv) == 2 and sys.argv[1].isdigit() and int(sys.argv[1]) >= 3,
         'private_input_descriptor_required')
    request = read_request(int(sys.argv[1]))
    try:
        pixels, proof = derive_original_page(request)
    except ValueError as error:
        print(json.dumps({'eligible': False, 'reasonCode': 'unsupported_complete_figure_geometry',
                          'reason': str(error)}))
        return
    body = {key: value for key, value in proof.items() if key != 'proofSha256'}
    canonical = json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    print(json.dumps({'generatedBytesBase64': base64.b64encode(pixels).decode(),
                      'proofCanonicalBytesBase64': base64.b64encode(canonical).decode(), 'proof': proof}, ensure_ascii=False))


if __name__ == '__main__':
    main()
