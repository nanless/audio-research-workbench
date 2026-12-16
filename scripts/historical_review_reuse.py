"""只读核对原批通过页及其每个文字与图片单元。缺失证据的页面留待独立审查。"""
import hashlib
import json
import sys
from pathlib import Path

import historical_review_attempts as attempts
import publication_review_trace as trace
from runtime_guard import require_external_runtime

review = attempts.review
check = attempts.expect


def verified_record(shared, key, unit, index, input_sha, protocol):
    filename = review.shared_checkpoint_path(shared, key, input_sha, protocol, unit=unit, index=index)
    if not review._probe_safe_checkpoint_file(shared, filename, '原审查通过记录'):
        return None
    raw = review._read_regular_bytes_nofollow(filename, '原审查通过记录', root=shared)
    value = attempts.read(filename, shared)
    identity = attempts.checkpoint_record(filename, shared, key, unit, index, input_sha, protocol, shared=True)
    check(identity and identity == value['checkpointSha256'] and value['protocol'] == protocol
          and value['index'] == index and type(value['index']) is int and value['unit'] == unit
          and value['result']['passed'] is True and value['sharedCacheKey'] == filename.stem
          and value == json.loads(raw) and raw == review._read_regular_bytes_nofollow(
              filename, '原审查通过记录', root=shared), '原通过记录或协议不一致')
    binding = dict(key=filename.stem, fileSha256=hashlib.sha256(raw).hexdigest(),
                   checkpointSha256=identity, unit=unit, index=index, inputSha256=input_sha)
    return value, binding


def decisions(parts, count):
    positions, result = [], []
    for part, kind in parts:
        if not part:
            return None
        trace.validate_summary(part)
        units = part['units']
        if not units or (kind == 'text' and len(units) != 1):
            return None
        for item in units:
            events = item.get('events')
            if not events or item.get('origin') != 'review' or item['kind'] != kind:
                return None
            last = events[-1]
            stage = 'publish.text' if kind == 'text' else 'publish.figure'
            check(item['decisionEventId'] == last['eventId'] and last['outcome'] == 'completed'
                  and last['stage'] == stage, '原通过决定缺少实际完成的对应请求')
            if kind == 'image':
                position = item['evidence']['pagePosition']
                check(type(position) is int, '图片位置不合法')
                positions.append(position)
            result.append(last)
    check(sorted(positions) == list(range(1, count + 1)), '缺少图片或重复图片通过记录')
    return result


def verify_page(page, bundle, module, shared, proto):
    rel = page['path']
    check(not Path(rel).is_absolute() and '..' not in Path(rel).parts, '非法文件路径')
    data = review._read_regular_bytes_nofollow(bundle / rel, '原审查页面', root=bundle)
    check(hashlib.sha256(data).hexdigest() == page['sha256'], '原审查文件已变化')
    top = verified_record(shared, rel, 'page', 0, page['sha256'], proto)
    if not top:
        return None
    record, proof = top
    images = module.parse_markdown_images(data.decode('utf-8'))
    parts, results, refs = [], [], []
    for unit, index, sha in attempts.inputs(page, data, module, proto):
        child = verified_record(shared, rel, unit, index, sha, proto)
        if not child:
            return None
        cp, ref = child
        results.append(cp['result'])
        refs.append(ref)
        parts.append((cp['result'].get('reviewEvidence'), 'image' if unit == 'images' else 'text'))
    paid = decisions(parts, len(images))
    if not paid:
        return None
    expected = dict(path=rel, sha256=page['sha256'], textChunks=sum(k == 'text' for _, k in parts),
                    imageCount=len(images), imageReviewMode='multimodal' if images else 'not-required',
                    passed=True, issues=[i for value in results for i in value['issues']],
                    reviewEvidence=[part for part, _ in parts])
    expected['resultSha256'] = review.stable(expected)
    check(record['result'] == expected and not review.blocking(expected['issues']),
          '页面通过结论不能由原审查单元完整重放')
    return dict(path=rel, sha256=page['sha256'], page=proof, units=refs, decisions=paid)


def collect(packet):
    root = review._validate_safe_directory(Path(packet['root']), '原批次')
    shared = review._validate_safe_directory(Path(packet['shared']), '原共享目录')
    checks = review._validate_safe_directory(root / 'semantic-review-checkpoints', '原失败目录')
    request = attempts.read(root / 'semantic-review-request.json', root)
    review.saved_header(request, review.REQUEST_CONTRACT)
    proto = review.validate_semantic_protocol(request['semanticProtocol'])
    target = review.validate_semantic_protocol(packet['targetProtocol'])
    keep = lambda p: {k: v for k, v in p.items() if k not in ('implementationSha256', 'protocolSha256')}
    check(keep(proto) == keep(target), '审查模型、提示、格式、预算或策略发生变化')
    paths = set(packet['paths'])
    bad = {attempts.read(p, checks)['identity'] for p in checks.glob('*.attempt-*.json')}
    paths -= bad
    module = review.load_publish_to_blog()
    results = []
    for page in request['files']:
        if page['path'] not in paths:
            continue
        row = verify_page(page, root / 'generation' / 'bundle', module, shared, proto)
        if row:
            results.append(row)
    return results


if __name__ == '__main__':
    require_external_runtime('historical_review_reuse.py')
    print(json.dumps(collect(json.load(sys.stdin)), ensure_ascii=False, separators=(',', ':')))
