"""Rebuild a collapsed metric header for display from one sealed conference PDF."""

if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('conference_pdf_table_header_display.py')
    raise SystemExit('此模块只供会议页面渲染器导入。')

from contextlib import redirect_stdout
import sys
import hashlib
import re

import fitz

from reader_authenticated_pdf_hierarchical_table import (
    NEXT_CAPTION, TABLE_CAPTION, complete_numeric_row, cx, cy, literal, rows_of,
)
from reader_sealed_pdf_quote_evidence import normalize_quote


METRIC = re.compile(r'([A-Za-z][A-Za-z0-9-]*)(?:_\{\\text\s*\{([A-Za-z0-9-]+)\}\})?([↑↓])')
GROUP_NAME = re.compile(r'[A-Za-z][A-Za-z0-9 .()/+&-]{1,64}')


def _require(condition, reason):
    if not condition:
        raise ValueError(f'会议原表表头无法由已封存 PDF 唯一重建：{reason}')


def _tokens(value):
    matches = list(METRIC.finditer(value))
    if not matches or ''.join(m[0] for m in matches) != value:
        return []
    return matches


def _metric_segments(glyphs):
    # Regex spans count Unicode code points. A PDF glyph may map to several.
    tokens = _tokens(''.join(glyph['c'] for glyph in glyphs))
    offsets = {0: 0}
    end = 0
    for index, glyph in enumerate(glyphs, 1):
        _require(glyph['c'], '指标字形没有文字')
        end += len(glyph['c'])
        offsets[end] = index
    segments = []
    for token in tokens:
        _require(token.start() in offsets and token.end() in offsets, '同一指标字形跨越多个指标')
        segments.append((token, glyphs[offsets[token.start()]:offsets[token.end()]]))
    return segments


def _horizontal_rules(page):
    rules = set()
    for drawing in page.get_drawings():
        for item in drawing['items']:
            if item[0] != 'l':
                continue
            _, start, end = item
            if abs(start.y - end.y) < .02 and abs(start.x - end.x) > 35:
                rules.add((min(start.x, end.x), start.y, max(start.x, end.x)))
    return sorted(rules)


def _metric_glyphs(page, leaf_y, method_right, right):
    letters = []
    for block in page.get_text('rawdict', flags=fitz.TEXTFLAGS_TEXT)['blocks']:
        for line in block.get('lines', []):
            if abs(cy(line['bbox']) - leaf_y) < 2:
                letters.extend(c for span in line['spans'] for c in span['chars']
                               if method_right < cx(c['bbox']) < right and c['c'] not in '\r\n')
    return sorted(letters, key=lambda c: (c['origin'][0], c['bbox'][0]))


def _reconstruct(page, caption, table):
    width = len(table['header']) - 1
    rules = _horizontal_rules(page)
    tops = sorted((r for r in rules if 0 <= r[1] - caption[3] <= 40
                   and r[0] <= cx(caption) <= r[2]), key=lambda r: r[1])
    _require(tops, '缺少表格顶线')
    left, top, right = tops[0]
    following = [b[1] for b in page.get_text('blocks') if b[1] > caption[3]
                 and NEXT_CAPTION.match(b[4]) and max(b[0], left) < min(b[2], right)]
    full_rules = sorted(r[1] for r in rules if abs(r[0] - left) < .1 and abs(r[2] - right) < .1
                        and top <= r[1] < min(following or [page.rect.height]))
    _require(len(full_rules) >= 4, '缺少完整表格边界')
    words = [list(w[:5]) for w in page.get_text('words', flags=fitz.TEXTFLAGS_TEXT)
             if left < cx(w) < right and top < cy(w) < full_rules[-1]]
    rows = rows_of(words)
    _require(len(rows) >= 5 and all(len(row) == width + 1 for row in table['rows']), '表格维度不一致')
    (parent_y, parents), (leaf_y, leaves), *body = rows
    _require(literal(leaves[:1]) == table['header'][0] and leaf_y < full_rules[1], '行名表头不一致')
    observed_rows, data_columns = [], []
    for y, words_in_row in body:
        _require(y > full_rules[1], '表头内存在未解释的原文字组')
        numeric = complete_numeric_row(words_in_row)
        if numeric:
            label, values = numeric
            _require(len(values) == width, '源数据行列数不完整')
            observed_rows.append([literal(label), *(w[4] for w in values)])
            data_columns.append(values)
        else:
            _require(any(0 < y - rule < 14 for rule in full_rules[1:-1]), '条件带未绑定横线')
            observed_rows.append([literal(words_in_row), *([''] * width)])
    _require(observed_rows == table['rows'] and len(data_columns) >= 2,
             '列值、顺序或条件带与封存稿不同')
    columns = list(zip(*data_columns))
    _require(all(max(w[2] for w in a) < min(w[0] for w in b) for a, b in zip(columns, columns[1:])),
             '相邻数字列无法唯一区分')
    centers = [sum(cx(w) for w in column) / len(column) for column in columns]

    # An arrow ends one leaf. Some PDF glyphs supply the entire TeX subscript
    # as text for that glyph; retain its original PDF position, not word spacing.
    segments = _metric_segments(_metric_glyphs(page, leaf_y, leaves[0][2], right))
    _require(len(segments) == width, '指标缩写、下标或箭头无法逐列定位')
    edges = [leaves[0][2], *((a + b) / 2 for a, b in zip(centers, centers[1:])), right]
    for i, (_, part) in enumerate(segments):
        lo = min(c['bbox'][0] for c in part)
        hi = max(c['bbox'][2] for c in part)
        _require(edges[i] < (lo + hi) / 2 < edges[i + 1] and lo <= centers[i] <= hi
                 and all(not lo <= x <= hi for j, x in enumerate(centers) if j != i),
                 '指标字形横跨或错配数字列')

    groups = sorted(r for r in rules if parent_y < r[1] < leaf_y and left < r[0] < r[2] < right)
    _require(2 <= len(groups) <= width and all(a[2] < b[0] for a, b in zip(groups, groups[1:]))
             and all(sum(a < cx(w) < b for a, _, b in groups) == 1 for w in parents),
             '父分组原字形未唯一对应横线')
    names = [literal([w for w in parents if a < cx(w) < b]) for a, _, b in groups]
    group_per_column = [[name for (a, _, b), name in zip(groups, names) if a < x < b] for x in centers]
    _require(all(GROUP_NAME.fullmatch(name) for name in names) and len(set(names)) == len(names)
             and all(len(g) == 1 for g in group_per_column)
             and set(names) == {g[0] for g in group_per_column}, '父分组没有完整覆盖所有指标列')
    original = ''.join(table['header'][1:])
    for name in names:
        _require(original.count(name) == 1, '原暂存分组字段与封存稿不一致')
        original = original.replace(name, '', 1)
    original = re.sub(r'\s+', '', original)
    _require([m.groups() for m in _tokens(original)] == [m.groups() for m, _ in segments],
             '原暂存指标代码与 PDF 原字形不一致')
    return [table['header'][0], *(f'{g[0]} · {m[1]}{(" " + m[2]) if m[2] else ""} {m[3]}'
                                    for (m, _), g in zip(segments, group_per_column))]


def projected_header(pdf_bytes, table, source_caption):
    """Prove a complete original table and replace only the collapsed header."""
    _require(TABLE_CAPTION.match(source_caption), '缺少原表标题')
    with fitz.open(stream=pdf_bytes, filetype='pdf') as doc:
        _require(len(doc) <= 256, '原 PDF 超过核验页数限制')
        located = [(page.number, b) for page in doc for b in page.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT)
                   if TABLE_CAPTION.match(b[4]) and normalize_quote(b[4]) == normalize_quote(source_caption)]
        _require(len(located) == 1, '原表标题未唯一定位')
        page_index, caption = located[0]
        return _reconstruct(doc[page_index], caption, table)



def _merge_grid_lines(matrix, grid):
    '''每个 PDF 单元格内的行片段须与原矩阵一一对应，顺序不变。'''
    width = len(matrix[0])
    _require(len(grid) < len(matrix) and all(len(row) == width for row in [*matrix, *grid]),
             '原表行列数不支持合并')
    cursor = 0
    result = []
    for logical in grid:
        parts = [(cell or '').splitlines() for cell in logical]
        expected = sum(map(len, parts))
        _require(expected > 0, '原 PDF 含空行')
        consumed = [0] * width
        while sum(consumed) < expected:
            _require(cursor < len(matrix), '原表缺少续行')
            row = matrix[cursor]
            cursor += 1
            fragments = [(i, text) for i, text in enumerate(row) if text]
            _require(fragments, '原表含未解释的空行')
            for i, text in fragments:
                # 单独落入首列的片段只允许接续同一行已出现过的唯一非首列。
                if len(fragments) == 1 and i == 0:
                    targets = [j for j, lines in enumerate(parts) if (not j or consumed[j])
                               and lines[consumed[j]:consumed[j] + 1] == [text]]
                    _require(len(targets) == 1, '错列续行没有唯一归属')
                    i = targets[0]
                _require(parts[i][consumed[i]:consumed[i] + 1] == [text],
                         'PDF 单元格与原始片段、数字或单位不一致')
                consumed[i] += 1
        _require(consumed == list(map(len, parts)), 'PDF 单元格片段未完整覆盖')
        result.append([re.sub(r'(?<=[A-Za-z])-\n(?=[a-z])', '', cell or '').replace('\n', ' ')
                       for cell in logical])
    _require(cursor == len(matrix), '原表存在未覆盖的数据行')
    return result


def _wrapped_pdf_rows(raw, caption, table, binding):
    matrix = [table['header'], *table['rows']]
    width = len(matrix[0])
    cells = binding.get('cellBindings') or []
    _require(len(cells) == len(matrix) * width and all(len(row) == width for row in matrix),
             '原表不完整')
    for position, cell in enumerate(cells):
        row, col = divmod(position, width)
        _require(cell['renderedRow'] == cell['sourceRow'] == row
                 and cell['renderedColumn'] == cell['sourceColumn'] == col
                 and cell['renderedText'] == cell['sourceText'] == matrix[row][col],
                 '原始单元格坐标、顺序或内容不一致')
    _require(re.match(r'^TABLE [IVXLCDM]+ ', caption), '未识别的表题')
    with fitz.open(stream=raw, filetype='pdf') as doc:
        _require(len(doc) <= 256, '原 PDF 超过核验页数限制')
        hits = [(p.number, b) for p in doc for b in p.get_text('blocks', flags=fitz.TEXTFLAGS_TEXT)
                if normalize_quote(b[4]) == normalize_quote(caption)]
        _require(len(hits) == 1, '原表标题未唯一定位')
        number, box = hits[0]
        page = doc[number]
        # PyMuPDF 首次调用 find_tables 时可能向 stdout 打印提示，不能污染 JSON 通道。
        with redirect_stdout(sys.stderr):
            finder = page.find_tables(vertical_strategy='lines_strict', horizontal_strategy='lines_strict')
        candidates = [t for t in finder.tables
                      if 0 <= t.bbox[1] - box[3] <= 20 and t.bbox[0] < cx(box) < t.bbox[2]]
        _require(len(candidates) == 1, '表题下方没有唯一线框')
        target = candidates[0]
        _require(target.col_count == width and target.row_count >= 2, 'PDF 线框行列数不符')
        header = target.rows[0].cells
        _require(all(header), 'PDF 表头列边界不完整')
        for row in target.rows:
            if all(cell is None for cell in row.cells[1:]):
                _require(row.cells[0] and row.cells[0][::2] == target.bbox[::2], '分组行未横跨全表')
            else:
                _require(all(cell and cell[::2] == head[::2] for cell, head in zip(row.cells, header)),
                         '数据行列边界与表头不一致')
        grid = target.extract()
        for physical, cells in zip(target.rows, grid, strict=True):
            for rect, text in zip(physical.cells, cells, strict=True):
                if rect is not None:
                    words = page.get_text('words', clip=fitz.Rect(rect), flags=fitz.TEXTFLAGS_TEXT)
                    _require(''.join(w[4] for w in words) == ''.join((text or '').split()),
                             '线框中的文字与提取结果不一致')
        return _merge_grid_lines(matrix, grid)


def project_article_headers(article, plan, raw, records, extract_tables):
    """Change a header only after the normal Reader validation and PDF replay."""
    tables = extract_tables(article)
    lines = article.split('\n')
    bindings = plan.get('tableBindings', [])
    seen = set()
    replacements = []
    for record in records:
        index = record['tableIndex']
        _require(type(index) is int and 1 <= index <= min(len(tables), len(bindings)) and index not in seen,
                 '表格编号无效或重复')
        seen.add(index)
        table, binding = tables[index - 1], bindings[index - 1]
        rendered = '\n'.join(lines[table['start_line']:table['end_line'] + 1])
        _require(binding.get('sourceType') == 'artifact_table' and binding['tableIndex'] == index
                 and binding['sourceTableOrdinal'] == record['sourceTableOrdinal']
                 and binding['sourceTableDomSha256'] == record['sourceTableDomSha256']
                 and binding['renderedTableSha256'] == hashlib.sha256(rendered.encode()).hexdigest(),
                 '原表绑定、序号或付费稿表格已变化')
        if record.get('wrappedRows') is True:
            rows = _wrapped_pdf_rows(raw, record['caption'], table, binding)
            formatted = ['| ' + ' | '.join(row) + ' |' for row in rows]
            formatted.insert(1, lines[table['start_line'] + 1])
            replacements.append((table['start_line'], table['end_line'] + 1, formatted))
            continue
        headers = projected_header(raw, table, record['caption'])
        line = lines[table['start_line']]
        indent = line[:len(line) - len(line.lstrip(' \t'))]
        lines[table['start_line']] = indent + '| ' + ' | '.join(headers) + ' |'
    for start, end, replacement in sorted(replacements, reverse=True):
        lines[start:end] = replacement
    return '\n'.join(lines)
