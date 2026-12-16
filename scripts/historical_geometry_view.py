"""历史单篇图审拒稿的出版展示。只处理调用方重放的同篇来源，不写暂存或凭证。"""
import base64
import hashlib
import json
import re
import sys

import fitz

from runtime_guard import require_external_runtime
from figure_crop_quality_gate import assess_figure_crop_edge_quality
from publish_common import parse_markdown_images
from reader_pdf_page_asset import derive_page_asset, norm, stable
from reader_cropped_figure_page_asset import _page_matches, derive_pdf_crop_page_asset
from pdf_figure_table_extract import render_pdf_figure_crop_png


def check(ok, reason):
    if not ok:
        raise ValueError('历史原页展示被拒绝：' + reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def one(entries, message):
    data = list(entries)
    check(len(data) == 1, message)
    return data[0]


def verify_model_position(cp, error, position):
    check(error.get('type') == 'model_content', '需要真实的图片内容拒稿')
    units = cp['result']['reviewEvidence']['units']
    rejected = one((u for u in units if u['passed'] is False), '无法定位唯一被拒图')
    check(rejected['evidence']['pagePosition'] == position and rejected['decisionEventId']
          and any(e['eventId'] == rejected['decisionEventId'] and e['stage'] == 'publish.figure'
                  and e['outcome'] == 'completed' for e in rejected['events']), '模型拒稿与图片位置不符')


def caption_intersection(args, resource, target, key):
    """模型明确指出图注被切断时，要求封存裁切下边实际穿过同一完整图注首词。"""
    pdf = args['pdf_bytes']
    n = target['printedFigureNumber']
    with fitz.open(stream=pdf, filetype='pdf') as doc:
        check(not doc.needs_pass and 1 <= len(doc) <= 2048, 'PDF 不支持重放')
        index, raw, match = _page_matches(doc, str(n), target['caption'])
        check(index == resource['page'] and match['wholeBlock'] and bool(raw), '缺唯一原页及整段印刷图注')
        pg = doc[index - 1]
        media = list(pg.mediabox)
        check(pg.rotation == 0 and media == list(pg.cropbox) == list(pg.rect)
              and media[:2] == [0, 0] and 0 < media[2] <= 2048 and 0 < media[3] <= 2048
              and 4 * media[2] * media[3] <= 16000000, '原页几何不支持')
        block = one((b for b in pg.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT) if b[4] == raw),
                    '印刷图注所在位置不唯一')
        check(re.match(r'^(?:Figure|Fig\.)\s+' + str(n) + r'[.:]\s', norm(raw)), '图注没有唯一印刷号')
        word = one((w for w in pg.get_text('words', flags=fitz.TEXTFLAGS_TEXT)
                    if w[5] == block[5] and w[6:8] == (0, 0)), '图注首词定位失败')
        left, top, right, bottom = resource['bbox']
        check(word[4] in ('Figure', 'Fig.') and left <= word[0] < word[2] <= right
              and top < word[1] < bottom < word[3] and block[1] < bottom < block[3],
              '原裁切底边没有切穿图注首词')
        pixels = pg.get_pixmap(dpi=144, alpha=False).tobytes('png')
        check(pixels.startswith(b'\x89PNG\r\n\x1a\n') and len(pixels) <= 8 * 1024 * 1024, '完整页超限')
        proof = dict(contract='historical-pdf-caption-intersection-v1', paperId=args['paper_id'],
                     figureOrdinal=target['figureOrdinal'], figureNumber=n, originalAttemptSha256=key,
                     sourceDomSha256=target['sourceDomSha256'], originalReaderPixelSha256=sha(args['old_pixels']),
                     sourceUrl=target['sourceUrl'], sourceFiles=args['source_files'], page=index,
                     originalPdfCrop={k: resource[k] for k in ('cropContract', 'cropSha256', 'page', 'bbox', 'dpi')},
                     rawCaptionSha256=sha(raw.encode()), captionSha256=target['captionSha256'],
                     firstWordBounds=list(word[:4]), pageTextSha256=sha(pg.get_text().encode()),
                     mediaBox=media, renderer={'version': fitz.VersionBind, 'dpi': 144}, assetSha256=sha(pixels))
        proof['proofSha256'] = stable(proof)
        return pixels, proof


def derive(packet):
    # 不接受调用方提供的自由裁切框、页号、替换文字或待发布图片。
    check(set(packet) == {'paperId', 'issue', 'attempt', 'oldPage', 'oldAsset',
                          'sourceFiles', 'pdf', 'figure', 'dom'}, '输入字段不符')
    aid = packet['paperId'].removeprefix('arxiv:')
    check(re.fullmatch(r'\d{4}\.\d{4,5}', aid) and packet['paperId'] == 'arxiv:' + aid, '论文身份无效')
    issue = packet['issue']
    raw = base64.b64decode(packet['attempt'], validate=True)
    check(sha(raw) == issue['attemptFileSha256'], '原始拒稿字节变化')
    cp = json.loads(raw)
    body = dict(cp)
    key = body.pop('checkpointSha256')
    check(key == stable(body) and cp['unit'] == issue['unit'] == 'images'
          and cp['identity'] == issue['path'] and cp['result']['passed'] is False
          and cp['index'] == 0 and issue['paperId'] == packet['paperId']
          and issue['kind'] == 'content', '只接受真实内容拒稿')
    index, error = one(((i, z) for i, z in enumerate(cp['result']['issues'])
                        if z['severity'] == 'error'), '必须是单一几何拒稿')
    text = error['description']
    check(issue['key'] == f'{key}:{index}' and issue['description'] == text,
          '原始拒稿描述或位置变化')
    old_page = base64.b64decode(packet['oldPage'], validate=True)
    markdown = old_page.decode('utf-8')
    images = [{'alt': im['alt'], 'url': im['url']} for im in parse_markdown_images(markdown)]
    check(issue['pageSha256'] == sha(old_page) and cp['inputSha256'] == issue['inputSha256']
          == stable({'pageSha256': sha(old_page), 'images': images}), '图片或相邻文字发生变化')
    fig, dom = packet['figure'], packet['dom']
    resource = one(dom['images'], '仅支持唯一来源图')
    ordinal = fig['ordinal']
    check(type(ordinal) is int and ordinal > 0 and dom['ordinal'] == ordinal
          and dom['sourceDomSha256'] == fig['sourceDomSha256']
          and dom['label'] == fig['label'] and norm(dom['caption']) == norm(fig['caption']),
          '图号、图注或来源定位不同')
    old = base64.b64decode(packet['oldAsset'], validate=True)
    check(old.startswith(b'\x89PNG\r\n\x1a\n') and sha(old) == fig['assetSha256'],
          '原 Reader 像素不同')
    prefix = f'/audio-research-portal/images/papers/{aid}/figure-{ordinal}-'
    url = prefix + sha(old)[:16] + '.png'
    position, image = one(((i, im) for i, im in enumerate(images, 1) if im['url'] == url),
                          '原图在页面中应仅出现一次')
    check(markdown.count(url) == 1, '原图存在其他引用')
    args = dict(paper_id=aid, figure=fig, old_pixels=old,
                pdf_bytes=base64.b64decode(packet['pdf'], validate=True),
                source_files=packet['sourceFiles'])
    if resource.get('kind') == 'pdf_crop':
        expected = f'图片 {position}（{url}）疑似裁切残缺：'
        preflight = text.startswith(expected)
        if preflight:
            check(not assess_figure_crop_edge_quality(old, check_horizontal=False)['ok'], '预检边缘拒稿不能重现')
        else:
            verify_model_position(cp, error, position)
            check(text.startswith('图片底部边缘图注文字被拦腰切断') and '裁切残缺' in text,
                  '没有明确的图注被裁拒稿')
        check(resource['cropContract'] == 'reader-pdf-figure-crop-v1' and resource['url'] == fig['url']
              and resource['mediaType'] == fig['mediaType'] == 'image/png'
              and sha(args['pdf_bytes']) == packet['sourceFiles']['source.pdf']
              and render_pdf_figure_crop_png(args['pdf_bytes'], resource['page'],
                                             resource['bbox'], resource['dpi']) == old,
              '无法从封存 PDF 重现原始裁切')
        check(fig['pdfCropSourceSha256'] == resource['cropSha256']
              and fig['pdfCropContract'] == resource['cropContract']
              and resource['page'] > 0 and resource['pdfSha256'] == packet['sourceFiles']['source.pdf'],
              '原 PDF 裁切来源不符')
        label = re.fullmatch(r'(?:Figure|Fig\.?)\s+([1-9]\d*)[:.]?', norm(fig['label']))
        check(label, '无法绑定唯一印刷图号')
        target = dict(paperId=aid, figureOrdinal=ordinal, sourceUrl=fig['url'],
                      sourceDomSha256=fig['sourceDomSha256'], originalReaderPixelSha256=sha(old),
                      mediaType=resource['mediaType'], printedFigureNumber=int(label[1]),
                      caption=norm(fig['caption']), captionSha256=sha(norm(fig['caption']).encode()),
                      cropObservation=text, sourceFiles=packet['sourceFiles'],
                      pdfCropContract=fig['pdfCropContract'], pdfCropSourceSha256=fig['pdfCropSourceSha256'])
        if not preflight:
            pixels, proof = caption_intersection(args, resource, target, key)
        else:
            pixels, proof = derive_pdf_crop_page_asset(
                crop_resource=resource, sealed_caption=dom['caption'], target=target,
                page_view_manifest={'source': 'historical-direct-review', 'sha256': key}, **args)
            check(proof['captionLocatedWholeBlock'] and not proof['captionPrefixOfSealed']
                  and proof['cropDiagnostic']['recomputed'] and 'forcedSourcePageView' not in proof,
                  '完整原图注与真实边缘证据不足')
    else:
        check(resource.get('kind') == 'inline_svg' and error.get('type') == 'model_content'
              and re.match(r'^图片(?:顶部|底部|左侧|右侧)?边缘裁切残缺[：:]', text),
              '非明确的内联 SVG 裁切拒稿')
        verify_model_position(cp, error, position)
        rendered = derive_page_asset(resource=resource, **args)
        check(rendered is not None, '原 SVG 没有已验证的布局或依赖故障')
        pixels, proof = rendered
        check(not proof['captionLimited'] and proof['dependencyFailure'], 'SVG 缺完整图注或故障证据')
    check(proof['sourceFiles'] == packet['sourceFiles'] and proof['originalReaderPixelSha256'] == sha(old)
          and proof['assetSha256'] == sha(pixels) != sha(old)
          and proof['proofSha256'] == stable({k: v for k, v in proof.items() if k != 'proofSha256'})
          and assess_figure_crop_edge_quality(pixels, check_horizontal=False)['ok'], '派生页证据或边缘检查不符')
    number = proof['figureNumber']
    check(type(number) is int and number >= 1, '不支持的印刷编号')
    note = f'原论文 PDF 第 {proof["page"]} 页，本文讨论 Figure {number}（完整原页）'
    new_url = prefix + sha(pixels)[:16] + '.png'
    original = f'![{image["alt"]}]({url})'
    changed = f'![{note}。{image["alt"]}]({new_url})'
    caption = one((line for line in markdown.splitlines() if line.startswith(f'*论文图 {ordinal}：')),
                  '页面图注不唯一')
    check(markdown.count(original) == 1 and markdown.count(caption) == 1
          and markdown.split(original)[1].startswith('\n\n' + caption + '\n')
          and caption.endswith(f'（原论文 Figure {number}）。*'), '原始四段插图的对应关系不符')
    new_caption = caption[:-1] + note + '。*'
    updated = markdown.replace(original, changed).replace(caption, new_caption)
    check(updated.replace(changed, original).replace(new_caption, caption) == markdown
          and updated.count(new_url) == 1, '出版图变更范围不唯一')
    parsed = [{'alt': i['alt'], 'url': i['url']} for i in parse_markdown_images(updated)]
    images[position - 1] = {'alt': note + '。' + image['alt'], 'url': new_url}
    check(parsed == images, '其它图片被改动')
    return {'page': base64.b64encode(updated.encode()).decode(),
            'asset': base64.b64encode(pixels).decode(), 'pagePosition': position, 'proof': proof}


if __name__ == '__main__':
    require_external_runtime('historical_geometry_view.py')
    print(json.dumps(derive(json.load(sys.stdin)), ensure_ascii=False, separators=(',', ':')))
