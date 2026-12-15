"""按认证 PDF 首页的作者栏重放换行的机构名和相邻地址。原签名作者保持不变。"""
import hashlib
import re
from collections import Counter

# 只有两名作者独立给出相同的三行断点，且机构名末尾和地址开头的城市
# 完全相同，才尝试这一路径。普通同名城市、地址、共享编号继续走原有规则。
SPLIT = re.compile(r'\bUniversity of [A-Za-z]+, [A-Za-z]+, ([A-Za-z]+), \1, [A-Za-z]+$')


def _check(ok, detail):
    if not ok:
        raise ValueError('会议作者栏无法从原 PDF 重放：' + detail)


def needs_display(authors):
    matches = Counter()
    for author in authors:
        values = author.get('affiliations', [])
        hit = SPLIT.search(values[0]) if len(values) == 1 else None
        if hit:
            matches[hit.group()] += 1
    return any(count >= 2 for count in matches.values())


def _group_rows(rows):
    groups, wrapped = [], []
    while rows:
        name = rows.pop(0)
        if re.fullmatch(r'[A-Za-z ]+ University of [A-Za-z]+', name):
            _check(len(rows) >= 2, '断行机构缺少下一行或地址')
            tail, city = rows.pop(0), rows.pop(0)
            continuation = re.fullmatch(r'([A-Za-z]+), ([A-Za-z]+)', tail)
            address = re.fullmatch(r'([A-Za-z]+), ([A-Za-z]+)', city)
            _check(continuation and address and continuation[2] == address[1], '机构与地址中的城市不同')
            groups.append(name + ' ' + tail + '（' + city + '）')
            wrapped.append((name, tail, city))
        else:
            _check(re.fullmatch(r'[A-Za-z ]+ University', name) and rows, '机构名或地址无法唯一分组')
            city = rows.pop(0)
            _check(re.fullmatch(r'[A-Za-z]+, [A-Za-z]+', city), '城市和国家行不完整')
            groups.append(name + ', ' + city)
    return groups, wrapped


def project(authors, pdf, expected_sha):
    import pymupdf

    _check(needs_display(authors), '没有重复的断行证据')
    _check(hashlib.sha256(pdf).hexdigest() == expected_sha, 'PDF 摘要不符')
    names = [a['name'] for a in authors]
    _check(len(names) == len(set(names)) and all(names), '作者姓名重复或缺失')
    with pymupdf.open(stream=pdf, filetype='pdf') as doc:
        _check(not doc.is_encrypted and not doc.is_repaired and len(doc), 'PDF 不完整')
        page = doc[0]
        candidates = []
        for block in page.get_text('dict', flags=0)['blocks']:
            for line in block.get('lines', []):
                spans = line['spans']
                text = ''.join(s['text'] for s in spans).strip()
                if not text or line['dir'] != (1., 0.) or line['bbox'][1] >= page.rect.height * .5:
                    continue
                x0, _, x1, _ = line['bbox']
                candidates.append(((x0+x1)/2, spans[0]['origin'][1], spans[0]['size'], text))

    # 先定位全员，再检查整栏，禁止按姓名前缀、全文子串或相邻栏推断。
    anchors = []
    for name in names:
        hits = [line for line in candidates if line[3].rstrip('∗*').strip() == name]
        _check(len(hits) == 1, '姓名不唯一')
        anchors.append(hits[0])
    _check(len({round(a[2], 1) for a in anchors}) == 1, '姓名不在相同字号层')
    ordered = sorted(anchors, key=lambda row: (round(row[1], 1), row[0]))
    _check(ordered == anchors, '原始作者顺序与官方名单不符')
    # 全部作者须逐栏对应，包括整排漏署名或同一栏尾被多次使用的情形。
    endpoints = [line for line in candidates if re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', line[3])]
    _check(len(endpoints) == len(anchors), '作者栏末行数与官方全员不一致')
    header_end = max(line[1] for line in endpoints)
    name_rows = [line for line in candidates
                 if line[1] < header_end and abs(line[2] - anchors[0][2]) <= .05]
    _check(len(name_rows) == len(anchors) and set(name_rows) == set(anchors), '姓名行未完整覆盖')
    groups_by_author, repeated = [], Counter()
    occupied = set()
    for author, (x, y, size, _) in zip(authors, anchors):
        _check(len(author['affiliations']) == 1, '原记录已有多个独立机构')
        lines = []
        # 必须逐行从当前作者正下方取得机构，不得跳过中间行。
        while True:
            hits = [a for a in candidates if abs(a[0]-x) <= 4 and .8*size <= a[1]-y <= 1.25*size]
            _check(hits, '作者栏没有可识别的末行')
            _check(len(hits) == 1 and hits[0] not in occupied, '机构行重叠或跨作者共用')
            hit = hits[0]
            _check(.78*size <= hit[2] <= .9*size, '机构字号不符')
            occupied.add(hit)
            if hit in endpoints:
                break
            lines.append(hit[3])
            y = hit[1]
        _check(lines and ', '.join(lines) == author['affiliations'][0], '原行不能逐字恢复签名字段')
        groups, wrapped = _group_rows(lines)
        _check(len(wrapped) <= 1, '同一作者出现重复断行')
        repeated.update(wrapped)
        groups_by_author.append({'name': author['name'], 'affiliations': groups})
    _check(repeated and all(n >= 2 for n in repeated.values()), '不同作者栏的断行不能互证')
    return groups_by_author


def project_workbench(publisher, raw_bundle, signed, display):
    """完成原始工作区核验后，仅派生两个 JSON 的机构展示和对应摘要。"""
    import json
    import copy

    _check(raw_bundle['authors'] == signed, '引用包作者与原签名不符')
    _check(len(signed) == len(display) and all(
        a['name'] == b['name'] and re.sub(r'[\s,（）]', '', ''.join(a['affiliations'])) ==
        re.sub(r'[\s,（）]', '', ''.join(b['affiliations'])) for a, b in zip(signed, display)), '原机构词序改变')
    bundle = copy.deepcopy(raw_bundle)
    bundle['authors'] = display
    updated = set()
    for relative, data in bundle['sidecars'].items():
        if relative.name not in ('citation.json', 'rethink-context.json'):
            continue
        fields = json.loads(data)
        record = bundle['sidecarRecords'][relative.name]
        _check(fields['authors'] == signed and record['sha256'] == hashlib.sha256(data).hexdigest(),
               '原引用附件或作者不符')
        fields['authors'] = display
        payload = publisher._json_sidecar_bytes(fields)
        bundle['sidecars'][relative] = payload
        record['sha256'] = hashlib.sha256(payload).hexdigest()
        updated.add(relative.name)
    _check(len(updated) == 2, '缺少原引用附件')
    return bundle


if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
    raise SystemExit('此模块仅用于已验证原始 PDF 的会议页面生成与重放。')
