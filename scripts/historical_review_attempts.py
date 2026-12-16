"""从本批生成包重放每个原始审查单元；不写检查点，不调模型。"""
import hashlib
import importlib
import json
import re
import sys
from pathlib import Path
from runtime_guard import require_external_runtime
from publication_review_context import contexts, text_identity

review = importlib.import_module('historical-direct-review')


def expect(ok, message):
    if not ok:
        raise ValueError(message)


def read(path, root):
    return review._read_regular_json_nofollow(path, '历史审查原始记录', root=root)


def checkpoint_record(path, root, rel, unit, index, sha, protocol, shared=False):
    doc = read(path, root)
    if shared:
        expect(doc.get('sharedCacheKey') == path.stem, '共享记录寻址与文件不符')
    proto_key = review.review_protocol_key(protocol) if shared else None
    if unit == 'page':
        digest = review._validate_page_checkpoint_result(path, doc, rel, sha, expected_protocol_key=proto_key)
    else:
        digest = review._validate_passed_checkpoint(path, doc, identity=rel, unit=unit, index=index,
                                                    input_sha=sha, expected_protocol_key=proto_key)
    if digest is not None:
        expect(not review.blocking(doc['result']['issues']), '通过记录仍有阻断问题')
        return digest
    return None


def passed(cp, shared, rel, unit, idx, sha, proto):
    current = review.checkpoint_path(cp, rel, unit, idx, sha)
    legacy = review.checkpoint_path(cp, rel, unit, idx)
    common = review.shared_checkpoint_path(shared, rel, sha, proto, unit=unit, index=idx)
    for path, parent in ((current, cp), (legacy, cp), (common, shared)):
        if review._probe_safe_checkpoint_file(parent, path, '历史审查检查点'):
            digest = checkpoint_record(path, parent, rel, unit, idx, sha, proto, parent == shared)
            if digest:
                return digest
    return None


def rejected(cp, path, rel, unit, idx, sha, proto):
    raw = review._read_regular_bytes_nofollow(path, '失败审查记录', root=cp)
    doc = read(path, cp)
    review.saved_header(doc, review.CHECKPOINT_CONTRACT)
    body = dict(doc)
    digest = body.pop('checkpointSha256')
    res = doc['result']
    expect(digest == review.stable(body) and doc['identity'] == rel and doc['unit'] == unit
           and type(doc['index']) is int and doc['index'] == idx and doc['inputSha256'] == sha
           and res['passed'] is False and review.blocking(res['issues'])
           and raw == review._read_regular_bytes_nofollow(path, '失败审查记录', root=cp), '失败记录身份或摘要变化')
    review.validate_semantic_protocol(doc['protocol'])
    if doc['protocol'] != proto:
        return None
    kind = review.classify_review_failure(res['issues']) or 'content'
    return {'file': path.name, 'fileSha256': hashlib.sha256(raw).hexdigest(), 'attemptSha256': digest,
            'unit': unit, 'index': idx, 'inputSha256': sha, 'kind': kind, 'issues': res['issues'],
            'reviewEvidence': res.get('reviewEvidence')}


def inputs(page, data, module, protocol):
    content = data.decode('utf-8')
    m = re.search(r'^title:\s*["\']?(.*?)["\']?\s*$', content, re.MULTILINE)
    title = m.group(1) if m else page['path']
    chunks = module.split_review_content(content, protocol['budgets']['chunkChars'])
    notes = ['\n'.join(filter(None, (page.get('sourceFigureNote'), extra))) for extra in contexts(chunks)]
    for i, chunk in enumerate(chunks):
        yield 'text', i, text_identity(chunk, title, i, len(chunks), notes[i])
    images = module.parse_markdown_images(content)
    if images:
        yield 'images', 0, review.stable({'pageSha256': page['sha256'],
            'images': [{'alt': im['alt'], 'url': im['url']} for im in images]})


def replay(root, shared):
    root = review._validate_safe_directory(root, '本次历史发布')
    cp = review._validate_safe_directory(root / 'semantic-review-checkpoints', '原始尝试记录')
    shared = review._validate_safe_directory(shared, '共享通过记录')
    req = read(root / 'semantic-review-request.json', root)
    review.saved_header(req, review.REQUEST_CONTRACT)
    proto = review.validate_semantic_protocol(req['semanticProtocol'])
    bundle = root / 'generation' / 'bundle'
    expect(req['publicationId'] == root.name and req['bundleRoot'] == str(bundle)
           and review.stable(req['files']) == req['fileSetSha256'], '审查请求与原工作区绑定不符')
    module = review.load_publish_to_blog()
    attempts = review._build_attempt_index(cp)
    rows = []
    for page in req['files']:
        rel = page['path']
        if not rel.endswith('.md'):
            continue
        expect(not Path(rel).is_absolute() and '..' not in Path(rel).parts, '非法包内路径')
        data = review._read_regular_bytes_nofollow(bundle / rel, '已审页面', root=bundle)
        expect(hashlib.sha256(data).hexdigest() == page['sha256'], '页面字节变化')
        page_pass = passed(cp, shared, rel, 'page', 0, page['sha256'], proto)
        row = {'path': rel, 'sha256': page['sha256'], 'pagePass': page_pass,
               'failed': [], 'missing': [], 'unitsPassed': []}
        if page_pass is None:
            for unit, idx, sha in inputs(page, data, module, proto):
                proof = passed(cp, shared, rel, unit, idx, sha, proto)
                if proof:
                    row['unitsPassed'].append(proof)
                    continue
                stem = review.checkpoint_path(cp, rel, unit, idx, sha).stem
                found = []
                for n, path in attempts.get(stem, []):
                    expect(path.name == f'{stem}.attempt-{n:03d}.json', '失败记录路径不规范')
                    evidence = rejected(cp, path, rel, unit, idx, sha, proto)
                    if evidence:
                        found.append(evidence)
                if found:
                    row['failed'].append(found[-1])
                else:
                    row['missing'].append([unit, idx, sha])
            if not row['failed'] and not row['missing']:
                row['missing'].append(['page', 0, page['sha256']])
        rows.append(row)
    return {'requestSha256': hashlib.sha256((root/'semantic-review-request.json').read_bytes()).hexdigest(),
            'rows': rows, 'protocolSha256': proto['protocolSha256']}


if __name__ == '__main__':
    require_external_runtime('historical_review_attempts.py')
    print(json.dumps(replay(Path(sys.argv[1]), Path(sys.argv[2])), ensure_ascii=False, separators=(',', ':')))
