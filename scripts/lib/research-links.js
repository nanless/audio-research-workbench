'use strict';

// Read-only research associations. A link never replaces a canonical paper key.
const { createHash } = require('node:crypto');
const { canonical } = require('./protocol-codec');
const { isDeepStrictEqual } = require('node:util');

function digest(value) {
    return createHash('sha256').update(canonical(value)).digest('hex');
}

function normalize(value) {
    if (typeof value !== 'string') throw new Error('题名或作者必须为文本');
    return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
}

function titleKey(title) {
    return normalize(title.replace(/(\d+)\s*\^\s*\{?\\circ\}?/g,'$1°'));
}

function authors(names) {
    if (!Array.isArray(names) || !names.length || names.some(n=>!normalize(n))) return null;
    return names.map(normalize);
}

function propose(left, right) {
    const key = titleKey(left.title);
    if (!key || key !== titleKey(right.title)) return null;
    if (left.identity === right.identity) throw new Error('不能关联自身');
    for (const record of [left,right]) {
        if (!record.identity || !/^[a-f0-9]{64}$/.test(record.sourceSha256)) throw new Error('缺少可回查身份或来源');
    }
    const sameAuthors = !!authors(left.authors) && isDeepStrictEqual(authors(left.authors),authors(right.authors));
    const evidence = {left:left.identity,right:right.identity,sourceHashes:[left.sourceSha256,right.sourceSha256],
        key, authorLists:[left.authors || [], right.authors || []], links:[left.links || [],right.links || []]};
    return {left,right, key, sameAuthors, evidenceSha256:digest(evidence),
        reason:sameAuthors ? 'titleAndOrderedAuthors' : 'reviewAuthorDifference'};
}

// Callers must supply a frozen sequence. Never treat a title hit as an approval.
function reviewState(evidenceSha256, history = []) {
    if (!Array.isArray(history) || !/^[a-f0-9]{64}$/.test(evidenceSha256)) throw new Error('无效关联凭据');
    let confirmed = false, previous = null;
    for (const row of history) {
        if (!row || row.previous !== previous || row.evidenceSha256 !== evidenceSha256
            || row.action !== (confirmed ? 'revoke' : 'confirm')
            || !['reviewer','reason'].every(k=>typeof row[k] === 'string' && row[k].trim())) {
            throw new Error('关联处置的顺序、证据或复核人无效');
        }
        previous = digest(row);
        confirmed = !confirmed;
    }
    return {confirmed, previous};
}

function summarize(pairs, reviews = {}, threshold = 8) {
    if (!Number.isFinite(threshold)) throw new Error('分数线无效');
    const ids = new Set(), approved = new Set(), keys = new Set();
    const rows = pairs.map(pair=>{
        const expected = propose(pair.left,pair.right);
        if (!expected || !isDeepStrictEqual(expected,pair) || keys.has(pair.evidenceSha256)) throw new Error('关联证据漂移或重复');
        keys.add(pair.evidenceSha256);
        const history = reviews[pair.evidenceSha256] || [];
        const {confirmed} = reviewState(pair.evidenceSha256, history);
        const records = [pair.left,pair.right];
        for (const r of records) {
            ids.add(r.identity);
            if (confirmed) {
                if (approved.has(r.identity)) throw new Error('同一版本有多个确认对象，须复核');
                approved.add(r.identity);
            }
        }
        const hits = records.filter(r=>r.accepted && r.page && Number.isFinite(r.score) && r.score >= threshold)
            .map(r=>({identity:r.identity,score:r.score,page:r.page}));
        return {...pair,history,confirmed,hits};
    });
    if (Object.keys(reviews).some(k=>!keys.has(k))) throw new Error('处置包含未匹配的来源');
    return {rows, matchedVersions:ids.size, confirmedPairs:approved.size/2,
        matchedResearchCount:ids.size-approved.size/2};
}
module.exports = { digest, normalize, titleKey, authors, propose, reviewState, summarize };
