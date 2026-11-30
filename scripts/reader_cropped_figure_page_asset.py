"""Publication-only whole-page asset for an official Figure raster cut at its edge.

审查已经把某张官方原图判为“裁切残缺”时，发布器可以从同篇日更封存 PDF 派生
完整原页，另存为独立的本地出版资产。原 Reader 字节、原像素 SHA 与封存 PDF
都不改写；新页只是另一份有明确页码与图号说明的出版展示，仍须走正常图片审查。

本模块只做“给定明确清单目标后的严格派生”：清单是显式进程输入，不能由页面、
URL 或图注文字自行推断。派生同时复算 PNG/JPEG 原图的边缘裁切诊断；SVG 原图
无法在离线派生器内复算浏览器栅格化后的边缘比例，故只绑定审查观察文本的 SHA。
"""
import hashlib
import io
import json
import math
from pathlib import Path
import re
import struct
from runtime_guard import require_external_runtime

if __name__ == '__main__':
    require_external_runtime('reader-cropped-figure-page-asset')
    raise SystemExit('This helper is called through the normal blog publisher.')

import fitz
from reader_pdf_page_asset import (
    DPI,
    MAX_OUTPUT_BYTES,
    _caption_display_projection,
    _caption_skeleton,
    _pdf_caption_text,
    norm,
    stable,
)

CONTRACT = 'reader-cropped-figure-pdf-page-asset-v1'
MANIFEST_CONTRACT = 'daily-publication-cropped-figure-page-view-v1'
EDGE_GATE_CONTRACT = 'publication-figure-edge-crop-v1'

# 与发布图片审查的确定性边缘门禁保持同一组阈值。两边必须一起修改，否则派生
# 证明会声称一个审查并不使用的诊断。
_EDGE_THRESHOLDS = {
    'topDark': 0.030,
    'topInk': 0.045,
    'bottomDark': 0.080,
    'fullBleed': 0.25,
    'narrowAspect': 4.2,
    'narrowNonWhite': 0.15,
}
_RASTER_MEDIA_TYPES = {'image/png', 'image/jpeg', 'image/webp'}
_VECTOR_MEDIA_TYPES = {'image/svg+xml'}
_ACCEPTED_MEDIA_TYPES = _RASTER_MEDIA_TYPES | _VECTOR_MEDIA_TYPES
_FIGURE_ID_PATTERN = r'(?:[A-Za-z]\.?)?[1-9][0-9]*(?:\.[0-9]+)*'


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _canonical_figure_number(raw_id):
    head = re.match(r'^(?:[A-Za-z]\.?)?[1-9][0-9]*', raw_id).group(0)
    return int(head) if (head.isascii() and head.isdigit()) else head.upper()


def edge_crop_diagnostic(raw, media_type):
    """复算发布审查使用的边缘裁切门禁，不接受健康图片被声明为裁切。"""
    need(media_type in _ACCEPTED_MEDIA_TYPES, 'cropped_figure_media_type_not_supported')
    observation = {'contract': EDGE_GATE_CONTRACT, 'mediaType': media_type}
    if media_type in _VECTOR_MEDIA_TYPES:
        # 浏览器栅格化不在离线派生器内重放；证明只绑定审查观察文本 SHA，
        # 由调用方另行填入，整页资产仍要经过正常图片审查。
        return None
    from PIL import Image, ImageOps
    try:
        with Image.open(io.BytesIO(raw)) as source:
            image = ImageOps.exif_transpose(source)
            rgba = image.convert('RGBA')
            if rgba.getchannel('A').getextrema()[0] != 255:
                background = Image.new('RGB', rgba.size, 'white')
                background.paste(rgba, mask=rgba.getchannel('A'))
                rgb = background
            else:
                rgb = rgba.convert('RGB')
            rgb.load()
            width, height = rgb.size
            need(width >= 1 and height >= 1, 'cropped_figure_source_has_no_pixels')
            if width < 80 or height < 40:
                # 与发布图片审查一致：极小图不参与确定性边缘门禁。
                return None
            pixels = rgb.load()

            def ratio(xs, ys, threshold):
                count = total = 0
                for y in ys:
                    for x in xs:
                        red, green, blue = pixels[x, y]
                        total += 1
                        if red < threshold or green < threshold or blue < threshold:
                            count += 1
                return count / max(1, total)

            left = ratio(range(min(2, width)), range(height), 220)
            right = ratio(range(max(0, width - 2), width), range(height), 220)
            full_bleed = left > _EDGE_THRESHOLDS['fullBleed'] and right > _EDGE_THRESHOLDS['fullBleed']
            top_dark = ratio(range(width), range(min(2, height)), 150)
            top_ink = ratio(range(width), range(min(2, height)), 220)
            bottom_dark = ratio(range(width), range(max(0, height - 2), height), 150)
            top_three_non_white = ratio(range(width), range(min(3, height)), 240)
    except (OSError, ValueError) as exc:
        raise ValueError(f'cropped_figure_source_pixels_unreadable:{exc}') from exc
    triggers = []
    if not full_bleed and (top_dark > _EDGE_THRESHOLDS['topDark']
                           or top_ink > _EDGE_THRESHOLDS['topInk']):
        triggers.append('top_edge')
    if not full_bleed and bottom_dark > _EDGE_THRESHOLDS['bottomDark']:
        triggers.append('bottom_edge')
    if width / height > _EDGE_THRESHOLDS['narrowAspect'] \
            and top_three_non_white > _EDGE_THRESHOLDS['narrowNonWhite']:
        triggers.append('narrow_strip')
    if not triggers:
        return None
    return {
        **observation,
        'recomputed': True,
        'width': width,
        'height': height,
        'fullBleed': full_bleed,
        'ratios': {
            'top2Dark': round(top_dark, 6),
            'top2Ink': round(top_ink, 6),
            'bottom2Dark': round(bottom_dark, 6),
            'left2Ink': round(left, 6),
            'right2Ink': round(right, 6),
            'top3NonWhite': round(top_three_non_white, 6),
        },
        'triggers': triggers,
        'thresholds': dict(_EDGE_THRESHOLDS),
    }


def _figure_identity(figure, target):
    raw_caption = figure.get('caption')
    need(isinstance(raw_caption, str), 'cropped_figure_reader_caption_missing')
    caption = norm(raw_caption)
    need(bool(caption), 'cropped_figure_reader_caption_missing')
    numbered = re.match(r'^(?:Figure|Fig\.?)\s+(' + _FIGURE_ID_PATTERN + r')\s*[:.]\s*\S', caption, re.I)
    label = re.fullmatch(r'(?:Figure|Fig\.?)\s+(' + _FIGURE_ID_PATTERN + r')\s*[:.]?',
                         norm(figure.get('label', '')), re.I)
    need(numbered is not None and label is not None
         and numbered[1].upper() == label[1].upper(),
         'cropped_figure_number_or_caption_invalid')
    figure_number = _canonical_figure_number(numbered[1])
    need(target['printedFigureNumber'] == figure_number,
         'cropped_figure_printed_number_changed')
    need(target['caption'] == caption
         and target['captionSha256'] == sha(caption.encode()),
         'cropped_figure_target_caption_changed')
    need(target['mediaType'] == figure.get('mediaType')
         and target['mediaType'] in _ACCEPTED_MEDIA_TYPES,
         'cropped_figure_media_type_changed')
    return caption, numbered[1], figure_number


def _page_matches(document, label, sealed_caption):
    """Require one page whose complete caption and printed number agree."""
    displayed, projection = _caption_display_projection(sealed_caption)
    canonical = re.sub(r'^Fig\.\s*(' + _FIGURE_ID_PATTERN + r')\s*:\s*',
                       r'Figure \1: ', displayed, flags=re.I)
    colonless = re.sub(r'^((?:Figure|Fig\.?)\s+' + _FIGURE_ID_PATTERN + r')\s*:\s*',
                       r'\1 ', canonical, flags=re.I)
    raw_colonless = re.sub(r'^((?:Figure|Fig\.?)\s+' + _FIGURE_ID_PATTERN + r')\s*:\s*',
                           r'\1 ', displayed, flags=re.I)
    variants = {displayed, canonical, colonless, raw_colonless}
    skeleton = _caption_skeleton(canonical)
    need(bool(skeleton), 'cropped_figure_caption_has_no_text')
    # 只把带分隔符的图注头算作印刷编号出现；正文里以 “Figure 2 shows ...” 开头的
    # 散文句不构成冲突。真正的无标点图注由完整无冒号候选文本单独识别。
    label_head = re.compile(
        r'^(?:Figure|Fig\.?)\s+' + re.escape(label) + r'(?!\d)(?!\.\d)\s*[:.]\s*\S',
        re.I,
    )
    label_pages, caption_pages = [], []
    raw_caption, whole_block = '', False
    for page in document:
        blocks = page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT)
        page_text = ' '.join(_pdf_caption_text(block[4]) for block in blocks)
        page_skeleton = _caption_skeleton(page_text)
        if skeleton in page_skeleton:
            caption_pages.append(page.number + 1)
        page_label = False
        for block in blocks:
            text = _pdf_caption_text(block[4])
            if label_head.match(text) or text in {colonless, raw_colonless}:
                page_label = True
            if text in variants or (skeleton and _caption_skeleton(text) == skeleton):
                whole_block = True
                if not raw_caption:
                    raw_caption = block[4]
        if page_label:
            label_pages.append(page.number + 1)
    need(len(caption_pages) == 1 and label_pages == caption_pages,
         'cropped_figure_full_caption_or_number_not_unique')
    return caption_pages[0], raw_caption, {'displayedCaption': displayed,
                                            'projection': projection,
                                            'wholeBlock': whole_block}


def derive_page_asset(*, paper_id, figure, sealed_caption, target, old_pixels, pdf_bytes,
                      source_files, page_view_manifest):
    """Return the complete sealed PDF page bound to one explicit cropped target."""
    implementation_files = [Path(__file__), Path(__file__).with_name('reader_pdf_page_asset.py')]
    implementation_before = {str(file): sha(file.read_bytes()) for file in implementation_files}
    source_response_sha = sha(old_pixels)
    vector_source = target['mediaType'] in _VECTOR_MEDIA_TYPES
    need(target['paperId'] == paper_id and target['figureOrdinal'] == figure['ordinal']
         and target['sourceUrl'] == figure['url']
         and target['sourceDomSha256'] == figure['sourceDomSha256']
         and target['originalReaderPixelSha256'] == figure['assetSha256'],
         'cropped_figure_target_identity_changed')
    # 像素原图可直接复算原 Reader 像素 SHA。矢量原图记录的是清理后的矢量序列化
    # SHA（浏览器/清洗器产物），离线派生器无法重放；此时只绑定记录身份，另记
    # 当前响应原始字节 SHA 并如实说明两者是否相同。
    if not vector_source:
        need(source_response_sha == figure['assetSha256'],
             'cropped_figure_target_identity_changed')
    caption, label, figure_number = _figure_identity(figure, target)
    sealed = norm(sealed_caption)
    need(sealed == caption or sealed.startswith(caption),
         'cropped_figure_sealed_caption_changed')
    need(set(source_files) == {'source.txt', 'source.pdf', 'source-runtime.json',
                              'source-manifest.json'}
         and all(re.fullmatch(r'[a-f0-9]{64}', str(value)) for value in source_files.values()),
         'cropped_figure_four_sources_missing')
    need(target['sourceFiles'] == source_files, 'cropped_figure_sealed_sources_changed')
    need(isinstance(pdf_bytes, bytes) and pdf_bytes.startswith(b'%PDF-')
         and len(pdf_bytes) <= 512 * 1024 * 1024
         and sha(pdf_bytes) == source_files['source.pdf'], 'cropped_figure_pdf_changed')
    observation = target['cropObservation']
    need(isinstance(observation, str) and 0 < len(observation) <= 4000,
         'cropped_figure_crop_observation_missing')
    diagnostic = edge_crop_diagnostic(old_pixels, target['mediaType'])
    if target['mediaType'] in _VECTOR_MEDIA_TYPES:
        diagnostic = {'contract': EDGE_GATE_CONTRACT, 'mediaType': target['mediaType'],
                      'recomputed': False, 'reviewObservationSha256': sha(observation.encode())}
    need(diagnostic is not None, 'cropped_figure_original_is_not_edge_cropped')
    with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
        need(not document.needs_pass and 1 <= len(document) <= 2048,
             'cropped_figure_pdf_not_supported')
        index, raw_caption, caption_view = _page_matches(document, label, sealed)
        page = document[index - 1]
        media = list(page.mediabox)
        need(page.rotation == 0 and list(page.cropbox) == media and list(page.rect) == media
             and media[:2] == [0, 0] and all(math.isfinite(x) for x in media)
             and 0 < media[2] * DPI / 72 <= 4096 and 0 < media[3] * DPI / 72 <= 4096
             and media[2] * media[3] * (DPI / 72) ** 2 <= 16_000_000,
             'cropped_figure_full_media_box_not_supported')
        # Same full-page primitive as reader_pdf_page_asset; never pass a clip.
        pixels = page.get_pixmap(dpi=DPI, alpha=False).tobytes('png')
        need(pixels.startswith(b'\x89PNG\r\n\x1a\n') and len(pixels) <= MAX_OUTPUT_BYTES,
             'cropped_figure_output_png_exceeds_limit')
        width, height = struct.unpack('>II', pixels[16:24])
        renderer = {'contract': 'pymupdf-full-media-box-png-v1', 'dpi': DPI,
                    'backend': 'pymupdf', 'version': fitz.version[0],
                    'helperSha256': sha(Path(__file__).read_bytes()),
                    'pageHelperSha256': sha(Path(__file__).with_name('reader_pdf_page_asset.py').read_bytes())}
        proof = {
            'contract': CONTRACT,
            'paperId': paper_id,
            'figureOrdinal': figure['ordinal'],
            'figureNumber': figure_number,
            'sourceUrl': figure['url'],
            'sourceDomSha256': figure['sourceDomSha256'],
            'mediaType': target['mediaType'],
            'originalReaderPixelSha256': figure['assetSha256'],
            'sourceResponseSha256': source_response_sha,
            'sourceResponseBytes': len(old_pixels) if isinstance(old_pixels, bytes) else None,
            'sourceResponseMediaType': target['mediaType'],
            'sourceResponseMatchesReaderPixel': source_response_sha == figure['assetSha256'],
            'sourceFiles': dict(source_files),
            'caption': sealed,
            'captionSha256': sha(sealed.encode()),
            'readerCaptionSha256': sha(caption.encode()),
            'captionPrefixOfSealed': sealed != caption,
            'cropDiagnostic': diagnostic,
            'cropObservation': observation,
            'cropObservationSha256': sha(observation.encode()),
            'pageViewManifest': dict(page_view_manifest),
            'renderer': renderer,
            'page': index,
            'mediaBox': media,
            'rawCaptionSha256': sha(raw_caption.encode()),
            'pageTextSha256': sha(page.get_text('text', flags=fitz.TEXTFLAGS_TEXT).encode()),
            'captionLocatedWholeBlock': caption_view['wholeBlock'],
            'captionDisplay': {key: value for key, value in caption_view.items()
                               if key != 'wholeBlock' and value is not None},
            'assetSha256': sha(pixels),
            'assetBytes': len(pixels),
            'assetWidth': width,
            'assetHeight': height,
            'displayLabel': f'原论文 PDF 第 {index} 页（含图 {figure_number}）',
        }
        if caption_view['projection']:
            proof['captionDisplayProjection'] = caption_view['projection']
    need(all(sha(Path(file).read_bytes()) == value
             for file, value in implementation_before.items()),
         'cropped_figure_implementation_changed_during_derivation')
    proof['proofSha256'] = stable(proof)
    return pixels, proof
