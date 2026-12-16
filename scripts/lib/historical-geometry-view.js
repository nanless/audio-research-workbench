'use strict';

// 在原历史拒稿和正式暂存签发之后派生出版资产。绝不改动暂存目录或原图。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual: equal } = require('node:util');
const { readStableFile } = require('./historical-conference-page-projections');
const { strictJson } = require('./strict-json');
const { buildChildProcessEnv } = require('../env-loader');
const runner = require('./historical-direct-rewrite-runner');
const fresh = require('./fresh-arxiv-rewrite-source');
const { stableHash } = runner;
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const check = (ok, message) => { if (!ok) throw new Error('历史原页展示被拒绝：' + message); };
const one = (rows, message) => { check(rows.length === 1, message); return rows[0]; };
const read = file => readStableFile(file, '历史原页来源', 128 * 1024 * 1024);
const parse = file => strictJson(file.bytes, file.filename);
const script = path.resolve(__dirname, '../historical_geometry_view.py');

function selected(view, manifest) {
    check(view.report.missing === 0, '原审查未完整结算');
    const ids = new Set(manifest.deferred.filter(x => x.action === 'geometry').map(x => x.key));
    const issues = view.report.issues.filter(i => ids.has(i.key));
    check(issues.length > 0 && issues.length === ids.size, '没有明确登记的几何拒稿');
    for (const issue of issues) {
        check(issue.kind === 'content' && issue.unit === 'images'
            && /^arxiv:\d{4}\.\d{4,5}$/.test(issue.paperId)
            && /^content\/posts\/[A-Za-z0-9._-]+\.md$/.test(issue.path)
            && !/^content\/posts\/\d{4}-\d\d-\d\d\.md$/.test(issue.path)
            && /^[a-f0-9]{64}:\d+$/.test(issue.key), '仅支持正式单篇图片内容拒稿');
    }
    // 其它修订会改变父稿。混合项只登记待处理，不能用旧拒稿覆盖新稿。
    const pure = issues.filter(i => view.report.issues.every(j => j.key === i.key
        || (j.paperId !== i.paperId && j.path !== i.path)));
    check(pure.length, '所有几何项均有其它问题，先核对修订后的审查结果');
    return { pure, pending: issues.filter(x => !pure.includes(x)).map(x => x.key) };
}

function sourceIssue(view, issue) {
    const cp = path.join(view.dir, 'semantic-review-checkpoints');
    const stem = digest([issue.path, 'images', '0', issue.inputSha256].join('\0'));
    const records = fs.readdirSync(cp).filter(f => f.startsWith(stem + '.attempt-')
        && /^[a-f0-9]{64}\.attempt-\d{3,}\.json$/.test(f)).map(f => read(path.join(cp, f)));
    const matched = one(records.filter(r => r.fileSha256 === issue.attemptFileSha256), '原拒稿文件缺失或漂移');
    const input = parse(matched);
    check(input.checkpointSha256 === issue.key.split(':')[0]
        && input.protocol.protocolSha256 === view.header.protocolSha256
        && input.identity === issue.path && input.inputSha256 === issue.inputSha256
        && input.result.passed === false && input.unit === 'images'
        && input.result.issues[Number(issue.key.split(':')[1])]?.description === issue.description,
    '拒稿未绑定原始页面和协议');
    return { input, raw: matched.bytes.toString('base64') };
}

function decisionProof(unit, events, aid, position, notBefore) {
    const expected = one(unit.events.filter(e => e.eventId === unit.decisionEventId), '模型拒稿响应不唯一');
    check(unit.passed === false && unit.evidence?.pagePosition === position
        && expected.stage === 'publish.figure' && expected.outcome === 'completed'
        && /^[a-f0-9]{64}$/.test(expected.outputTextSha256) && /^[a-f0-9]{64}$/.test(expected.inputSha256),
    '图片位置、请求或终态不符');
    const { isUsageEventFormat } = require('./llm-usage');
    const start = one(events.filter(e => e.value.kind === 'request_started'), '缺少唯一请求开始');
    const end = one(events.filter(e => e.value.kind === 'request'), '缺少唯一请求终态');
    const match = e => isUsageEventFormat(e) && e.runtime === 'python' && e.workflow === 'history'
        && e.paperId === aid && e.eventId === expected.eventId && e.stage === expected.stage
        && e.logicalRequestId === expected.logicalRequestId && e.transportAttempt === expected.transportAttempt
        && e.inputSha256 === expected.inputSha256;
    check(match(start.value) && match(end.value) && start.value.outcome === 'result_unknown'
        && end.value.outcome === 'completed' && end.value.outputTextSha256 === expected.outputTextSha256
        && Date.parse(start.value.at) >= Date.parse(notBefore) && Date.parse(start.value.at) <= Date.parse(end.value.at)
        && Date.parse(end.value.at) <= Date.now(), '模型事件或输出与历史费用记录不同');
    const ref = ({ relativePath, fileSha256 }) => ({ relativePath, fileSha256 });
    return { decisionEventId: expected.eventId, inputSha256: expected.inputSha256,
        outputTextSha256: expected.outputTextSha256, start: ref(start), terminal: ref(end) };
}

function decision(view, files, input, aid, position, cache) {
    const unit = one((input.result.reviewEvidence?.units || []).filter(u => u.passed === false),
        '模型拒稿缺少独立决策');
    check(/^[a-f0-9-]{36}$/.test(unit.decisionEventId), '费用事件身份无效');
    if (!cache.index) {
        cache.index = new Map();
        cache.baseline = parse(read(path.join(view.dir, 'plan.json'))).createdAt;
        const date = new Date(Date.parse(cache.baseline) + 8 * 3600000).toISOString().slice(0, 10);
        const { listUsageLedgerFiles } = require('./llm-usage-ledger');
        for (const { file, relativePath } of listUsageLedgerFiles(files.llmUsageDir)) {
            if (relativePath.includes('/') && relativePath.slice(0, 10) < date) continue;
            const raw = readStableFile(file, '历史审查用量', 4 * 1024 * 1024);
            if (!raw.bytes.includes('publish.figure')) continue;
            const e = parse(raw);
            if (e.stage !== 'publish.figure' || !['request_started','request'].includes(e.kind)) continue;
            if (!cache.index.has(e.eventId)) cache.index.set(e.eventId, []);
            cache.index.get(e.eventId).push({ relativePath, fileSha256: raw.fileSha256, value: e });
        }
    }
    return decisionProof(unit, cache.index.get(unit.decisionEventId) || [], aid, position, cache.baseline);
}

function restaging(parent, active, original, current, root) {
    const stripStage = ({ staging, updatedAt, ...other }) => {
        const { directory, pageStaging, ...input } = staging;
        return { other, input };
    };
    const stripRenderer = ({ rendererImplementationSha256, manifestSha256, ...details }) => details;
    check(equal(stripStage(parent), stripStage(active)) && equal(stripRenderer(original), stripRenderer(current))
        && original.manifestSha256 === parent.staging.pageStaging.manifestSha256
        && current.manifestSha256 === active.staging.pageStaging.manifestSha256
        && original.stagingBindingSha256 === parent.staging.stagingBindingSha256
        && current.stagingBindingSha256 === active.staging.stagingBindingSha256,
    '跨暂存重放只允许渲染器身份变化，不得更换父稿、来源、页面或资产');
    const directory = path.relative(root, active.staging.directory).split(path.sep).join('/');
    check(directory && !directory.startsWith('..') && !path.isAbsolute(directory), '暂存目录超出授权范围');
    return { directory, manifestSha256: current.manifestSha256, priorManifestSha256: original.manifestSha256,
        rendererImplementationSha256: current.rendererImplementationSha256,
        priorRendererImplementationSha256: original.rendererImplementationSha256,
        stagingBindingSha256: current.stagingBindingSha256, pageSetSha256: current.pageSetSha256,
        assetSetSha256: current.assetSetSha256, analysisFileSha256: current.analysis.analysisFileSha256 };
}

function derive(view, files, issue, active = view.entries.get(issue.paperId), currentRoot = files.historicalDirectRewriteStagingDir, ledger = {}) {
    const api = require('./historical-review-recovery');
    const parent = view.entries.get(issue.paperId);
    const identity = api.parentIdentity(parent);
    const item = one(view.work.queue.filter(x => x.paperId === issue.paperId), '原计划没有唯一论文');
    check(item.route.kind === 'arxiv-fresh-fetch' && issue.paperId === 'arxiv:' + item.route.arxivId
        && parent.runId === item.runId && parent.source.generation === view.header.sourceGeneration,
    '原稿、来源代次或 arXiv 身份漂移');
    const original = runner.replayDirectPageStaging({
        plan: view.work, item, active: parent, stagingRoot: files.historicalDirectRewriteStagingDir,
        executionRoot: files.historicalDirectRewriteExecutionDir, freshArxivSourceRoot: files.freshArxivFetchedSourcesDir,
        publicationMetadataRoot: files.historicalArxivPublicationMetadataDir
    });
    const current = active === parent ? original : runner.replayDirectPageStaging({
        plan: view.work, item, active, stagingRoot: currentRoot, executionRoot: files.historicalDirectRewriteExecutionDir,
        freshArxivSourceRoot: files.freshArxivFetchedSourcesDir, publicationMetadataRoot: files.historicalArxivPublicationMetadataDir
    });
    const stageProof = restaging(parent, active, original, current, currentRoot);
    const aid = item.route.arxivId;
    const page = one(original.pages.filter(x => x.pagePath === issue.path), '原已审页面不唯一');
    check(page.contentSha256 === issue.pageSha256 && original.manifestSha256 === identity.stageSha256
        && page.stagedPath === 'pages/' + issue.path, '原暂存页内容漂移');
    const analysis = read(path.join(files.historicalDirectRewriteExecutionDir, item.runId,
        parent.source.sourceRunIdentitySha256, 'analysis.json'));
    const paper = parse(analysis);
    const stage = paper.analysisManifest.stages.apiReaderArticle;
    check(analysis.fileSha256 === identity.analysisFileSha256 && stableHash(paper) === identity.analysisRecordSha256
        && paper.directPaperId === issue.paperId && paper.apiReaderArticleSha256 === stage.articleSha256
        && paper.apiReaderPlanSha256 === stage.planSha256 && stableHash(paper.apiReaderFigures) === stage.figuresSha256,
    '原签发记录变化');
    const source = fresh.readFreshArxivRewriteSource({ rootDir: files.freshArxivFetchedSourcesDir,
        arxivId: aid, generation: parent.source.generation });
    const { manifest } = source;
    const sourceFiles = { 'source.txt': manifest.text.responseSha256, 'source.pdf': manifest.pdf.responseSha256,
        'source-runtime.json': manifest.runtimeMetadata.responseSha256, 'source-manifest.json': source.sourceManifestSha256 };
    check(sourceFiles['source-manifest.json'] === parent.source.sourceManifestSha256
        && sourceFiles['source.pdf'] === parent.source.pdfSha256 && sourceFiles['source.txt'] === paper.sourceSha256,
    '四份原始来源不同');
    const { input, raw } = sourceIssue(view, issue);
    const oldPage = read(path.join(view.dir, 'generation', 'bundle', issue.path));
    check(oldPage.fileSha256 === issue.pageSha256, '实际受审页面 SHA 不符');
    const match = issue.description.match(/^图片 (\d+)（(\/audio-research-portal\/images\/papers\/[^）]+)）疑似裁切残缺：/);
    const position = match ? Number(match[1]) : one((input.result.reviewEvidence?.units || [])
        .filter(u => u.passed === false), '无法定位被拒图片').evidence.pagePosition;
    const usage = match ? null : decision(view, files, input, aid, position, ledger);
    const figure = paper.apiReaderFigures[position - 1];
    check(Number.isSafeInteger(position) && position > 0 && figure
        && Number.isSafeInteger(figure.ordinal) && figure.ordinal > 0, '缺少原受审图片位置');
    const dom = one(source.runtimeDetails.structuredArtifacts.figures.filter(x => x.ordinal === figure.ordinal),
        '原封存图序不唯一');
    const prefix = 'static/images/papers/' + aid + '/figure-' + figure.ordinal + '-';
    const oldPath = prefix + figure.assetSha256.slice(0, 16) + '.png';
    const oldAsset = read(path.join(view.dir, 'generation', 'bundle', oldPath));
    check(oldAsset.fileSha256 === figure.assetSha256 && original.assets.some(x => x.path === oldPath
        && x.sha256 === oldAsset.fileSha256), '原资产不属于该篇');
    const packet = { paperId: issue.paperId, issue, attempt: raw, oldPage: oldPage.bytes.toString('base64'),
        oldAsset: oldAsset.bytes.toString('base64'), sourceFiles, pdf: source.pdf.toString('base64'), figure, dom };
    const output = execFileSync('bash', [path.resolve(__dirname, '../python-runtime.sh'), '-B', script], {
        cwd: path.resolve(__dirname, '../..'), env: buildChildProcessEnv({}, ['PD_PYTHON_RUNTIME_VERIFIED_BIN']),
        input: JSON.stringify(packet), maxBuffer: 48 * 1024 * 1024, timeout: 120000
    });
    const result = strictJson(output, '历史图像派生结果');
    const newPage = Buffer.from(result.page, 'base64'), asset = Buffer.from(result.asset, 'base64');
    const newPath = prefix + digest(asset).slice(0, 16) + '.png';
    check(result.pagePosition === position && digest(asset) === result.proof.assetSha256 && newPath !== oldPath
        && digest(newPage) !== issue.pageSha256 && result.proof.figureOrdinal === figure.ordinal
        && result.proof.originalReaderPixelSha256 === oldAsset.fileSha256, '图像派生结果与原声明不符');
    return { newPage, asset, record: {
        issueKey: issue.key, attemptFileSha256: issue.attemptFileSha256, inputSha256: issue.inputSha256,
        parent: identity, usage, stageProof, articleSha256: stage.articleSha256, planSha256: stage.planSha256,
        figuresSha256: stage.figuresSha256, pagePosition: position, page: issue.path,
        oldPageSha256: issue.pageSha256, newPageSha256: digest(newPage),
        oldPath, newPath, proof: result.proof
    } };
}

function reconstruct(input, files, publicationId) {
    const api = require('./historical-review-recovery');
    const pub = require('./historical-direct-publication');
    const root = files.historicalDirectPublicationDir;
    check(input && Object.keys(input).sort().join(',') === 'currentRegistryFile,manifestFile,planFile,registryFile'
        && Object.values(input).every(x => typeof x === 'string' && path.isAbsolute(x)
            && path.normalize(x) === x && x.endsWith('.json')), '缺少规范绝对路径');
    const oldId = path.basename(path.dirname(input.manifestFile));
    check(pub.UUID_RE.test(oldId) && oldId !== publicationId
        && path.dirname(input.manifestFile) === path.join(root, oldId)
        && /^recovery-[a-f0-9]{64}\.json$/.test(path.basename(input.manifestFile))
        && path.dirname(input.planFile) === files.historicalDirectRewritePlanDir
        && input.registryFile.startsWith(path.dirname(root) + path.sep)
        && input.currentRegistryFile.startsWith(path.dirname(root) + path.sep), '父批次或已登记恢复清单位置无效');
    const baseline = pub.loadPlan({ outputRoot: root, publicationId: oldId }).plan;
    check(!baseline.authorityProof.geometryView, '不接受再次套用旧展示');
    const raw = read(input.manifestFile);
    const manifest = parse(raw);
    const view = api.inspect({ publicationId: oldId, planFile: input.planFile,
        registryFile: input.registryFile, generation: manifest.header.sourceGeneration }, files);
    check(view.report.missing === 0 && manifest.header.publicationId === oldId
        && input.manifestFile === path.join(view.dir, 'recovery-' + manifest.manifestSha256 + '.json')
        && equal(api.makeManifest(view, { header: manifest.header, routes: manifest.routes }), manifest),
    '原轮未结算或恢复清单不再匹配原始失败全集');
    const { pure, pending } = selected(view, manifest);
    const snapshot = read(input.currentRegistryFile);
    const prepared = runner.normalizeRegistry(parse(snapshot), view.work);
    const replay = runner.replayRegistryJournal(input.currentRegistryFile, prepared, view.work);
    const registry = replay.registry;
    const currentRegistry = { fileSha256: snapshot.fileSha256, registrySha256: registry.registrySha256,
        ...(replay.replayedCount > 0 && replay.journalFile ? {
            journalFileSha256: read(replay.journalFile).fileSha256, journalReplayedCount: replay.replayedCount
        } : {}) };
    const ledger = {};
    const rows = pure.map(i => derive(view, files, i, one(registry.entries.filter(e => e.paperId === i.paperId),
        '新登记表无法唯一对应原论文'), files.historicalDirectRewriteStagingDir, ledger));
    check(read(input.manifestFile).fileSha256 === raw.fileSha256, '读取中恢复清单变化');
    const dependencies = [__filename, script, ...['reader_pdf_page_asset.py', 'reader_cropped_figure_page_asset.py',
        'reader_inline_svg.py', 'figure_crop_quality_gate.py', 'pdf_figure_table_extract.py'].map(name => path.resolve(__dirname, '..', name))];
    const declaration = { contract: 'historical-direct-pdf-publication-view-v1', input,
        manifestFileSha256: raw.fileSha256, manifestSha256: manifest.manifestSha256,
        sourceHeader: view.header, currentRegistry, pending, targets: rows.map(x => x.record),
        implementationSha256: stableHash(dependencies.map(f => ({ file: path.basename(f), sha256: read(f).fileSha256 }))) };
    return { declaration, rows };
}

const KIND = 'historical-pdf-publication-view';
function project(artifacts, rows) {
    const map = new Map(artifacts.map(a => [a.path, a]));
    const bytes = new Map();
    check(map.size === artifacts.length && rows.length, '文件集合或图片目标为空或重复');
    for (const { record: r, newPage, asset } of rows) {
        const page = map.get(r.page), image = map.get(r.oldPath);
        check(page?.sha256 === r.oldPageSha256 && page.source.kind === 'direct-page-staging'
            && image?.sha256 === r.proof.originalReaderPixelSha256 && image.source.kind === 'direct-page-asset'
            && !map.has(r.newPath) && !bytes.has(r.page) && digest(newPage) === r.newPageSha256
            && digest(asset) === r.proof.assetSha256 && page.producers.length === 1
            && page.producers[0].paperId === r.parent.paperId && page.producers[0].runId === r.parent.runId
            && r.parent.stageSha256 === r.stageProof.priorManifestSha256
            && page.producers[0].manifestSha256 === r.stageProof.manifestSha256
            && page.source.directory === r.stageProof.directory && image.source.directory === r.stageProof.directory
            && r.parent.analysisFileSha256 === r.stageProof.analysisFileSha256
            && equal(page.producers, image.producers), '父页面、共享资产、新稿或原始登记已变化');
        const source = { kind: KIND, targetSha256: stableHash(r) };
        map.set(page.path, { ...page, sha256: r.newPageSha256,
            source: { ...page.source, geometryTargetSha256: source.targetSha256 } });
        map.delete(image.path);
        map.set(r.newPath, { ...image, path: r.newPath, baselineSha256: null, sha256: r.proof.assetSha256, source });
        bytes.set(r.page, newPage);
        bytes.set(r.newPath, asset);
    }
    return { artifacts: [...map.values()].sort((a,b) => a.path.localeCompare(b.path)), bytes };
}

function uniqueReferences(artifacts, bytes, rows, source) {
    for (const file of artifacts.filter(a => a.path.endsWith('.md'))) {
        const data = bytes.get(file.path) || source(file);
        check(digest(data) === file.sha256, '原文件复验失败');
        for (const { record: r } of rows) {
            check(!data.includes(r.oldPath.slice('static'.length))
                && data.includes(r.newPath.slice('static'.length)) === (file.path === r.page),
            '图片存在额外页面引用或目标缺图');
        }
    }
}
function attach(authority, options, publicationId, source) {
    if (!options?.geometryManifest && !options?.geometryRegistry) return authority;
    const input = { manifestFile: options.geometryManifest, registryFile: options.geometryRegistry,
        planFile: options.planFile, currentRegistryFile: options.registryFile };
    const { declaration, rows } = reconstruct(input, require('../config').FILES, publicationId);
    check(equal(declaration.currentRegistry, authority.proof.registry) && !authority.proof.supplement && declaration.sourceHeader.planSha256 === authority.plan.planSha256,
        '仅支持同一原始计划中的单计划历史论文');
    const { artifacts, bytes } = project(authority.artifacts, rows);
    uniqueReferences(artifacts, bytes, rows, item => source(item, authority.roots));
    const proof = { ...authority.proof, geometryView: declaration };
    delete proof.proofSha256;
    proof.proofSha256 = stableHash(proof);
    return { ...authority, proof, artifacts, geometryBytes: bytes };
}
function rebuild(plan) {
    const proof = plan.authorityProof, view = proof.geometryView;
    if (!view) {
        check(!plan.files.some(f => f.source?.kind === KIND || f.source?.geometryTargetSha256), '出版展示缺复核声明');
        return;
    }
    const { declaration, rows } = reconstruct(view.input, require('../config').FILES, plan.publicationId);
    const { proofSha256, ...body } = proof;
    check(proofSha256 === stableHash(body) && proof.artifactSetSha256 === stableHash(proof.artifacts)
        && equal(declaration.currentRegistry, proof.registry) && declaration.sourceHeader.planSha256 === proof.plan.planSha256 && equal(declaration, view),
    '原始文件或出版展示证明变化');
    const { artifacts, bytes } = project(proof.artifacts, rows);
    check(artifacts.length === plan.files.length && artifacts.every((f, i) => {
        const saved = plan.files[i];
        return saved.path === f.path && saved.sha256 === f.sha256 && equal(f.source, saved.source)
            && equal(f.producers, saved.producers);
    }), '发布计划未精确覆盖展示文件');
    return { artifacts, bytes, rows };
}
function recheck(plan, readBundle) {
    const projection = rebuild(plan);
    if (!projection) return;
    const { artifacts, bytes, rows } = projection;
    for (const [name, expected] of bytes) check(readBundle(name).equals(expected), '受审页面或 PNG 与重放结果不符');
    uniqueReferences(artifacts, bytes, rows, item => readBundle(item.path));
}
module.exports = { attach, rebuild, recheck, selected, decisionProof, restaging, derive, project, uniqueReferences };
