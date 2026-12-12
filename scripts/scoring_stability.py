"""Strict read-only scoring proof predicate, mirrored by lib/scoring-stability.js."""

import hashlib
import json
import math
import re

import protocol_codec as formats

SCORING_STABILITY_RESOLUTION_CONTRACT = formats.contract('api-scoring-stability-resolution')
SCORING_STABILITY_CONSENSUS_TOLERANCE = 0.3


def _finite_number(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _valid_sha(value):
    return isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) is not None


# Mirror the JS comparison without rounding or rewriting any saved proof.
def scoring_difference_within_tolerance(difference, first_score, second_score):
    if not _finite_number(difference) or difference < 0:
        return False
    if difference <= SCORING_STABILITY_CONSENSUS_TOLERANCE:
        return True
    return (all(_finite_number(score) and 0 <= score <= 10
                for score in (first_score, second_score))
            and difference == abs(second_score - first_score)
            and difference - SCORING_STABILITY_CONSENSUS_TOLERANCE
            <= math.ulp(1.0) * max(1, abs(first_score), abs(second_score)))


def _digest(value):
    # Audit numbers are decimal scores, bounded integer counts and sums in thousandths.
    def normalize(v):
        if isinstance(v, float) and v.is_integer():
            return int(v)
        if isinstance(v, dict):
            return {k: normalize(w) for k, w in v.items()}
        if isinstance(v, list):
            return [normalize(w) for w in v]
        return v
    raw = json.dumps(normalize(value), ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def _valid_history(stage):
    res = stage['stabilityResolution']
    h = res['history']
    if not formats.is_current_header(h, 'scoring-pass-history'):
        return False
    rows = h['rows']
    if not isinstance(rows, list) or len(rows) not in (1, 2, 3):
        return False
    fields = 'innovation technicalRigor experimentalSufficiency clarity impact openSource reproducibility engineering'.split()
    seen = set()
    scores = []
    for r in rows:
        audit = r['audit']
        if (not _valid_sha(r['evidenceSha256']) or r['evidenceSha256'] != stage['evidenceSha256']
                or type(r['attempts']) is not int or r['attempts'] not in (1, 2, 3)
                or not isinstance(r['events'], list) or len(r['events']) != r['attempts']
                or _digest(audit) != r['auditSha256'] or not _finite_number(audit['total'])
                or not 0 <= audit['total'] <= 10 or audit['documentType'] != r['before']['documentType']
                or any(not _finite_number(r['before']['dimensions'][k]['score'])
                       or not audit['dimensions'][k]['reason'] for k in fields)):
            return False
        scores.append(audit['total'])
        for i, e in enumerate(r['events'], 1):
            if (not _valid_sha(e['inputSha256']) or not _valid_sha(e['outputTextSha256'])
                    or not isinstance(e['eventId'], str) or not e['eventId'] or e['eventId'] in seen
                    or type(e['contentAttempt']) is not int or e['contentAttempt'] != i):
                return False
            seen.add(e['eventId'])
    pair = [0] if len(rows) == 1 else [0, 1]
    if len(rows) == 3:
        if abs(scores[0] - scores[1]) <= 0.3 + 1e-12:
            return False
        pair = min([[0, 1], [0, 2], [1, 2]], key=lambda p: abs(scores[p[0]] - scores[p[1]]))
    chosen = rows[pair[-1]]
    if len(rows) > 1 and (
            res['method'] != ('second_pass_consensus' if len(rows) == 2 else 'multi_pass_consensus')
            or rows[pair[0]]['auditSha256'] != res['firstAuditSha256']
            or scores[pair[0]] != res['firstAuditScore'] or res['secondAttempts'] != rows[1]['attempts']
            or (len(rows) == 3 and res['thirdAttempts'] != chosen['attempts'])):
        return False
    crossed = [v for v in (6, 7, 7.5, 8, 8.5) if min(scores) < v <= max(scores)]
    body = dict(rows=rows, pair=pair, selected=pair[-1], crossed=crossed)
    return (stage['stabilityWarning'] is (len(rows) > 1) and (len(rows) > 1 or res['status'] == 'not_required')
            and type(stage['attempts']) is int and stage['attempts'] == len(seen)
            and chosen['auditSha256'] == stage['auditSha256'] == _digest(stage['audit'])
            and _finite_number(stage['finalScore']) and stage['finalScore'] == scores[pair[-1]]
            and _digest(body) == h['sha256'] == _digest({key: h[key] for key in body}))


def scoring_stability_is_resolved(stage):
    proof = stage.get('stabilityResolution') if isinstance(stage, dict) else None
    has_history = isinstance(proof, dict) and 'history' in proof
    if formats.is_current_header(proof, SCORING_STABILITY_RESOLUTION_CONTRACT) != has_history:
        return False
    if has_history:
        try:
            if not _valid_history(stage):
                return False
        except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
            return False
    if not isinstance(stage, dict) or stage.get('stabilityWarning') is not True:
        return True
    resolution = stage.get('stabilityResolution')
    if not isinstance(resolution, dict):
        return False
    multi_pass = resolution.get('method') == 'multi_pass_consensus'
    if (not formats.has_valid_header(resolution, SCORING_STABILITY_RESOLUTION_CONTRACT)
            or resolution.get('status') != 'resolved'
            or not (resolution.get('method') == 'second_pass_consensus' or multi_pass)
            or not all(_finite_number(resolution.get(field))
                       for field in ('firstAuditScore', 'secondAuditScore', 'scoreDifference'))
            or not scoring_difference_within_tolerance(resolution['scoreDifference'],
                                                       resolution['firstAuditScore'],
                                                       resolution['secondAuditScore'])
            or not _valid_sha(resolution.get('secondAuditSha256'))):
        return False
    if not multi_pass:
        a, b = resolution['firstAuditScore'], resolution['secondAuditScore']
        return (0 <= a <= 10 and 0 <= b <= 10
                and abs(abs(b - a) - resolution['scoreDifference']) < 1e-9
                and ('auditSha256' not in stage or stage['auditSha256'] == resolution['secondAuditSha256'])
                and ('finalScore' not in stage or (_finite_number(stage['finalScore']) and stage['finalScore'] == b)))
    attempts = resolution.get('thirdAttempts')
    return (_finite_number(resolution.get('thirdAuditScore'))
            and _finite_number(attempts) and 1 <= attempts <= 2 ** 53 - 1
            and int(attempts) == attempts
            and _valid_sha(resolution.get('firstAuditSha256'))
            and _valid_sha(resolution.get('thirdAuditSha256'))
            # A resolved third pass necessarily selects a pair ending in that pass.
            and resolution['secondAuditScore'] == resolution['thirdAuditScore']
            and resolution['secondAuditSha256'] == resolution['thirdAuditSha256']
            and stage.get('auditSha256') == resolution['secondAuditSha256']
            and _finite_number(stage.get('finalScore'))
            and abs(stage['finalScore'] - resolution['secondAuditScore']) < 1e-9
            and abs(abs(resolution['secondAuditScore'] - resolution['firstAuditScore'])
                    - resolution['scoreDifference']) < 1e-9)


if __name__ == '__main__':
    from runtime_guard import require_external_runtime
    require_external_runtime('scoring_stability.py')
    raise SystemExit('这是只读评分证明模块，请通过正常分析或页面发布入口使用。')
