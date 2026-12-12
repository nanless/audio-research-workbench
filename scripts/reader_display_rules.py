"""Pure display checks. No source receipt or editorial decision is issued here."""
import re

_DESTINATION = re.compile(
    r'\\smash\{\\raise\s+(?:\d+(?:\.\d*)?|\.\d+)pt\\hbox\{\\pdfdest\s+name\{[^{}\r\n]*\}\s*xyz\}\}'
)
_SKIP = re.compile(
    r'\\(?:v|h)skip\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*'
    r'(?:pt|em|ex|mm|cm|in|bp|pc|dd|cc|sp|mu)(?![A-Za-z])[ \t]*'
)
_FENCE = re.compile(r'^[ ]{0,3}(`{3,}|~{3,})(.*)$')


def project_layout(text, *, spacing=False):
    """Keep code examples byte-identical. Only remove complete layout commands."""
    if '\\pdfdest' not in text and not (spacing and 'skip' in text):
        return text
    result, fence = [], None
    for line in text.splitlines(keepends=True):
        marker = _FENCE.match(line)
        if fence:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
                fence = None
        elif marker:
            fence = marker[1]
        else:
            parts = re.split(r'((?<!`)(?:`+[^`\n]+`+)(?!`))', line)
            for i in range(0, len(parts), 2):
                part = _DESTINATION.sub('', parts[i])
                parts[i] = _SKIP.sub(' ', part) if spacing else part
            line = ''.join(parts)
        result.append(line)
    return ''.join(result)


def ambiguous_header(header):
    """Mirror reader-column-identity.js for newly generated artifact tables."""
    cells = [str(value or '').strip() for value in header]
    if not cells:
        return False
    count = sum(bool(re.search(r'(?:^|\s)[+−-]?\d+\.\d+(?:\s*(?:±|/)\s*\d+\.\d+)?%?$', x)) for x in cells[1:])
    label = re.match(r'^(?:method|model|system|source|metrics?(?:\[%\])?)\s+\S', cells[0], re.I)
    packed = sum(bool(re.search(r'(?:\s\d+\.\d+){3,}$', x)) for x in cells) >= 2
    weekly = re.search(r'\b[A-Za-z]{3,9}\s+\d{1,2}[-–]\d{1,2}\b', cells[0]) and sum(
        bool(re.fullmatch(r'\d+\s*/\s*\d+', x)) for x in cells) >= 2
    return bool((label and count >= 2) or packed or weekly or sum(x.lower() == 'pass' for x in cells) > 1)


# String.trim() in reader-contract.js includes BOM but excludes NEL and
# the ASCII information separators, unlike Python's default str.strip().
_JS_SPACE = ('\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005'
             '\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
_HAN = re.compile(r'[\u3400-\u9fff]')
_NON_PROSE = re.compile(r'^(?:\||!\[|> \*\*看图路径|\*论文图|\*\*[^*]+ × [^*]+：\*\*)')


def count_length(article):
    if not isinstance(article, str):
        raise ValueError('Reader 原正文必须是文本')
    prose = sum(len(_HAN.findall(line)) for line in article.split('\n')
                if not _NON_PROSE.match(line.lstrip(_JS_SPACE)))
    return len(_HAN.findall(article)), prose


def validate_length(record, article, sections):
    if not isinstance(record, dict) or record.get('policy') != 'structured-prose-floor-v1':
        raise ValueError('Reader 篇幅规则版本无效')
    if type(sections) is not int or any(type(record.get(k)) is not int for k in (
            'total', 'prose', 'sections', 'sourceChars')):
        raise ValueError('Reader 篇幅计数必须是整数')
    total, plain = count_length(article)
    if (not 5000 <= total <= 18000 or plain < 4500 or not 5 <= sections <= 9
            or (record.get('total'), record.get('prose'), record.get('sections')) != (total, plain, sections)
            or record['sourceChars'] < 0):
        raise ValueError('Reader 原正文总字数、散文字数或分节与保存规则不符')


if __name__ == "__main__":
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
