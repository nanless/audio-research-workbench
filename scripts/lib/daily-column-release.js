'use strict';
// A PDF may establish authorship across an interleaved column. The URL, original
// quote, availability and file-level evidence must separately pass normal replay.
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const sha = data => createHash('sha256').update(data).digest('hex');
const stable = x => require('./daily-fresh-source-plan').stableHash(x);
const fresh = require('./fresh-analysis-context');
const program = path.resolve(__dirname, '../reader_daily_pdf_column_release.py');
const lead = 'Our code and models are available at';
const families = ['code', 'model'];
const prop = 'dailyPdfColumnRelease';
const sourceKeys = ['runId','sourceSha256','structuredArtifactsSha256','sourceManifestSha256','sourceGeneration','sourceSnapshotSha256'];
function need(value, why) {
    if (!value) throw Object.assign(new Error('日更双栏 PDF 作者声明复核失败，' + why),
        { code: 'DAILY_COLUMN_RELEASE_INTEGRITY', retryable: false });
}
function probeFor(probes, url) {
    if (!Array.isArray(probes)) return null;
    const matched = probes.filter(p => p && [p.url,p.originalUrl,p.canonicalUrl].includes(url));
    if (matched.length !== 1) return null;
    const [p] = matched;
    return p.platform === 'github' && p.url === url && p.canonicalUrl === url && 'https://github.com/'+p.repoId === url
        && !p.originalUrl && p.ok === true && p.status === 200 && p.privateRepo === false
        && p.fileListingStatus === 'complete' && p.treeTruncated === false && p.placeholderSuspected === false
        && p.hasCodeFiles === true && p.hasWeightFiles === true && p.gated !== true ? p : null;
}
function eligible(r) {
    return r?.origin === 'paper_source' && r.originalUrl === r.finalUrl && same(r.redirects, [])
        && r.availability === 'available' && r.status === 200 && r.retryable === false
        && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(r.originalUrl)
        && !r.sourceUrlToken && !r.authenticatedPdfFootnoteEvidence && typeof r.sourceQuote === 'string'
        && r.sourceQuote.startsWith(lead+' ') && r.sourceQuote.endsWith('\n '+r.originalUrl);
}
function derive(runId, paperId, url, text) {
    need(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)
        && /^\d{4}\.\d{4,5}$/.test(paperId), '来源格式不符');
    const current = fresh.getFreshAnalysisContext();
    if (current) need(fresh.isDailyFreshSourceScope() && current.runId === runId &&
        (!current.paperId || current.paperId.replace(/v\d+$/,'') === paperId), '当前稿件或运行不匹配');
    const runDir = path.join(require('../config').FILES.dailyFreshSourceRunsDir,runId);
    const run = require('./reader-proof-read-scope').readReaderProofJson(path.join(runDir, 'run.json')).value;
    need(fresh.isDailySourceRun(run) && run.runId === runId, '需真实日更计划');
    const source = fresh.readFreshSource(runDir, paperId, {runId, sourceExpectations:run.sourceExpectations});
    const descriptor = source.freshSourceDescriptor;
    need((text === undefined || source.text === text) && sha(source.text) === descriptor.sourceSha256
        && descriptor.paperId === paperId && descriptor.runId === runId, '全文或归属身份变化');
    const expect = {rootDir:path.join(runDir,'sources'),arxivId:paperId,generation:descriptor.sourceGeneration,
        sourceManifestSha256:descriptor.sourceManifestSha256,sourceSnapshotSha256:descriptor.sourceSnapshotSha256};
    fresh.assertSealedFourFileArxivRoot(expect.rootDir, '实际日更四文件目录');
    const read = () => require('./fresh-arxiv-rewrite-source').readFreshArxivRewriteSource(expect);
    const before = read(), pdfSha256 = sha(before.pdf), extractorSha256 = sha(fs.readFileSync(program));
    const out = JSON.parse(require('./reader-pdf-extraction-scope').runPdfExtractorJson(program, {
        pdfBuffer:before.pdf,pdfSha256,meta:{pdfSha256,url},tmpPrefix:'daily-column-proof-'
    }));
    const after = read();
    need(out.pdfSha256 === pdfSha256 && sha(after.pdf) === pdfSha256
        && same(before.manifest,after.manifest) && before.sourceManifestSha256 === after.sourceManifestSha256
        && same(before.runtimeDetails,after.runtimeDetails) && sha(fs.readFileSync(program)) === extractorSha256,
        '来源或程序在复核期间变化');
    const g = out.projection;
    if (!g) return null;
    const q = lead+' '+g.opposite[0].text+'\n '+url;
    const binding = require('./reader-resource-binding');
    if (g.lead.text !== lead || g.target.text !== url + '.' || g.pageNumber !== 1 ||
        source.text.split(url).length !== 2 || source.text.split(lead).length !== 2 ||
        !source.text.includes(q+'. '+g.opposite[1].text) || binding.paperSourceResourceQuote(source.text,url) !== q ||
        !same(binding.paperSourceResourceFacets(source.text,url), ['third_party'])) return null;
    const prior = binding.compareResourceAttribution({paperId,sourceText:source.text,
        sourceSha256:descriptor.sourceSha256,resource:{type:'third_party',originalUrl:url}});
    if (prior.review !== 'attribution-change' || prior.owner !== 'author' || prior.mentions.length !== 1
        || !same(prior.roles, families) || prior.mentions[0].third || prior.mentions[0].deferred) return null;
    return {kind:'daily-pdf-two-column-release-v1',runId,paperId,descriptor,pdfSha256,extractorSha256,
        geometry:g,url,sourceQuote:q,sourceQuoteSha256:sha(q),types:families.slice()};
}
function authorize(resources, paper, text, probes) {
    if (!fresh.isDailyFreshSourceScope() || paper?.source === 'conference' || !paper?.arxivId) return resources;
    const {runId} = fresh.getFreshAnalysisContext();
    const id = paper.arxivId.replace(/v\d+$/,'');
    const matching = resources.filter(r => r.type === 'third_party' && eligible(r) && probeFor(probes,r.originalUrl));
    if (matching.length !== 1) return resources;
    const [before] = matching;
    if (resources.filter(r => r.originalUrl === before.originalUrl).length !== 1) return resources;
    const evidence = derive(runId,id,before.originalUrl,text);
    if (!evidence || before.sourceQuote !== evidence.sourceQuote || before.sourceQuoteSha256 !== evidence.sourceQuoteSha256) return resources;
    checkPaper(evidence,paper);
    const proof = {...evidence,probeSha256:stable(probeFor(probes,before.originalUrl))};
    return resources.flatMap(original => original !== before ? [original] :
        families.map(type => ({...structuredClone(original), type, [prop]:structuredClone(proof)})));
}
function checkPaper(proof,paper) {
    need(proof.paperId === paper?.arxivId?.replace(/v\d+$/,'') && paper.sourceSha256 === proof.descriptor.sourceSha256 &&
        require('./daily-source-format').isFreshSourceProvenance(paper.freshRewriteProvenance)
        && same(paper.freshRewriteProvenance,paper.analysisManifest?.freshRewriteProvenance)
        && sourceKeys.every(key => paper.freshRewriteProvenance[key] === proof.descriptor[key]), '父稿来源不符');
}
function checkResource(r,text) {
    const proof = r[prop];
    need(eligible(r) && families.includes(r.type) && proof && /^[0-9a-f]{64}$/.test(proof.probeSha256), '类型或状态不符');
    const {probeSha256,...expected} = proof;
    const result = derive(proof.runId,proof.paperId,r.originalUrl,text);
    need(result && same(expected,result) && result.sourceQuote === r.sourceQuote && result.sourceQuoteSha256 === r.sourceQuoteSha256,'双栏来源证据不符');
    return true;
}
function checkShape(identity) {
    const marked = (identity?.resources||[]).filter(r=>r && Object.hasOwn(r,prop));
    if (!marked.length) return;
    const proof = marked[0][prop];
    need(proof && same(marked.map(r=>r.type),families) && same(marked[1][prop],proof)
        && identity.resources.filter(r=>r.originalUrl===proof.url).length===2,'两项声明须同时存在');
    need(marked.every(r => eligible(r) && r.originalUrl === proof.url),'原始声明或地址不符');
    return {proof,marked};
}
function checkSet(identity,probes,paper) {
    const shape = checkShape(identity);
    if (!shape) return;
    const {proof,marked} = shape;
    for (const r of marked) checkResource(r);
    const probe = probeFor(probes,proof.url);
    need(probe && stable(probe)===proof.probeSha256,'对应文件证据不符');
    if (paper) checkPaper(proof,paper);
}
function savedSourceText(paper) {
    const shape = checkShape(paper?.apiReaderResources);
    need(shape, '未提供双栏作者声明');
    checkSet(paper.apiReaderResources, paper.analysisManifest?.stages?.demoLinkScan?.artifactProbes, paper);
    const {runId,paperId} = shape.proof;
    const runDir = path.join(require('../config').FILES.dailyFreshSourceRunsDir,runId);
    const run = require('./reader-proof-read-scope').readReaderProofJson(path.join(runDir, 'run.json')).value;
    const source = fresh.readFreshSource(runDir, paperId, {runId, sourceExpectations:run.sourceExpectations});
    need(same(source.freshSourceDescriptor, shape.proof.descriptor), '冷重放来源已变化');
    return source.text;
}
module.exports = {authorize,checkResource,checkShape,checkSet,savedSourceText};
