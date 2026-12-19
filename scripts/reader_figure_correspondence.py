"""Resolve figure labels against captions in an already authenticated PDF."""
import hashlib
import re
import unicodedata

_LABEL = re.compile(r'(?im)^[ \t]*(?:fig(?:ure)?\.?)\s*(\d+)(?:\s*[:.：|]\s*|\s+)')


def _letters(value):
    return re.sub('[^a-z0-9]', '', unicodedata.normalize('NFKC', value).lower())


def locate(figures, pages):
    entries = []
    for page, text in enumerate(pages, 1):
        labels = list(_LABEL.finditer(text))
        for index, match in enumerate(labels):
            stop = labels[index + 1].start() if index + 1 < len(labels) else len(text)
            entries.append((page, int(match[1]), _letters(text[match.end():min(stop, match.end()+800)])))
    out = []
    for position, item in enumerate(figures, 1):
        caption = item.get('caption') or ''
        label = _LABEL.match(item.get('label', '').strip().rstrip(':：.') + ':')
        head = _LABEL.match(caption)
        if not label or not head or head[1] != label[1]:
            continue
        prefix = _letters(caption[head.end():])[:60]
        matches = [(p, n) for p, n, text in entries if len(prefix) >= 25 and text.startswith(prefix)]
        record = dict(readerOrdinal=item['ordinal'], articlePosition=position, htmlNumber=int(label[1]),
                      captionSha256=hashlib.sha256(caption.encode()).hexdigest(),
                      sourceDomSha256=item.get('sourceDomSha256'), matchCount=len(matches))
        if len(matches) == 1:
            record.update(pdfPage=matches[0][0], pdfNumber=matches[0][1])
        out.append(record)
    return out


def sealed_locations(figures, raw, expected_sha):
    import pymupdf
    try:
        pymupdf.TOOLS.mupdf_display_errors(False)
        pymupdf.TOOLS.mupdf_display_warnings(False)
    except Exception:
        pass
    if hashlib.sha256(raw).hexdigest() != expected_sha:
        raise ValueError('封存 PDF 摘要不一致，无法核对图号')
    with pymupdf.open(stream=raw, filetype='pdf') as doc:
        return locate(figures, (page.get_text('text') for page in doc))


def project_direct_labels(article, figures, locations):
    lines = article.splitlines(keepends=True)
    for record in locations:
        item = figures[record['articlePosition'] - 1]
        if (item['ordinal'] != record['readerOrdinal']
                or item.get('sourceDomSha256') != record['sourceDomSha256']
                or hashlib.sha256(item['caption'].encode()).hexdigest() != record['captionSha256']):
            raise ValueError('展示图与原图身份不同')
        url = item.get('url', '')
        if not url.startswith('https://arxiv.org/html/'):
            continue
        indexes = [i for i, line in enumerate(lines) if '![' in line and '](' + url + ')' in line]
        if not indexes:
            continue  # Derived assets have their own verified projection.
        if len(indexes) != 1:
            raise ValueError('正文直连图位置不唯一')
        old = record['htmlNumber']
        desc = f'HTML Figure {old}'
        if record.get('matchCount') == 1:
            desc += f'，PDF 第 {record["pdfPage"]} 页 Figure {record["pdfNumber"]}'
        pattern = re.compile(r'原论文 (?:Figure|Fig\.) ' + str(old) + r'(?![\d.][0-9]|\d)')
        i = indexes[0]
        lines[i] = pattern.sub(desc, lines[i], count=1)
        j = next((j for j in range(i+1, len(lines)) if lines[j].strip()), None)
        if j is not None and lines[j].lstrip().startswith(f'*论文图 {item["ordinal"]}：'):
            lines[j] = pattern.sub(desc, lines[j], count=1)
    return ''.join(lines)


if __name__ == "__main__":
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
