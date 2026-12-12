"""只摘录审查请求与原结果的身份，不记录账号、原文或图片字节。"""
from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
import json

_current = ContextVar('publication_review_evidence', default=None)
_collector = ContextVar('publication_review_collector', default=None)


def digest(value):
    return sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


@contextmanager
def collect():
    rows = []
    token = _collector.set(rows)
    try:
        yield rows
    finally:
        _collector.reset(token)


@contextmanager
def unit(kind, inputs):
    state = {'kind': kind, 'inputSha256': digest(inputs), 'events': []}
    token = _current.set(state)
    try:
        yield state
    finally:
        _current.reset(token)


def terminal(event):
    current = _current.get()
    if current is None or not isinstance(event, dict):
        return
    current['events'].append({k: event.get(k) for k in (
        'eventId', 'logicalRequestId', 'stage', 'transportAttempt', 'inputSha256',
        'outputTextSha256', 'outcome')})


def finish(state, passed, issues, evidence=None, *, cached=False):
    rows = _collector.get()
    if rows is None:
        return
    item = {**state, 'passed': passed, 'resultSha256': digest([passed, issues]),
            'origin': 'unit-cache' if cached else 'review'}
    if evidence:
        item['evidence'] = evidence
    attempts = item['events']
    if not cached and attempts and attempts[-1]['outcome'] == 'completed':
        item['decisionEventId'] = attempts[-1]['eventId']
    rows.append(item)


def summary(units):
    ordered = sorted(units, key=lambda item: (item['kind'], item['inputSha256']))
    return {'format': 'review-evidence-v1', 'units': ordered, 'unitsSha256': digest(ordered)}


def validate_summary(trace):
    if (not isinstance(trace, dict) or trace.get('format') != 'review-evidence-v1'
            or not isinstance(trace.get('units'), list)
            or trace.get('unitsSha256') != digest(trace['units'])):
        raise ValueError('审查单元明细摘要无效')
    for item in trace['units']:
        if (not isinstance(item, dict) or item.get('passed') is not True
                or item.get('origin') not in ('unit-cache', 'review')
                or not isinstance(item.get('events'), list)):
            raise ValueError('审查单元缺少通过依据')
        if item.get('decisionEventId') and not any(
                event.get('eventId') == item['decisionEventId'] and event.get('outcome') == 'completed'
                for event in item['events']):
            raise ValueError('采用事件未匹配已完成请求')


def receipt_details(receipt, results, records, repo):
    pages = []
    for page in receipt['files']:
        if page.get('deleted') or not page['path'].endswith('.md'):
            continue
        reviewed = results.get(str((repo / page['path']).resolve()), {})
        original = records.get((page['path'], page['sha256'])) or {}
        identity = original.get('originalReviewEvidence') or {}
        trace = original.get('reviewEvidence')
        pages.append({'path': page['path'], 'sha256': page['sha256'],
                      'origin': reviewed.get('reviewOrigin', 'review' if trace else 'unknown'),
                      'originalProtocol': identity.get('record', {}).get('reviewProtocolFingerprint'),
                      'originalRecordSha256': identity.get('recordSha256'),
                      'unitsSha256': trace.get('unitsSha256') if trace else None})
    body = {'format': 'page-review-details-v1', 'pages': pages,
            'generationManifestSha256': receipt['generationManifestSha256'],
            'reviewProtocolFingerprint': receipt['reviewProtocolFingerprint']}
    return {**body, 'detailsSha256': digest(body)}


def verify_details(receipt, records):
    details = receipt['reviewDetails']
    body = {k: v for k, v in details.items() if k != 'detailsSha256'}
    if (details.get('format') != 'page-review-details-v1' or details.get('detailsSha256') != digest(body)
            or any(details.get(k) != receipt[k] for k in ('generationManifestSha256', 'reviewProtocolFingerprint'))):
        raise ValueError('批次审查明细漂移')
    expected = [(p['path'], p['sha256']) for p in receipt['files'] if not p['deleted'] and p['path'].endswith('.md')]
    if [(p['path'], p['sha256']) for p in details['pages']] != expected:
        raise ValueError('页面明细未覆盖审查集合')
    for page in details['pages']:
        record = records[(page['path'], page['sha256'])]
        original = record['originalReviewEvidence']
        trace = record.get('reviewEvidence')
        if trace is not None:
            validate_summary(trace)
        if (original['recordSha256'] != page['originalRecordSha256']
                or original['record']['reviewProtocolFingerprint'] != page['originalProtocol']
                or page['unitsSha256'] != (trace['unitsSha256'] if trace else None)):
            raise ValueError('原审记录漂移')


if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime(__file__)
    raise SystemExit('该模块只供发布审查入口调用。')
