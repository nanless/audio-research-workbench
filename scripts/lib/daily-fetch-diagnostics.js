'use strict';
// These observations never participate in candidate selection or coverage approval.
const { createHash } = require('node:crypto');

function identity(paper) {
    const raw = typeof paper === 'string' ? paper : paper?.arxivId || paper?.paper_id || paper?.id;
    const match = /^(\d{4}\.\d{4,5})(?:v([1-9]\d*))?$/.exec(raw || '');
    if (!match) return null;
    return { id: match[1], version: match[2] || null };
}

function watchPublished(versions = new Map()) {
    const observations = new Map();
    return {
        observe(paper, source) {
            const row = identity(paper);
            if (!row?.version) return;
            const prior = versions.get(row.id);
            if (prior && BigInt(prior) >= BigInt(row.version)) return;
            const reason = prior ? 'newerRevision' : 'publishedRevisionUnknown';
            observations.set([row.id, row.version, source].join('/'), { ...row, prior: prior || null, source, reason });
        },
        rows() { return [...observations.values()].sort((a,b) => a.id.localeCompare(b.id) || a.source.localeCompare(b.source)); }
    };
}

function abstractHash(paper) {
    const normalized = String(paper.abstract || paper.summary || '').trim().replace(/\s+/gu, ' ');
    return createHash('sha256').update(normalized).digest('hex');
}

function diagnose(checkpoint, merged, observations = []) {
    const sources = [], categories = new Map(), abstracts = new Map();
    for (const name of [...checkpoint.categoryOrder, 'huggingface']) {
        const hf = name === 'huggingface';
        const entry = hf ? checkpoint.huggingface : checkpoint.arxiv[name];
        const provider = entry?.health?.provider;
        sources.push({ name, timeField: hf ? 'hfSelectedAt' : 'published', status: entry?.status ?? 'missing',
            covered: provider?.window?.covered === true, witness: provider?.continuity?.expectedId ?? null,
            matched: provider?.continuity?.encounterVerified ?? null });
        for (const paper of entry?.papers || []) {
            const id = identity(paper)?.id;
            if (!id) continue;
            if (!hf) {
                if (!categories.has(id)) categories.set(id, new Set());
                categories.get(id).add(name);
            }
            if (!abstracts.has(id)) abstracts.set(id, {});
            abstracts.get(id)[hf ? 'huggingface' : 'arxiv'] ??= abstractHash(paper);
        }
    }
    const differences = [], crossListed = [];
    for (const paper of merged) {
        const id = identity(paper)?.id;
        const values = abstracts.get(id);
        if (categories.get(id)?.size > 1) crossListed.push({id, categories: [...categories.get(id)]});
        if (!values?.arxiv || !values.huggingface || values.arxiv === values.huggingface) continue;
        const adopted = abstractHash(paper);
        differences.push({id, ...values, adopted, reason: adopted === values.arxiv
            ? 'arxivPriority' : adopted === values.huggingface ? 'huggingfaceFallback' : 'needsReview'});
    }
    return { sources, crossListed, differences, observedPublishedOnly: observations };
}

function replayWindows(batches) {
    const seen = new Set(), output = [];
    let previous;
    for (const {checkpoint, raw, selected} of batches) {
        const boundary = checkpoint.fetchBoundary;
        if (checkpoint.batchId !== raw.batchId || selected.batchId !== raw.batchId
            || checkpoint.fetchSourcesSha256 !== raw.fetchSourcesSha256
            || selected.rawPapersSha256 !== raw.rawPapersSha256
            || (previous && boundary.continuity.originalSince !== previous.until)) throw new Error('批次或窗口衔接不符');
        const diagnostics = diagnose(checkpoint, raw.papers);
        if (diagnostics.sources.some(s => s.status !== 'complete' || !s.covered || (s.witness && !s.matched))) {
            throw new Error('来源覆盖未完成');
        }
        const witnesses = new Map(boundary.continuity.witnesses.arxiv.map(w =>
            [w.categoryId, Math.floor(Date.parse(w.published) / 60000) * 60000]));
        const sourceIds = new Map();
        for (const name of checkpoint.categoryOrder) {
            for (const p of checkpoint.arxiv[name].papers) {
                const id = identity(p).id;
                if (!sourceIds.has(id)) sourceIds.set(id, []);
                sourceIds.get(id).push([name, Date.parse(p.published)]);
            }
        }
        const hf = new Set(checkpoint.huggingface.papers.map(p => identity(p).id));
        const cut = [], localWitness = [];
        for (const p of selected.papers) {
            const id = identity(p).id;
            if (hf.has(id)) continue;
            const hits = sourceIds.get(id) || [];
            if (!hits.some(([,time]) => time >= Date.parse(boundary.since) && time <= Date.parse(boundary.until))) {
                throw new Error('共同窗口未覆盖入选编号 ' + id);
            }
            if (!hits.some(([k,time]) => !Number.isFinite(witnesses.get(k)) || time >= witnesses.get(k))) localWitness.push(id);
            if (previous && !hits.some(([,time]) => time >= Date.parse(previous.until))) cut.push({id, seenEarlier:seen.has(id)});
        }
        output.push({date:raw.batchDate, selected:selected.papers.length, cut, localWitness, ...diagnostics});
        for (const p of raw.papers) seen.add(identity(p).id);
        previous = boundary;
    }
    return output;
}

module.exports = { diagnose, watchPublished, replayWindows };

if (require.main === module) {
    const fs = require('node:fs'), path = require('node:path');
    const folders = process.argv.slice(2);
    if (!folders.length) throw new Error('按日期从早到晚传入各批记录目录');
    const batches = folders.map(folder => {
        const read = name => JSON.parse(fs.readFileSync(path.join(folder, name + '.json')));
        return {checkpoint:read('fetch-checkpoint'), raw:read('raw-candidates'), selected:read('filtered-papers')};
    });
    console.log(JSON.stringify(replayWindows(batches)));
}
