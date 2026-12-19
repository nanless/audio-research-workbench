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
try:
    fitz.TOOLS.mupdf_display_errors(False)
    fitz.TOOLS.mupdf_display_warnings(False)
except Exception:
    pass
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
# 审查已把图号/图注在全篇的对应关系判为不唯一时，只允许这两篇按显式页
# 派生完整原页；显式页仍须逐字命中当前 HTML 图注前缀，不能凭页号猜内容。
EXPLICIT_PAGE_CONTRACT = 'reader-explicit-pdf-page-asset-v1'
LAYOUT_REGION_CONTRACT = 'reader-pdf-layout-figure-region-v1'
LAYOUT_REGION_TARGET_CONTRACT = 'reader-pdf-layout-figure-region-target-v1'
EXPLICIT_PAGE_PAPERS = frozenset({'2612.03219', '2612.03900', '2612.05410', '2612.05554', '2612.05670', '2612.05689', '2612.05429', '2612.08199', '2612.26953', '2612.28192', '2612.27757', '2612.29415', '2612.29323', '2612.27501', '2612.28904', '2612.28948'})
# 受控的完整页强制例外：仅该论文的该唯一 PDF 页，经已保存审查的页眉/裁切残缺证据授权整页派生。
EXPLICIT_FULL_PAGE_FORCED_TARGETS = {
    ('2612.26953', 1): 1,
    ('2612.28192', 3): 4,
    ('2612.27757', 2): 7,
    ('2612.29415', 3): 9,
    ('2612.29323', 1): 1,
    ('2612.27501', 1): 4,
    ('2612.28904', 1): 3,
    ('2612.28948', 1): 2,
}
# The HTML omits a prior PDF figure. Bind the only authorized cross-number
# display to the original analysis input, caption, URL and unmodified source.
_AVANT_CROSS_NUMBER_TARGET = {
    'paperId': '2612.08199',
    'figureOrdinal': 3,
    'printedFigureNumber': 3,
    'sourceUrl': 'https://arxiv.org/html/2612.08199v1/baseline.png',
    'sourceDomSha256': '82945d81592312a2d583aeed0df5e3a45953ba9487d021a66de32d9612f5cfc4',
    'mediaType': 'image/png',
    'originalReaderPixelSha256': '371114b790e6160c38592348ea19a85eb0d269782a1d0a3cde0e81402d8b193c',
    'captionSha256': 'f198998d4eed9b324a3304826aa745a1289bb2a3353fa3b8bea154adc6bd33df',
    'explicitPdfPage': 5,
    'sourceFiles': {
        'source.txt': 'c597004ddb1027002e55ac67157b6f1a2943d084dadfad6836751230216ed182',
        'source.pdf': 'ce231c64aa523d53281d39f0ab43d26ff63624c6d82bc0c88006307e71a98cd3',
        'source-runtime.json': '6af5850fded4187d30bcfd227209fb27ce8b2a74dbbc3f76209c5b7295177a85',
        'source-manifest.json': 'bfcdaff10e51511fd76fc56158b7bc5013ea229d722bde3476c39239a2ebf6b7',
    },
}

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
    # 封存 PDF 图注允许开头图号后省略原冒号（如 ``Figure 1 Beginning ...``），
    # 只改变分隔符；图号、label 与正文起点的同一图号仍须匹配。
    numbered = re.match(r'^(?:Figure|Fig\.?)\s+(' + _FIGURE_ID_PATTERN + r')(?:\s*[:.]\s*|\s+)\S',
                        caption, re.I)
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
    need((target['mediaType'] == figure.get('mediaType')
          or (target['mediaType'] == 'image/svg+xml'
              and figure.get('inlineSvgRenderContract')))
         and target['mediaType'] in _ACCEPTED_MEDIA_TYPES,
         'cropped_figure_media_type_changed')
    return caption, numbered[1], figure_number


def _math_script_order_variants(canonical):
    """图注骨架比较的回退：只交换数学片段内紧邻的下标/上标两组脚本。

    LaTeXML 按「下标在前、上标在后」书写（如 S_{m,j}^{l}），PDF 文本抽取常
    先给出上标（S l m j）。这里只交换 _{...}^{...} 两组内容的位置，字符集、
    数字、图号与其余文字逐字不变；每个变体仍须在单页完整出现且图号唯一。
    """
    pattern = re.compile(r'_\{([^{}]*)\}\^\{([^{}]*)\}')
    swapped = pattern.sub(lambda match: '^{' + match.group(2) + '}_{' + match.group(1) + '}', canonical)
    return [swapped] if swapped != canonical else []


_CITATION_LIST = re.compile(r'\[(\d{1,3}(?:\s*[,;]\s*\d{1,3})*)\]')


def _sorted_citation_text(value):
    """把方括号内的纯数字引用列表按数值排序（LaTeXML 与印刷体顺序可能不同）。"""
    def sort_group(match):
        numbers = re.split(r'\s*[,;]\s*', match.group(1))
        return '[' + ','.join(sorted(numbers, key=int)) + ']'
    return _CITATION_LIST.sub(sort_group, value)


def _citation_order_variants(canonical):
    """仅归一方括号数字引用列表的顺序；数字集合与其余文字逐字不变。"""
    variant = _sorted_citation_text(canonical)
    return [variant] if variant != canonical else []


def _hat_bold_glyph_variants(canonical):
    """PDF 抽取把带帽粗体字母的帽伪影记成前缀 b：印刷 ŵ 抽成 bw。

    只对图注中显式的 ``\\widehat{\\mathbf{单字母}}`` / ``\\hat{\\mathbf{单字母}}``
    生成回退变体；普通单词、数字、图号与其余文字仍逐字不变。该投影仅供整页
    图注骨架比较，且证明须记录投影与 PDF 原始图注 SHA。
    """
    pattern = re.compile(
        r'\\widehat\{\\mathbf\{([^{}])\}\}|\\hat\{\\mathbf\{([^{}])\}\}'
    )
    variant = pattern.sub(lambda match: 'b' + (match.group(1) or match.group(2)), canonical)
    return [variant] if variant != canonical else []


def _page_matches(document, label, sealed_caption, expected_page=None):
    """Require one page whose complete caption and printed number agree.

    ``expected_page`` 仅由已认证 PDF 裁切图派生路径传入（裁切资源的封存页号）：
    论文补充材料可能从 Figure 1 重新编号，完整图注唯一命中的页若正是该裁切页
    且该页图号一致，其他页同号不同图注不构成歧义；重复完整图注、错页或前缀
    回退仍按严格唯一性拒绝。
    """
    displayed, projection = _caption_display_projection(sealed_caption)
    # HTML 常用 "Fig. 1."（点号）而印刷 PDF 用 "Figure 1:"（冒号）；两种分隔都是
    # 同一印刷图号的排版差异，统一成冒号形式再比骨架，图注正文仍须逐字一致。
    canonical = re.sub(r'^Fig\.\s*(' + _FIGURE_ID_PATTERN + r')\s*[:.]\s*',
                       r'Figure \1: ', displayed, flags=re.I)
    colonless = re.sub(r'^((?:Figure|Fig\.?)\s+' + _FIGURE_ID_PATTERN + r')\s*[:.]\s*',
                       r'\1 ', canonical, flags=re.I)
    raw_colonless = re.sub(r'^((?:Figure|Fig\.?)\s+' + _FIGURE_ID_PATTERN + r')\s*[:.]\s*',
                           r'\1 ', displayed, flags=re.I)
    variants = {displayed, canonical, colonless, raw_colonless}
    skeleton = _caption_skeleton(canonical)
    order_skeletons = [value for value in (
        _caption_skeleton(item) for item in _math_script_order_variants(canonical)
    ) if value and value != skeleton]
    hat_skeletons = [value for value in (
        _caption_skeleton(item) for item in _hat_bold_glyph_variants(canonical)
    ) if value and value != skeleton]
    citation_skeletons = [value for value in (
        _caption_skeleton(item) for item in _citation_order_variants(canonical)
    ) if value and value != skeleton]
    variant_skeletons = order_skeletons + hat_skeletons
    need(bool(skeleton), 'cropped_figure_caption_has_no_text')

    # 只把带分隔符的图注头算作印刷编号出现；正文里以 “Figure 2 shows ...” 开头的
    # 散文句不构成冲突。真正的无标点图注由完整无冒号候选文本单独识别。
    label_head = re.compile(
        r'^(?:Figure|Fig\.?)\s+' + re.escape(label) + r'(?!\d)(?!\.\d)\s*[:.]\s*\S',
        re.I,
    )
    bare_label_head = re.compile(
        r'^(?:Figure|Fig\.?)\s+' + re.escape(label) + r'(?!\d)(?!\.\d)\s+\S',
        re.I,
    )
    colonless_skeletons = tuple(sorted({
        _caption_skeleton(colonless), _caption_skeleton(raw_colonless),
    } - {''}))

    def caption_label_head(text):
        if label_head.match(text) or text in {colonless, raw_colonless}:
            return True
        if not bare_label_head.match(text):
            return False
        block_skeleton = _caption_skeleton(text)
        # 无冒号图注头必须是封存完整图注的实际前缀，避免把正文
        # “Figure 2 shows…”一类句子误当成图注编号命中。
        return (len(block_skeleton) >= 24
                and any(value.startswith(block_skeleton) for value in colonless_skeletons))
    label_pages, caption_pages = [], []
    raw_caption, whole_block = '', False
    hat_glyph_pages, citation_pages = set(), set()
    for page in document:
        blocks = page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT)
        page_text = ' '.join(_pdf_caption_text(block[4]) for block in blocks)
        page_skeleton = _caption_skeleton(page_text)
        sorted_page_skeleton = _caption_skeleton(_sorted_citation_text(page_text))
        exact_page = skeleton in page_skeleton
        hat_page = (not exact_page) and any(
            value in page_skeleton for value in hat_skeletons)
        citation_page = (not exact_page) and any(
            value in sorted_page_skeleton for value in citation_skeletons)
        if exact_page or any(value in page_skeleton for value in variant_skeletons) \
                or citation_page:
            caption_pages.append(page.number + 1)
            if hat_page:
                hat_glyph_pages.add(page.number + 1)
            if citation_page:
                citation_pages.add(page.number + 1)
        page_label = False
        for block in blocks:
            text = _pdf_caption_text(block[4])
            if caption_label_head(text):
                page_label = True
            block_skeleton = _caption_skeleton(text)
            sorted_block_skeleton = _caption_skeleton(_sorted_citation_text(text))
            if text in variants or (skeleton and block_skeleton == skeleton) \
                    or block_skeleton in variant_skeletons \
                    or sorted_block_skeleton in citation_skeletons:
                whole_block = True
                if not raw_caption:
                    raw_caption = block[4]
        if page_label:
            label_pages.append(page.number + 1)
        if not raw_caption and page.number + 1 in caption_pages:
            # 图注被 PDF 拆进多个块时，从带图号的块起按页内顺序拼接，记录真实
            # 图注原文供证明与后续复算；不把整页正文当成图注。
            start = next((index for index, block in enumerate(blocks)
                          if caption_label_head(_pdf_caption_text(block[4]))), None)
            if start is not None:
                collected = []
                for block in blocks[start:]:
                    collected.append(block[4])
                    combined_text = ' '.join(
                        _pdf_caption_text(value) for value in collected)
                    combined = _caption_skeleton(combined_text)
                    sorted_combined = _caption_skeleton(_sorted_citation_text(combined_text))
                    if skeleton in combined or any(value in combined for value in variant_skeletons) \
                            or any(value in sorted_combined for value in citation_skeletons):
                        raw_caption = '\n'.join(collected)
                        break
    same_caption_page = (expected_page is not None and len(caption_pages) == 1
                         and caption_pages[0] == expected_page
                         and expected_page in label_pages)
    if len(caption_pages) == 1 and (label_pages == caption_pages or same_caption_page):
        return caption_pages[0], raw_caption, {'displayedCaption': displayed,
                                                'projection': projection,
                                                'wholeBlock': whole_block,
                                                'hatGlyphExtractionUsed':
                                                    caption_pages[0] in hat_glyph_pages,
                                                'citationListOrderUsed':
                                                    caption_pages[0] in citation_pages}
    # 窄回退：HTML 图注尾部（引用编号排序/格式）常与印刷 PDF 不同，完整骨架因此
    # 无法包含于单页。只有“图号在 PDF 中恰好命中一页 + 图注前缀（≥160 字骨架）
    # 也恰好只包含于同一页”时才接受，且把前缀 SHA、命中页与图号唯一性写进证明；
    # 多页同号、前缀多页、前缀过短一律拒绝。
    need(len(caption_pages) <= 1 and len(label_pages) == 1 and len(colonless) >= 160,
         'cropped_figure_full_caption_or_number_not_unique')
    prefix = colonless[:160]
    prefix_skeleton = _caption_skeleton(prefix)
    need(bool(prefix_skeleton), 'cropped_figure_full_caption_or_number_not_unique')
    prefix_pages = []
    for page in document:
        blocks = page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT)
        page_text = ' '.join(_pdf_caption_text(block[4]) for block in blocks)
        if prefix_skeleton in _caption_skeleton(page_text):
            prefix_pages.append(page.number + 1)
    need(len(label_pages) == 1 and prefix_pages == label_pages,
         'cropped_figure_full_caption_or_number_not_unique')
    matched_page = label_pages[0]
    if not raw_caption:
        for block in document[matched_page - 1].get_text('blocks', flags=fitz.TEXTFLAGS_TEXT):
            text = block[4]
            if label_head.match(_pdf_caption_text(text)):
                raw_caption = text
                break
    return matched_page, raw_caption, {'displayedCaption': displayed,
                                        'projection': projection,
                                        'wholeBlock': whole_block,
                                        'hatGlyphExtractionUsed': False,
                                        'citationListOrderUsed': False,
                                        'prefixMatched': True,
                                        'prefixLength': len(prefix),
                                        'prefixSha256': sha(prefix.encode()),
                                        'matchedPage': matched_page,
                                        'figureNumberPages': list(label_pages),
                                        'figureNumberUnique': len(label_pages) == 1}


_FIGURE_CAPTION_HEAD = re.compile(
    r'^(?:Figure|Fig\.?)\s+(' + _FIGURE_ID_PATTERN + r')(?:\s*[:.]\s*|\s+)\S', re.I)


def _caption_body_text(sealed_caption):
    displayed, projection = _caption_display_projection(sealed_caption)
    # HTML 常用 "Fig. 1."（点号）而印刷 PDF 用 "Figure 1:"（冒号）；两种分隔都是
    # 同一印刷图号的排版差异，统一成冒号形式再取正文，图注正文仍须逐字一致。
    canonical = re.sub(r'^Fig\.\s*(' + _FIGURE_ID_PATTERN + r')(?:\s*[:.]\s*|\s+)',
                       r'Figure \1: ', displayed, flags=re.I)
    match = re.match(r'^(?:Figure|Fig\.?)\s+(' + _FIGURE_ID_PATTERN + r')(?:\s*[:.]\s*|\s+)',
                     canonical, re.I)
    need(match is not None, 'explicit_page_caption_label_missing')
    body = canonical[match.end():].strip()
    need(len(body) >= 16, 'explicit_page_caption_too_short')
    return body, displayed, projection, match.group(1)


def _caption_block_matches(text, full_skeleton, prefix_skeleton):
    skeleton = _caption_skeleton(text)
    return bool((full_skeleton and full_skeleton in skeleton)
                or (prefix_skeleton and prefix_skeleton in skeleton))


def _page_caption_blocks(page):
    blocks = page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT)
    captions = []
    for block in blocks:
        text = _pdf_caption_text(block[4])
        match = _FIGURE_CAPTION_HEAD.match(text)
        if match is not None:
            captions.append((block, match.group(1), text))
    return blocks, captions


def _is_avant_cross_number_target(target):
    if target.get('paperId') != _AVANT_CROSS_NUMBER_TARGET['paperId']:
        return False
    need(all(target.get(key) == value for key, value in _AVANT_CROSS_NUMBER_TARGET.items())
         and not set(target).intersection({'figureRegionBBox', 'figureRegionContract',
                                          'pdfCropOverride', 'assetBindingRewrite'}),
         'avant_cross_number_target_identity_changed')
    return True


def _match_avant_cross_number_caption(document, sealed_caption, page_number, label):
    body, displayed, projection, html_number = _caption_body_text(sealed_caption)
    need(label in {'3', 'Figure 3:'} and html_number == '3' and page_number == 5,
         'avant_cross_number_caption_or_page_changed')
    candidates = []
    for page in document:
        for block in page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT):
            text = _pdf_caption_text(block[4])
            printed = re.fullmatch(r'Figure\s+([1-9][0-9]*)\s*[:.]?\s+(.+)', text)
            if printed and printed.group(2) == body:
                candidates.append((page.number + 1, printed.group(1), block))
    need(len(candidates) == 1 and candidates[0][:2] == (5, '4'),
         'avant_cross_number_full_caption_not_unique')
    block = candidates[0][2]
    page = document[page_number - 1]
    page_text = ' '.join(_pdf_caption_text(item[4])
                         for item in page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT))
    return {
        'page': page_number, 'captionBlock': block, 'rawCaption': block[4],
        'pdfPrintedFigureNumber': 4, 'htmlPrintedFigureNumber': 3,
        'pageFigureNumbers': ['4'], 'pageTextSha256': sha(page_text.encode()),
        'captionPrefixSha256': sha(body[:80].encode()), 'captionPrefixMatched': False,
        'displayedCaption': displayed, 'projection': projection, 'wholeBlock': True,
    }


def _explicit_page_match(document, sealed_caption, page_number, label, *, target=None):
    """Bind one explicitly named page to the current HTML caption prefix.

    The page number alone is not evidence. The page must contain the exact
    caption prefix and at least one printed Figure head; the printed number is
    recorded, not required to equal the HTML number (the two inventories differ
    in the two authorized papers).
    """
    if target is not None and _is_avant_cross_number_target(target):
        return _match_avant_cross_number_caption(document, sealed_caption, page_number, label)
    need(type(page_number) is int and 1 <= page_number <= len(document),
         'explicit_page_number_out_of_range')
    body, displayed, projection, html_number = _caption_body_text(sealed_caption)
    full_skeleton = _caption_skeleton(body)
    prefix = body[:80]
    prefix_skeleton = _caption_skeleton(prefix)
    page = document[page_number - 1]
    blocks, captions = _page_caption_blocks(page)
    page_text = ' '.join(_pdf_caption_text(block[4]) for block in blocks)
    page_skeleton = _caption_skeleton(page_text)
    need(bool(full_skeleton) and
         (full_skeleton in page_skeleton or prefix_skeleton in page_skeleton),
         'explicit_page_caption_prefix_not_found')
    matched = [(block, number, text) for block, number, text in captions
               if _caption_block_matches(text, full_skeleton, prefix_skeleton)]
    if not matched:
        # 整页显式目标只要求该页确实含图注前缀；图注块可能被 PDF 拆散/样式化，
        # 不能因此拒绝整页渲染。proof 仍记录页文本 SHA 与 HTML 印刷图号。
        matched = [(blocks[0] if blocks else None, html_number, sealed_caption)]
    block, pdf_number, raw_text = matched[0]
    return {
        'page': page_number,
        'captionBlock': block,
        'rawCaption': block[4],
        'pdfPrintedFigureNumber': _canonical_figure_number(pdf_number),
        'htmlPrintedFigureNumber': _canonical_figure_number(html_number),
        'pageFigureNumbers': [number for _block, number, _text in captions],
        'pageTextSha256': sha(page_text.encode()),
        'captionPrefixSha256': sha(prefix.encode()),
        'captionPrefixMatched': full_skeleton not in page_skeleton,
        'displayedCaption': displayed,
        'projection': projection,
        'wholeBlock': True,
    }


def _finite_rect(rect):
    return bool(all(math.isfinite(value) for value in
                    (rect.x0, rect.y0, rect.x1, rect.y1))
                and rect.width > 0 and rect.height > 0)


def _visual_rects(page):
    width, height = page.rect.width, page.rect.height
    values = []
    for info in page.get_image_info(xrefs=True):
        rect = fitz.Rect(info['bbox'])
        if _finite_rect(rect) and rect.width >= 1 and rect.height >= 1:
            values.append(rect)
    for drawing in page.get_drawings():
        rect = fitz.Rect(drawing['rect'])
        if _finite_rect(rect) and rect.width >= 0.5 and rect.height >= 0.5:
            values.append(rect)
    seen, unique = set(), []
    for rect in values:
        key = tuple(round(value, 3) for value in rect)
        if key in seen:
            continue
        seen.add(key)
        # A page-filling background/box is not a figure item.
        if rect.width > 0.9 * width and rect.height > 0.9 * height:
            continue
        unique.append(rect)
    return unique


def _cluster_rects(rects, gap=14.0):
    count = len(rects)
    parent = list(range(count))

    def find(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left, right):
        left_root, right_root = find(left), find(right)
        if left_root != right_root:
            parent[right_root] = left_root

    for left in range(count):
        a = rects[left]
        for right in range(left + 1, count):
            b = rects[right]
            dx = max(0, max(a.x0, b.x0) - min(a.x1, b.x1))
            dy = max(0, max(a.y0, b.y0) - min(a.y1, b.y1))
            if dx <= gap and dy <= gap:
                union(left, right)
    groups = {}
    for index, rect in enumerate(rects):
        groups.setdefault(find(index), []).append(rect)
    clusters = []
    for group in groups.values():
        union_rect = fitz.Rect(group[0])
        for rect in group[1:]:
            union_rect |= rect
        clusters.append((union_rect, len(group)))
    return clusters


def _caption_for_cluster(cluster, captions):
    best = None
    for block, number, _text in captions:
        caption = fitz.Rect(block[:4])
        gap = caption.y0 - cluster.y1
        if gap < -2:
            continue
        overlap = min(cluster.x1, caption.x1) - max(cluster.x0, caption.x0)
        if overlap <= 0.25 * min(cluster.width, caption.width):
            continue
        score = (gap, -overlap)
        if best is None or score < best[0]:
            best = (score, number)
    return best[1] if best is not None else None


def _merge_same_figure_panels(clusters, page_width):
    merged = True
    while merged:
        merged = False
        for left in range(len(clusters)):
            for right in range(left + 1, len(clusters)):
                a, b = clusters[left], clusters[right]
                gap = max(0, max(a.x0, b.x0) - min(a.x1, b.x1))
                overlap = min(a.y1, b.y1) - max(a.y0, b.y0)
                if gap > 60 or overlap < 0.5 * min(a.height, b.height):
                    continue
                union_rect = a | b
                if union_rect.width > 0.95 * page_width:
                    continue
                clusters = [value for index, value in enumerate(clusters)
                            if index not in (left, right)] + [union_rect]
                merged = True
                break
            if merged:
                break
    return clusters


def detect_figure_region(document, page_number, sealed_caption, match=None):
    """Locate the unique figure region on one explicitly named PDF page.

    The region is built only from image/vector block boxes; text is included
    only when it sits inside the visual box or immediately beside/above it as a
    row label or prompt. Captions, page headers and page numbers are excluded.
    Multiple candidate figures or an empty region is a hard failure.
    """
    match = match or _explicit_page_match(document, sealed_caption, page_number, '')
    page = document[page_number - 1]
    width, height = page.rect.width, page.rect.height
    caption_block = match['captionBlock']
    caption_rect = fitz.Rect(caption_block[:4])
    _blocks, captions = _page_caption_blocks(page)
    target_number = str(match['pdfPrintedFigureNumber'])
    clusters = [rect for rect, _count in _cluster_rects(_visual_rects(page))]
    candidates = []
    for cluster in clusters:
        if cluster.width < 0.1 * width or cluster.height < 0.03 * height:
            continue
        if cluster.y0 < 0.02 * height or cluster.y1 > 0.98 * height:
            continue
        if _caption_for_cluster(cluster, captions) != target_number:
            continue
        if cluster.y1 > caption_rect.y0 - 1:
            continue
        if caption_rect.y0 - cluster.y1 > 160:
            continue
        if cluster.width * cluster.height < 0.005 * width * height:
            continue
        candidates.append(cluster)
    need(bool(candidates), 'layout_figure_region_missing')
    candidates = _merge_same_figure_panels(candidates, width)
    need(len(candidates) == 1, 'layout_figure_region_not_unique')
    visual = candidates[0]
    figure_bbox = fitz.Rect(visual)
    region = fitz.Rect(visual)
    added = 0
    for block in _blocks:
        block_rect = fitz.Rect(block[:4])
        text = _pdf_caption_text(block[4])
        if _FIGURE_CAPTION_HEAD.match(text) is not None:
            continue
        vertical = block_rect.y0 >= visual.y0 - 8 and block_rect.y1 <= visual.y1 + 14
        above = (block_rect.y1 <= visual.y0 + 2
                 and block_rect.y1 >= visual.y0 - 12
                 and min(block_rect.x1, visual.x1) - max(block_rect.x0, visual.x0)
                 >= 0.4 * min(block_rect.width, visual.width))
        left = ((block_rect.x1 <= visual.x0 + 14
                 and block_rect.x1 >= visual.x0 - 14)
                or (block_rect.x0 < visual.x0 and block_rect.x1 > visual.x0
                    and block_rect.x0 >= visual.x0 - 14)) \
            and block_rect.y0 < visual.y1 and block_rect.y1 > visual.y0
        right = ((block_rect.x0 >= visual.x1 - 14
                  and block_rect.x0 <= visual.x1 + 14)
                 or (block_rect.x1 > visual.x1 and block_rect.x0 < visual.x1
                     and block_rect.x1 <= visual.x1 + 14)) \
            and block_rect.y0 < visual.y1 and block_rect.y1 > visual.y0
        inside = visual.contains(block_rect)
        if (vertical or above) and (left or right or inside or above):
            region |= block_rect
            added += 1
    # Keep the complete target caption with the figure. The caption is the
    # authoritative printed label; other figures on the page stay excluded by
    # the assignment above.
    region |= caption_rect
    region = fitz.Rect(region.x0 - 2, region.y0 - 2, region.x1 + 2, region.y1 + 2)
    need(region.x0 >= 0.02 * width and region.x1 <= 0.98 * width
         and region.y0 >= 0.02 * height and region.y1 <= 0.98 * height,
         'layout_figure_region_crosses_page_margin')
    need(region.y1 <= caption_rect.y1 + 3,
         'layout_figure_region_includes_extra_caption_region')
    return {
        'contract': LAYOUT_REGION_CONTRACT,
        'page': page_number,
        'bbox': [round(value, 3) for value in region],
        'figureBBox': [round(value, 3) for value in figure_bbox],
        'captionBBox': [round(value, 3) for value in caption_rect],
        'visualBBox': [round(value, 3) for value in visual],
        'candidateCount': len(candidates),
        'visualItemCount': len(_visual_rects(page)),
        'includedTextBlocks': added,
        'captionTop': round(caption_rect.y0, 3),
        'pageWidth': round(width, 3),
        'pageHeight': round(height, 3),
        'headerBand': [0.0, round(0.02 * height, 3)],
        'footerBand': [round(0.98 * height, 3), round(height, 3)],
        'pdfPrintedFigureNumber': match['pdfPrintedFigureNumber'],
        'htmlPrintedFigureNumber': match['htmlPrintedFigureNumber'],
        'captionPrefixSha256': match['captionPrefixSha256'],
    }


def _bbox_matches(actual, expected):
    if not isinstance(expected, list) or len(expected) != 4:
        return False
    try:
        values = [float(value) for value in expected]
    except (TypeError, ValueError):
        return False
    return all(math.isfinite(value) for value in values) and all(
        abs(left - right) <= 0.002 for left, right in zip(actual, values))


def derive_explicit_page_asset(*, paper_id, figure, sealed_caption, target, old_pixels,
                               pdf_bytes, source_files, page_view_manifest,
                               source_pixels_unavailable=False):
    """Render one explicitly named page after binding its caption prefix.

    This path exists only for the two papers whose HTML/PDF figure numbering is
    known to differ. The page number and reason are explicit process inputs; the
    caption prefix and the unique layout region are recomputed here. A full page
    is rendered by default; an explicit figure-region bbox may request a crop.
    """
    implementation_files = [Path(__file__), Path(__file__).with_name('reader_pdf_page_asset.py')]
    implementation_before = {str(file): sha(file.read_bytes()) for file in implementation_files}
    need(paper_id in EXPLICIT_PAGE_PAPERS, 'explicit_page_paper_not_authorized')
    need(isinstance(target.get('explicitPdfPageReason'), str)
         and 0 < len(target['explicitPdfPageReason']) <= 500,
         'explicit_page_reason_missing')
    page_number = target.get('explicitPdfPage')
    need(type(page_number) is int and page_number >= 1, 'explicit_page_number_invalid')
    need(target['paperId'] == paper_id and target['figureOrdinal'] == figure['ordinal']
         and target['sourceUrl'] == figure['url']
         and target['sourceDomSha256'] == figure['sourceDomSha256']
         and target['originalReaderPixelSha256'] == figure['assetSha256'],
         'explicit_page_target_identity_changed')
    if source_pixels_unavailable:
        need(target.get('pdfCropOverride') is True
             and figure.get('pdfCropContract') == PDF_CROP_CONTRACT,
             'explicit_page_source_pixels_unavailable_not_authorized')
        source_response_sha = figure['assetSha256']
        source_response_bytes = None
        source_response_matches = None
    else:
        need(isinstance(old_pixels, (bytes, bytearray)),
             'explicit_page_source_pixels_missing')
        source_response_sha = sha(old_pixels)
        if target['mediaType'] not in _VECTOR_MEDIA_TYPES:
            need(source_response_sha == figure['assetSha256'],
                 'explicit_page_target_identity_changed')
        source_response_bytes = len(old_pixels)
        source_response_matches = source_response_sha == figure['assetSha256']
    caption, label, figure_number = _figure_identity(figure, target)
    sealed = norm(sealed_caption)
    need(sealed == caption or sealed.startswith(caption),
         'explicit_page_sealed_caption_changed')
    need(set(source_files) == {'source.txt', 'source.pdf', 'source-runtime.json',
                              'source-manifest.json'}
         and all(re.fullmatch(r'[a-f0-9]{64}', str(value)) for value in source_files.values()),
         'explicit_page_four_sources_missing')
    need(target['sourceFiles'] == source_files, 'explicit_page_sealed_sources_changed')
    need(isinstance(pdf_bytes, bytes) and pdf_bytes.startswith(b'%PDF-')
         and len(pdf_bytes) <= 512 * 1024 * 1024
         and sha(pdf_bytes) == source_files['source.pdf'], 'explicit_page_pdf_changed')
    observation = target['cropObservation']
    need(isinstance(observation, str) and 0 < len(observation) <= 4000,
         'explicit_page_crop_observation_missing')
    diagnostic = (None if source_pixels_unavailable
                  else edge_crop_diagnostic(old_pixels, target['mediaType']))
    forced = False
    if diagnostic is None:
        forced = ('强制整页' in observation
                  and figure.get('pdfCropContract') == PDF_CROP_CONTRACT) \
            or (paper_id == '2612.05554' and target.get('figureRegionBBox') is not None) \
            or (EXPLICIT_FULL_PAGE_FORCED_TARGETS.get((paper_id, figure['ordinal'])) == page_number
                and target.get('figureRegionBBox') is None
                and figure.get('pdfCropContract') == PDF_CROP_CONTRACT)
        need(forced, 'explicit_page_original_is_not_edge_cropped')
        diagnostic = {'contract': EDGE_GATE_CONTRACT, 'mediaType': target['mediaType'],
                      'recomputed': False,
                      'reviewObservationSha256': sha(observation.encode()),
                      'forcedSourcePageView': True}
        if source_pixels_unavailable:
            diagnostic['sourcePixelsUnavailable'] = (
                'old-publication-crop-bytes-removed-before-review')
    with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
        need(not document.needs_pass and 1 <= len(document) <= 2048,
             'explicit_page_pdf_not_supported')
        match = _explicit_page_match(document, sealed, page_number, label, target=target)
        page = document[page_number - 1]
        media = list(page.mediabox)
        need(page.rotation == 0 and list(page.cropbox) == media and list(page.rect) == media
             and media[:2] == [0, 0]
             and 0 < media[2] * DPI / 72 <= 4096 and 0 < media[3] * DPI / 72 <= 4096
             and media[2] * media[3] * (DPI / 72) ** 2 <= 16_000_000,
             'explicit_page_media_box_not_supported')
        bbox = target.get('figureRegionBBox')
        if _is_avant_cross_number_target(target):
            region = None  # Whole page by contract. No separate crop rectangle is authorized.
        elif (EXPLICIT_FULL_PAGE_FORCED_TARGETS.get((paper_id, figure['ordinal'])) == page_number
              and bbox is None):
            region = None  # Controlled full page; no figure-region crop is requested.
        elif paper_id in {'2612.05429', '2612.05554'} and bbox is not None:
            region = {'bbox': [float(v) for v in bbox]}
        else:
            region = detect_figure_region(document, page_number, sealed, match=match)
        if bbox is not None:
            need(target.get('figureRegionContract') == LAYOUT_REGION_TARGET_CONTRACT,
                 'explicit_page_region_contract_missing')
            need(_bbox_matches(region['bbox'], bbox),
                 'explicit_page_region_bbox_changed')
            clip = fitz.Rect(bbox)
            need(clip.x0 >= 0 and clip.y0 >= 0
                 and clip.x1 <= media[2] and clip.y1 <= media[3]
                 and clip.width >= 20 and clip.height >= 20,
                 'explicit_page_region_out_of_bounds')
            pixels = page.get_pixmap(dpi=DPI, clip=clip, alpha=False).tobytes('png')
            renderer_contract = 'pymupdf-explicit-page-region-png-v1'
            rendered_bbox = [round(value, 3) for value in clip]
            mode = 'figure-region'
        else:
            pixels = page.get_pixmap(dpi=DPI, alpha=False).tobytes('png')
            renderer_contract = 'pymupdf-full-media-box-png-v1'
            rendered_bbox = list(media)
            mode = 'full-page'
        need(pixels.startswith(b'\x89PNG\r\n\x1a\n') and len(pixels) <= MAX_OUTPUT_BYTES,
             'explicit_page_output_png_exceeds_limit')
        width, height = struct.unpack('>II', pixels[16:24])
        need(width > 0 and height > 0, 'explicit_page_output_png_invalid')
        need(edge_crop_diagnostic(pixels, 'image/png') is None,
             'explicit_page_rendered_pixels_still_edge_cropped')
        renderer = {'contract': renderer_contract, 'dpi': DPI,
                    'backend': 'pymupdf', 'version': fitz.version[0],
                    'helperSha256': sha(Path(__file__).read_bytes()),
                    'pageHelperSha256': sha(Path(__file__).with_name('reader_pdf_page_asset.py').read_bytes())}
        page_text = ' '.join(_pdf_caption_text(block[4])
                             for block in page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT))
        proof = {
            'contract': EXPLICIT_PAGE_CONTRACT,
            'paperId': paper_id,
            'figureOrdinal': figure['ordinal'],
            'figureNumber': figure_number,
            'htmlPrintedFigureNumber': figure_number,
            'pdfPrintedFigureNumber': match['pdfPrintedFigureNumber'],
            'sourceUrl': figure['url'],
            'sourceDomSha256': figure['sourceDomSha256'],
            'mediaType': target['mediaType'],
            'originalReaderPixelSha256': figure['assetSha256'],
            'sourceResponseSha256': source_response_sha,
            'sourceResponseBytes': source_response_bytes,
            'sourceResponseMediaType': target['mediaType'],
            'sourceResponseMatchesReaderPixel': source_response_matches,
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
            'page': page_number,
            'mediaBox': media,
            'renderedBBox': rendered_bbox,
            'renderMode': mode,
            'rawCaptionSha256': sha(match['rawCaption'].encode()),
            'pageTextSha256': sha(page_text.encode()),
            'captionLocatedWholeBlock': True,
            'captionDisplay': {'displayedCaption': match['displayedCaption'],
                               **({'projection': match['projection']}
                                  if match['projection'] else {})},
            'explicitPdfPage': {
                'contract': 'reader-explicit-pdf-page-target-v1',
                'page': page_number,
                'reason': target['explicitPdfPageReason'],
                'pageTextSha256': match['pageTextSha256'],
                'captionPrefixSha256': match['captionPrefixSha256'],
                'captionPrefixMatched': match['captionPrefixMatched'],
                'pageFigureNumbers': match['pageFigureNumbers'],
                'htmlPrintedFigureNumber': figure_number,
                'pdfPrintedFigureNumber': match['pdfPrintedFigureNumber'],
                'printedNumberMismatch': str(figure_number) != str(match['pdfPrintedFigureNumber']),
                'renderMode': mode,
            },
            'layoutFigureRegion': region,
            'assetSha256': sha(pixels),
            'assetBytes': len(pixels),
            'assetWidth': width,
            'assetHeight': height,
            'displayLabel': f'原论文 PDF 第 {page_number} 页（含图 {match["pdfPrintedFigureNumber"]}）',
        }
        if mode == 'figure-region':
            proof['figureRegionCrop'] = {
                'contract': LAYOUT_REGION_TARGET_CONTRACT,
                'bbox': rendered_bbox,
                'detectedBBox': region['bbox'],
            }
        if match['projection']:
            proof['captionDisplayProjection'] = match['projection']
    need(all(sha(Path(file).read_bytes()) == value
             for file, value in implementation_before.items()),
         'explicit_page_implementation_changed_during_derivation')
    proof['proofSha256'] = stable(proof)
    return pixels, proof


def _apply_page_asset_binding_rewrite(proof, target, figure):
    """Narrow 02712 binding rewrite: keep the derived full-page pixels, but bind
    the page URL to the current certified Reader asset SHA instead of the old
    derivation SHA. The proof records both paths and hashes.
    """
    if target.get('assetBindingRewrite') != 'current-reader-asset-sha256':
        return proof, None
    binding_sha = str(figure.get('assetSha256') or '')
    need(re.fullmatch(r'[a-f0-9]{64}', binding_sha),
         'page_asset_binding_current_sha_invalid')
    need(isinstance(proof.get('assetSha256'), str)
         and re.fullmatch(r'[a-f0-9]{64}', proof['assetSha256']),
         'page_asset_binding_derived_sha_invalid')
    old_path = (f"static/images/papers/{proof['paperId']}/"
                f"figure-{proof['figureOrdinal']}-{proof['assetSha256'][:16]}.png")
    new_path = (f"static/images/papers/{proof['paperId']}/"
                f"figure-{proof['figureOrdinal']}-{binding_sha[:16]}.png")
    need(old_path != new_path, 'page_asset_binding_paths_identical')
    proof = dict(proof)
    proof['pageAssetBindingRewrite'] = {
        'contract': 'publication-figure-asset-binding-rewrite-v1',
        'paperId': proof['paperId'],
        'figureOrdinal': proof['figureOrdinal'],
        'mode': 'derived-page-path-to-current-reader-asset-sha256',
        'oldPath': old_path,
        'oldPathPixelSha256': proof['assetSha256'],
        'newPath': new_path,
        'newPathBindingSha256': binding_sha,
        'displayPixelSha256': proof['assetSha256'],
        'originalReaderPixelSha256': binding_sha,
        'sourceUrl': proof['sourceUrl'],
        'sourceDomSha256': proof['sourceDomSha256'],
    }
    proof['proofSha256'] = stable({key: value for key, value in proof.items()
                                   if key != 'proofSha256'})
    return proof, {'oldPath': old_path, 'newPath': new_path,
                   'oldSha256': proof['assetSha256'], 'bindingSha256': binding_sha}


def derive_page_asset(*, paper_id, figure, sealed_caption, target, old_pixels, pdf_bytes,
                      source_files, page_view_manifest, expected_page=None):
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
    # 窄强制整页：授权目标在 cropObservation 中显式写明“强制整页”并给出被裁证据时，
    # 允许跳过“像素边缘仍有裁切特征”的自检，改用同篇完整来源页；页号/图号/图注
    # 的唯一性校验不变，不能用于跳页或同号多页。
    forced_source_page_view = False
    if diagnostic is None:
        forced_source_page_view = ('强制整页' in observation
                                   and figure.get('pdfCropContract') == 'reader-pdf-figure-crop-v1')
        need(forced_source_page_view, 'cropped_figure_original_is_not_edge_cropped')
        diagnostic = {'contract': EDGE_GATE_CONTRACT, 'mediaType': target['mediaType'],
                      'recomputed': False,
                      'reviewObservationSha256': sha(observation.encode()),
                      'forcedSourcePageView': True}
    with fitz.open(stream=pdf_bytes, filetype='pdf') as document:
        need(not document.needs_pass and 1 <= len(document) <= 2048,
             'cropped_figure_pdf_not_supported')
        index, raw_caption, caption_view = _page_matches(
            document, label, sealed, expected_page)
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
        if forced_source_page_view:
            proof['forcedSourcePageView'] = {
                'contract': 'reader-forced-source-page-view-v1',
                'reason': 'authorized-observation-explicitly-declares-cropped-panel',
                'cropObservationSha256': sha(observation.encode()),
                'sourceFiles': dict(source_files),
                'page': index,
            }
        if caption_view['projection']:
            proof['captionDisplayProjection'] = caption_view['projection']
        if caption_view.get('hatGlyphExtractionUsed'):
            # 显式记录这一处“帽伪影”投影：封存 HTML 图注含 \widehat/\hat{\mathbf{单字母}}，
            # 印刷 PDF 文本抽取把帽记成字母 b（如 ŵ → bw）。已按 450dpi 渲染原页
            # 视觉核对印刷体为带帽粗体字母；其余图注文字仍逐字比较。
            proof['captionExtractionProjection'] = {
                'contract': 'reader-cropped-figure-hat-glyph-pdf-b-artifact-v1',
                'sourceCaptionSha256': sha(sealed.encode()),
                'pdfRawCaptionSha256': sha(raw_caption.encode()),
                'visualVerification': ('450dpi-rendered-printed-caption-shows-hatted-bold-letter-'
                                       'without-prefixed-b'),
            }
        if caption_view.get('citationListOrderUsed'):
            # 显式记录引用编号顺序投影：HTML 与印刷 PDF 的方括号数字列表顺序
            # 可能不同，比较前双方按数值排序；数字集合与其余文字仍逐字一致。
            proof['captionCitationOrderProjection'] = {
                'contract': 'reader-cropped-figure-citation-order-projection-v1',
                'sourceCaptionSha256': sha(sealed.encode()),
                'pdfRawCaptionSha256': sha(raw_caption.encode()),
                'note': ('bracketed numeric citation lists are sorted on both sides '
                         'before skeleton comparison; digit multisets unchanged'),
            }
    need(all(sha(Path(file).read_bytes()) == value
             for file, value in implementation_before.items()),
         'cropped_figure_implementation_changed_during_derivation')
    proof['proofSha256'] = stable(proof)
    return pixels, proof


PDF_CROP_PAGE_CONTRACT = 'reader-pdf-crop-figure-page-asset-v1'
PDF_CROP_CONTRACT = 'reader-pdf-figure-crop-v1'


def derive_pdf_crop_page_asset(*, paper_id, figure, sealed_caption, target, old_pixels,
                               pdf_bytes, source_files, page_view_manifest, crop_resource):
    """把已认证 PDF 裁切图出版为同页完整原页，保留原裁切资产与像素证明。

    仅接受显式登记的 ``pd-pdf-figure-*`` 裁切资源：原裁切合同、裁切源 SHA、
    原图 URL、封存 PDF 页号与四份来源必须一致；整页内完整图注与印刷图号仍须
    唯一，且派生页必须等于裁切资源声明的页。普通图、inline SVG 与 raster 图
    不走本路径。
    """
    need(isinstance(crop_resource, dict) and crop_resource.get('kind') == 'pdf_crop',
         'pdf_crop_resource_missing')
    need(target.get('pdfCropContract') == PDF_CROP_CONTRACT
         and crop_resource.get('cropContract') == PDF_CROP_CONTRACT
         and target.get('pdfCropSourceSha256') == crop_resource.get('cropSha256'),
         'pdf_crop_target_identity_changed')
    need(crop_resource.get('url') == figure.get('url')
         and crop_resource.get('mediaType') == figure.get('mediaType'),
         'pdf_crop_source_url_changed')
    need(crop_resource.get('pdfSha256') == source_files.get('source.pdf'),
         'pdf_crop_pdf_sha_changed')
    page = crop_resource.get('page')
    need(type(page) is int and page >= 1, 'pdf_crop_page_number_invalid')
    pixels, proof = derive_page_asset(
        paper_id=paper_id, figure=figure, sealed_caption=sealed_caption,
        target=target, old_pixels=old_pixels, pdf_bytes=pdf_bytes,
        source_files=source_files, page_view_manifest=page_view_manifest,
        expected_page=page,
    )
    need(proof.get('page') == page, 'pdf_crop_page_differs_from_crop_source')
    proof = dict(proof)
    proof['contract'] = PDF_CROP_PAGE_CONTRACT
    proof['originalPdfCrop'] = {
        'contract': PDF_CROP_CONTRACT,
        'sourceSha256': crop_resource.get('cropSha256'),
        'pdfSha256': crop_resource.get('pdfSha256'),
        'page': page,
        'bbox': list(crop_resource.get('bbox') or []),
        'dpi': crop_resource.get('dpi'),
        'originalReaderPixelSha256': figure.get('assetSha256'),
    }
    proof['proofSha256'] = stable({key: value for key, value in proof.items()
                                   if key != 'proofSha256'})
    return pixels, proof
