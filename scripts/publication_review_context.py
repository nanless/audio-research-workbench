"""按原文位置组织送审视图，不生成或替换页面内容。"""
import hashlib
import json
import re

_HEADING = re.compile(r'^### (?:[1-9]\d*\.|🥇|🥈|🥉) \[.+?\]\(/(?:[^ )]+/)?posts/[^ )\n]+\)', re.M)
_EVIDENCE = re.compile(r'^\*\*(?:问题与瓶颈|关键实验|适用边界)[^\n]+', re.M)
_TABLE = re.compile(r'^(?:[ \t]*\|[^\n]*(?:\n|$)){3,}', re.M)
_SEP = re.compile(r'\s*\|(?:\s*:?-+:?\s*\|)+\s*')


def group_blocks(blocks, limit):
    """保证拼接可逆，合并放得下的条目，超大表只按完整数据行拆分。"""
    def entry_parts(items):
        if sum(len(v) for _, v in items) <= limit:
            yield 'plain', ''.join(v for _, v in items)
        else:
            yield from items

    pending = []
    for kind, text in blocks:
        if kind == 'plain' and _HEADING.match(text):
            if pending:
                yield from entry_parts(pending)
            pending = [(kind, text)]
        elif pending:
            pending.append((kind, text))
        else:
            yield kind, text
    if pending:
        yield from entry_parts(pending)


def table_parts(block, limit):
    lines = block.splitlines(keepends=True)
    if len(lines) < 4 or not lines[0].lstrip().startswith('|') or not _SEP.fullmatch(lines[1]):
        yield block
        return
    part = ''.join(lines[:3])
    for line in lines[3:]:
        if len(part) + len(line) > limit:
            yield part
            part = ''
        part += line
    if part:
        yield part


def _index(rows):
    # 只列数值列的原始最小/最大值和行号。没有给混合单位列推断优劣的权限。
    cells = [re.split(r'(?<!\\)\|', row.strip().strip('|')) for row in rows]
    if not cells or len({len(row) for row in cells}) != 1:
        return {}
    result = {}
    for col, values in enumerate(zip(*cells), 1):
        numbers = [re.fullmatch(r'\s*([+-]?\d{1,12}(?:\.\d{1,10})?)\s*(%?)\s*', s) for s in values]
        if all(numbers) and len({n[2] for n in numbers}) == 1:
            from decimal import Decimal
            data = [(Decimal(n[1]), i, values[i-1].strip()) for i, n in enumerate(numbers, 1)]
            result[col] = [min(data)[1:], max(data)[1:]]
    return result


def contexts(chunks):
    if len(chunks) <= 1:
        return [''] * len(chunks)
    body = ''.join(chunks)
    notes = [[] for _ in chunks]
    ranges = []
    offset = 0
    for chunk in chunks:
        ranges.append((offset, offset + len(chunk)))
        offset += len(chunk)

    def overlaps(start, end):
        return [i for i, (left, right) in enumerate(ranges) if start < right and left < end]

    headings = list(_HEADING.finditer(body))
    for idx, match in enumerate(headings):
        start = match.start()
        end = headings[idx+1].start() if idx+1 < len(headings) else len(body)
        entry = body[start:end].rstrip()
        entry = re.sub(r'\n---$', '', entry).rstrip()
        affected = overlaps(start, start + len(entry))
        if len(affected) <= 1:
            continue
        for i in affected:
            missing = [s for s in [match[0], *_EVIDENCE.findall(entry)] if s not in chunks[i]]
            if missing:
                notes[i].append({'条目': match[0], '原文起点': start, '补充原段': missing})

    for table in _TABLE.finditer(body):
        affected = overlaps(table.start(), table.end())
        if len(affected) <= 1:
            continue
        lines = table[0].splitlines(keepends=True)
        if not _SEP.fullmatch(lines[1]):
            continue
        header = ''.join(lines[:2])
        index = _index(lines[2:])
        for i in affected:
            left, right = ranges[i]
            start = body.count('\n', table.start(), max(table.start(), left))
            end = body.count('\n', table.start(), min(table.end(), right))
            if right >= table.end():
                end = len(lines)
            notes[i].append({'表格起点': table.start(), '表头': header,
                             '本块数据行': [max(1, start-1), end-2],
                             '全表纯数值列的最小与最大值所在行和值': index})

    return [('以下为只读定位依据，只审当前块。分表续行沿用原表头，不把其他论文当对照。\n'
             + json.dumps(items, ensure_ascii=False, separators=(',', ':'))) if items else '' for items in notes]


def text_identity(chunk, title, index, count, note):
    raw = json.dumps([chunk, title, index, count, note], ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(raw.encode()).hexdigest()


if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
    raise SystemExit('该模块只供发布审查入口调用。')
