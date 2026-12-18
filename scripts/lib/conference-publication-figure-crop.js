'use strict';

// Publication display derivations only. No Reader or process writes,
// source repair, analysis permission, budget release, or model input re-signing.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const codec = require('./protocol-codec');
const { pythonStableHashFromRaw } = require('./python-stable-json.js');
const { relocatePathWithinRoot, matchesRelocatedRepoPath } = require('./repo-rename-path.js');
const root = path.resolve(__dirname, '../..');
const CONTRACT = codec.contract('conference-publication-figure-crops');
const PROOF_CONTRACT = codec.contract('conference-publication-figure-crop-proof');
const MANIFEST = codec.contract('conference-publication-figure-crop-manifest');
const COMPLETE_PAGE_ROUTE = 'source-complete-page';
const PUBLICATION_VIEW_ROUTES = Object.freeze(['crop', 'source-page-view', COMPLETE_PAGE_ROUTE]);
const ORIGINAL_PAGE_PROGRAM = 'conference_publication_original_page.py';
const BATCH_CROP_PROGRAM = 'conference_publication_figure_crop_batch.py';
const SHA = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const failureSummaryByFileSha = new Map();
const MAX_FAILURE_SUMMARY_CACHE = 8192;
const verifiedCompatGitBlobs = new Set();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const stable = value => hash(JSON.stringify(canonical(value)));
const need = (value, message) => { if (!value) throw new Error('会议出版图片派生被拒：' + message); };
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

function cropHeader(value = null) {
    if (value === null) return codec.recordHeader(CONTRACT, CONTRACT);
    need(codec.hasValidHeader(value, CONTRACT), '保存的图片派生格式不合法');
    return codec.recordHeader(value.contract, CONTRACT, value.schemaFingerprint);
}
function proofHeaderForOutcome(header) {
    const proof = Object.hasOwn(header, 'schemaFingerprint')
        ? codec.declaredSchema(header.contract, CONTRACT, header.schemaFingerprint).proofFormat
        : codec.historicalHeader(PROOF_CONTRACT, 'source-bound-display-image');
    need(codec.hasValidHeader(proof, PROOF_CONTRACT)
        && equal(proof, codec.recordHeader(proof.contract, PROOF_CONTRACT, proof.schemaFingerprint)), '图片派生未绑定准确的单图证明格式');
    return proof;
}

const DISPLAY_MODES = Object.freeze({
    'source-pdf-attested-source-page-only': 'limited-original-page',
    'source-pdf-full-page': 'complete-original-page',
    'source-pdf-figure-crop': 'bounded-original-figure-crop'
});
function displayModeFamily(raw) {
    const matches = Object.keys(DISPLAY_MODES).filter(name => codec.isContract(raw, name));
    need(matches.length === 1, '图片展示模式不受支持');
    return matches[0];
}
function displayModeForGeometry(geometry, outcomeHeader) {
    const name = geometry.limitedSourcePageOnly ? 'source-pdf-attested-source-page-only'
        : geometry.fullPage ? 'source-pdf-full-page' : 'source-pdf-figure-crop';
    return outcomeHeader.schemaFingerprint ? codec.contract(name) : codec.historicalContract(name, DISPLAY_MODES[name]);
}
function blockedHeaderForOutcome(header) {
    const name = 'conference-publication-figure-crop-blocked';
    return header.schemaFingerprint ? codec.recordHeader(name, name) : codec.historicalHeader(name, 'blocked-display-only');
}

function beneath(parent, child) {
    const relative = path.relative(parent, child);
    need(relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative), '文件越出固定根目录');
    return child;
}
function regular(filename, limit = 64 * 1024 * 1024) {
    need(path.isAbsolute(filename), '文件必须使用绝对路径');
    const pieces = filename.split(path.sep).filter(Boolean); let cursor = path.parse(filename).root;
    for (const piece of pieces) {
        cursor = path.join(cursor, piece); const info = fs.lstatSync(cursor);
        need(!info.isSymbolicLink(), '不接受符号链接');
    }
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        need(stat.isFile() && stat.nlink === 1 && stat.size >= 1 && stat.size <= limit, '文件类型、链接数或大小不合法');
        const bytes = fs.readFileSync(fd); need(bytes.length === stat.size, '读取期间文件大小改变');
        return { bytes, sha256: hash(bytes) };
    } finally { fs.closeSync(fd); }
}
function assertNoSymlinkDirectory(directory) {
    need(path.isAbsolute(directory), '目录必须使用绝对路径');
    const pieces = directory.split(path.sep).filter(Boolean); let cursor = path.parse(directory).root;
    for (const piece of pieces) {
        cursor = path.join(cursor, piece); const info = fs.lstatSync(cursor);
        need(!info.isSymbolicLink() && info.isDirectory(), '目录不安全');
    }
}
function regularDirectChild(directory, name, limit = 64 * 1024 * 1024) {
    const filename = path.join(directory, name);
    const info = fs.lstatSync(filename);
    need(!info.isSymbolicLink() && info.isFile() && info.nlink === 1, '文件类型或链接数不合法');
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
        const stat = fs.fstatSync(fd);
        need(stat.isFile() && stat.nlink === 1 && stat.size >= 1 && stat.size <= limit, '文件类型、链接数或大小不合法');
        const bytes = fs.readFileSync(fd); need(bytes.length === stat.size, '读取期间文件大小改变');
        return { bytes, sha256: hash(bytes) };
    } finally { fs.closeSync(fd); }
}
function readFailureSummary(directory, name) {
    const file = regularDirectChild(directory, name);
    const cached = failureSummaryByFileSha.get(file.sha256);
    if (cached) return cached;
    const record = JSON.parse(file.bytes.toString('utf8'));
    const relevant = record && record.stage === 'image' && record.failureKind === 'content' && record.completed === true;
    let selfHashOk = false, headerOk = false;
    if (relevant) {
        headerOk = codec.hasValidHeader(record, 'conference-page-content-review-failure');
        const copy = { ...record }; const declared = copy.failureSha256; delete copy.failureSha256;
        selfHashOk = SHA.test(declared || '') && stable(copy) === declared;
    }
    const summary = Object.freeze({
        path: record?.path, sha256: record?.sha256, protocol: record?.protocol,
        stage: record?.stage, failureKind: record?.failureKind, completed: record?.completed,
        passed: record?.passed, paperId: record?.paperId, failureSha256: record?.failureSha256,
        selfHashOk, headerOk
    });
    if (failureSummaryByFileSha.size >= MAX_FAILURE_SUMMARY_CACHE) {
        failureSummaryByFileSha.delete(failureSummaryByFileSha.keys().next().value);
    }
    failureSummaryByFileSha.set(file.sha256, summary);
    return summary;
}
function readJson(filename, limit) {
    const result = regular(filename, limit); return { ...result, value: JSON.parse(result.bytes.toString('utf8')) };
}
function selfHash(value, key, rawBytes = null) {
    const body = { ...value }; const declared = body[key]; delete body[key];
    let matches = SHA.test(declared || '') && stable(body) === declared;
    if (!matches && rawBytes) {
        try {
            matches = pythonStableHashFromRaw(rawBytes, [key]) === declared;
        } catch {
            matches = false;
        }
    }
    need(matches, key + ' 不合法');
    return declared;
}
function writeImmutable(filename, bytes) {
    // Only the fixed publication derivative directory is passed by the caller.
    let cursor = path.parse(filename).root;
    for (const piece of path.dirname(filename).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, piece);
        if (!fs.existsSync(cursor)) fs.mkdirSync(cursor, { mode: 0o700 });
        const info = fs.lstatSync(cursor); need(info.isDirectory() && !info.isSymbolicLink(), '派生目录不安全');
    }
    if (fs.existsSync(filename)) { need(regular(filename).bytes.equals(bytes), '不可覆盖既有派生字节'); return; }
    const fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function findBaseGeneration(directory, semanticSha256, fileSha256) {
    need(SHA.test(semanticSha256 || '') && SHA.test(fileSha256 || ''), '原生成缺少语义与物理双SHA');
    const names = ['generation.json', `generation.superseded-${fileSha256.slice(0, 12)}.json`];
    const matches = [];
    for (const name of names) {
        const filename = path.join(directory, name); if (!fs.existsSync(filename)) continue;
        const loaded = readJson(filename); selfHash(loaded.value, 'generationSha256');
        if (loaded.sha256 === fileSha256 && loaded.value.generationSha256 === semanticSha256) matches.push({ ...loaded, filename });
    }
    need(matches.length === 1, '必须唯一找到原规范或不可变superseded生成记录');
    return matches[0];
}
function findStageBySha(stagingRoot, wanted, operationIndex, { executionId, paperId, pageProof } = {}) {
    need(SHA.test(wanted || '') && UUID.test(executionId || '') && typeof paperId === 'string'
        && pageProof?.manifestSha256 === wanted, '本篇暂存manifest与完整原页面证明不一致');
    const key = stable({ stagingRoot, executionId, paperId, pageProof });
    if (operationIndex.has(key)) {
        const saved = operationIndex.get(key), fresh = readJson(saved.filename);
        need(fresh.sha256 === saved.sha256, '本篇暂存manifest实物改变');
        selfHash(fresh.value, 'manifestSha256'); return { ...fresh, filename: saved.filename };
    }
    // The canonical read-only loader searches only this execution's fixed
    // registry/implementation levels, and verifies page, assignment and assets.
    // It never recursively treats unrelated asset paths as stage directories.
    const loaded = require('./conference-postprocess').loadPreservedStage({
        stagingRoot, executionId, paperId, pageProof, repair: false });
    const filename = path.join(loaded.directory, 'manifest.json'), record = readJson(filename);
    need(record.sha256 === loaded.manifestFileSha256 && record.value.manifestSha256 === wanted,
        '本篇暂存manifest物理或语义SHA不一致');
    selfHash(record.value, 'manifestSha256');
    const found = { ...record, filename }; operationIndex.set(key, found); return found;
}

function imagePath(value, conferenceId) {
    need(new RegExp('^' + conferenceId + '/[a-f0-9]{12}/figure-[1-9][0-9]*\\.png$').test(value || ''), '图片路径不合法');
    return value;
}
function actualState(runtimeRoot, processId, conferenceId) {
    const directory = path.join(runtimeRoot, 'conference-processes', processId);
    const state = readJson(path.join(directory, 'state.json')), completion = readJson(path.join(directory, 'completion-receipt.json'));
    need(state.value.processId === processId && state.value.status === 'complete'
        && state.value.authority.conferenceId === conferenceId, '实际process尚未完成');
    selfHash(completion.value, 'receiptSha256');
    need(completion.value.processId === processId && completion.value.authority.conferenceId === conferenceId
        && state.value.completionReceiptSha256 === completion.value.receiptSha256, '当前完成凭证不闭合');
    const items = Object.entries(state.value.items || {}).sort(([a], [b]) => a.localeCompare(b));
    need(items.length && items.every(([, item]) => item.status === 'complete'), '有未完成成员');
    const expected = items.map(([paperId, item]) => ({ paperId, analysisRunId: item.analysisRunId,
        sourceProof: item.sourceProof, analysisProof: item.analysisProof, pageProof: item.pageProof }));
    need(equal([...completion.value.items].sort((a, b) => a.paperId.localeCompare(b.paperId)), expected), '当前完整成员与完成凭证不一致');
    return { state, completion, items };
}

// An archived publication view is replayed under its actual saved completion,
// never under today's analysis records. The child still validates its live state.
function viewOwnerCompletion(runtimeRoot, generation, completionCache = null) {
    const { processId, conferenceId, completionReceiptSha256 } = generation;
    const directory = path.join(runtimeRoot, 'conference-processes', processId);
    const candidates = fs.readdirSync(directory).filter(name => /^completion-receipt(?:-[a-f0-9]{16}(?:-\d+)?)?\.json$/.test(name)).sort();
    if (completionCache) {
        const cachedDir = completionCache.get(directory);
        if (cachedDir && equal(cachedDir.candidates, candidates)) {
            const entry = cachedDir.byReceiptSha.get(completionReceiptSha256);
            if (entry) {
                let allUnchanged = true;
                for (const filename of entry.filenames) {
                    if (regular(filename).sha256 !== entry.fileSha256) { allUnchanged = false; break; }
                }
                if (allUnchanged) return entry.owner;
            }
            completionCache.delete(directory);
        }
        const byReceiptSha = new Map();
        for (const name of candidates) {
            const filename = path.join(directory, name);
            const record = readJson(filename);
            need(name === 'completion-receipt.json'
                || name.startsWith('completion-receipt-' + stable(record.value).slice(0, 16)),
                '归档完成凭证文件名与原内容不闭合');
            const rsha = record.value.receiptSha256;
            const list = byReceiptSha.get(rsha) || [];
            list.push({ ...record, filename });
            byReceiptSha.set(rsha, list);
        }
        const indexed = new Map();
        for (const [rsha, receipts] of byReceiptSha.entries()) {
            if (receipts.length > 0 && receipts.every(record => record.sha256 === receipts[0].sha256)) {
                const completion = receipts[0], value = completion.value;
                try {
                    selfHash(value, 'receiptSha256');
                    if (codec.hasValidHeader(value, 'conference-process-completion-receipt')
                        && value.processId === processId && value.authority?.conferenceId === conferenceId
                        && Array.isArray(value.items) && value.items.length > 0) {
                        const items = value.items.map(item => [item.paperId, { ...item, status: 'complete' }])
                            .sort(([a], [b]) => a.localeCompare(b));
                        if (new Set(items.map(([id]) => id)).size === items.length) {
                            indexed.set(rsha, {
                                filenames: receipts.map(r => r.filename),
                                fileSha256: completion.sha256,
                                owner: { state: { value: { items: Object.fromEntries(items) } }, completion, items }
                            });
                        }
                    }
                } catch (_) { /* invalid receipts fail when specifically requested below */ }
            }
        }
        completionCache.set(directory, { candidates, byReceiptSha: indexed });
        const hit = indexed.get(completionReceiptSha256);
        if (hit) return hit.owner;
    }
    const receipts = candidates.map(name => {
        const filename = path.join(directory, name);
        const record = readJson(filename);
        need(name === 'completion-receipt.json'
            || name.startsWith('completion-receipt-' + stable(record.value).slice(0, 16)),
            '归档完成凭证文件名与原内容不闭合');
        return { ...record, filename };
    }).filter(record => record.value.receiptSha256 === completionReceiptSha256);
    need(receipts.length > 0 && receipts.every(record => record.sha256 === receipts[0].sha256), '原出版视图缺少一致的完成凭证');
    const completion = receipts[0], value = completion.value;
    selfHash(value, 'receiptSha256');
    need(codec.hasValidHeader(value, 'conference-process-completion-receipt')
        && value.processId === processId && value.authority?.conferenceId === conferenceId
        && Array.isArray(value.items) && value.items.length > 0, '原出版视图完成凭证身份不闭合');
    const items = value.items.map(item => [item.paperId, { ...item, status: 'complete' }])
        .sort(([a], [b]) => a.localeCompare(b));
    need(new Set(items.map(([id]) => id)).size === items.length, '旧完成凭证成员重复');
    return { state: { value: { items: Object.fromEntries(items) } }, completion, items };
}

function assertCompletionOwnerUnchanged(runtimeRoot, processId, conferenceId, current, historicalOwner, completionCache = null) {
    if (historicalOwner) {
        need(viewOwnerCompletion(runtimeRoot, historicalOwner.value, completionCache).completion.sha256 === current.completion.sha256,
            '原完整出版状态在累计重放期间改变');
        return;
    }
    const after = actualState(runtimeRoot, processId, conferenceId);
    need(after.state.sha256 === current.state.sha256 && after.completion.sha256 === current.completion.sha256,
        '当前完整state在操作中改变');
}

function verifiedReviewBatch(runtimeRoot, generation, protocol, batchSha256, { requireImageContentFailure = true } = {}) {
    const pages = new Map(generation.files.filter(row => ['paper', 'aggregate'].includes(row.kind))
        .map(row => [row.path, row]));
    need(SHA.test(batchSha256 || ''), '累计出版视图须显式绑定已结算完整的真实父审查 SHA');
    const filename = path.join(runtimeRoot, 'conference-publications', 'page-review-batch-failures', batchSha256 + '.json');
    const record = readJson(filename), batch = record.value;
    need(codec.hasValidHeader(batch, 'conference-page-content-review-batch-failure')
        && batchSha256 === selfHash(batch, 'batchSha256', record.bytes) && batch.protocol === protocol && batch.status === 'blocked'
        && Array.isArray(batch.pages) && batch.pages.length === pages.size
        && new Set(batch.pages.map(row => row.path)).size === pages.size
        && batch.pages.every(row => pages.get(row.path)?.sourceSha256 === row.sha256
            && typeof row.passed === 'boolean' && (row.passed
                || (row.completed === true && row.protocol === protocol && SHA.test(row.failureSha256 || ''))))
        && (!requireImageContentFailure
            || batch.pages.some(row => row.stage === 'image' && row.failureKind === 'content' && row.passed === false)),
        '累计出版视图须绑定已结算完整的真实父审查');
    return { ...record, filename };
}
function cumulativeReviewBatch(runtimeRoot, generation, protocol, batchSha256, { requireImageContentFailure = true } = {}) {
    return verifiedReviewBatch(runtimeRoot, generation, protocol, batchSha256, { requireImageContentFailure });
}

function validateFailure(runtimeRoot, member) {
    need(SHA.test(member.reviewFailureSha256 || ''), '缺少真实审查失败SHA');
    const result = readJson(path.join(runtimeRoot, 'conference-publications', 'page-review-failures', member.reviewFailureSha256 + '.json'));
    const failure = result.value; selfHash(failure, 'failureSha256', result.bytes);
    need(failure.failureSha256 === member.reviewFailureSha256 && codec.hasValidHeader(failure, 'conference-page-content-review-failure')
        && failure.passed === false && failure.completed === true && failure.failureKind === 'content'
        && failure.stage === 'image' && failure.path === member.pagePath && failure.sha256 === member.pageSha256
        && failure.paperId === member.paperId, '不是原确切页面的完整真实图片拒稿');
    return result;
}
function retainNonblockingObservation(issue, context) {
    need(issue && typeof issue === 'object' && typeof issue.severity === 'string'
        && ['warning', 'info'].includes(issue.severity.toLowerCase()), '非阻断观察只能用于原明确warning/info');
    return { ...context, issueSha256: stable(issue), originalIssue: structuredClone(issue), doesNotGrantReviewPass: true };
}
function validatePublicationViewRoute(route, runtimeRoot) {
    need(route && PUBLICATION_VIEW_ROUTES.includes(route.kind), '不是固定出版来源展示路由');
    const fields = route.kind === 'crop' ? ['evidencePath', 'evidenceSha256', 'figureOrdinals', 'issueIndex', 'kind']
        : ['figureOrdinals', 'issueIndex', 'kind'];
    need(equal(Object.keys(route).sort(), fields) && Number.isInteger(route.issueIndex) && route.issueIndex >= 0
        && Array.isArray(route.figureOrdinals) && route.figureOrdinals.length >= 1
        && route.figureOrdinals.every(value => Number.isInteger(value) && value >= 1)
        && new Set(route.figureOrdinals).size === route.figureOrdinals.length,
        '出版来源展示路由必须明确唯一原图序号且不得携带自由矩形或profile');
    if (route.kind !== 'crop') return null;
    const resolvedEvidence = relocatePathWithinRoot(route.evidencePath, runtimeRoot) || path.resolve(route.evidencePath);
    need(SHA.test(route.evidenceSha256 || '') && regular(resolvedEvidence).sha256 === route.evidenceSha256,
        'crop来源分类实证SHA不闭合');
    return { filename: resolvedEvidence, sha256: route.evidenceSha256 };
}
function verifyGeometryProofResult(returned, pixels, source, figure, figureNumber, attestedSourceRef, completePage, geometryImplSha256) {
    const proof = returned.proof;
    const proofCanonical = Buffer.from(returned.proofCanonicalBytesBase64, 'base64');
    const proofBody = { ...proof }; delete proofBody.proofSha256;
    need(SHA.test(proof.proofSha256 || '') && hash(proofCanonical) === proof.proofSha256
        && equal(JSON.parse(proofCanonical.toString('utf8')), proofBody), 'Python原生规范proof字节不闭合');
    need(proof.contract === 'conference-publication-pdf-figure-crop-v1' && proof.purpose === 'publication-display-only'
        && proof.readerInputPixelsChanged === false && proof.originalPdfSha256 === source.pdfSha256
        && proof.figureNumber === figureNumber && proof.originalReaderCaptionSha256 === hash(figure.caption)
        && proof.assetSha256 === hash(pixels) && proof.assetBytes === pixels.length && pixels.length <= 8 * 1024 * 1024
        && proof.renderer.implementationSha256 === geometryImplSha256,
        '几何程序返回身份或像素不闭合');
    if (completePage) need(proof.geometry.fullPage === true && proof.geometry.pageContentModified === false,
        '明确原页路线须返回未经裁切的原页');
    if (proof.geometry.limitedSourcePageOnly === true) {
        need(attestedSourceRef?.eligible === true && equal(proof.geometry.sourceRefAttestation, attestedSourceRef)
            && proof.geometry.page === attestedSourceRef.page && proof.geometry.fullPage === true
            && proof.geometry.completeCaptionVerified === false && proof.geometry.completeTargetCaption === null
            && ['unavailable', 'partial'].includes(proof.geometry.captionExtractionStatus), '有限原页显示缺少真实原图页范围或冒称完整图注');
    }
    return { pixels, proof, figureNumber };
}
function runGeometry(source, paper, figure, attestedSourceRef, completePage = false) {
    const number = /^Figure\s+([1-9][0-9]*)\s*[:.]?$/i.exec(figure.label || '');
    need(number, '原作者Figure编号不明确');
    const input = { pdfBase64: source.pdf.toString('base64'), pdfSha256: source.pdfSha256,
        figureNumber: Number(number[1]), fullCaption: figure.caption, title: paper.title, authors: paper.authors };
    if (attestedSourceRef?.eligible === true) input.attestedSourceRef = attestedSourceRef;
    const os = require('node:os'), child = require('node:child_process');
    const program = completePage ? ORIGINAL_PAGE_PROGRAM : 'conference_publication_figure_crop.py';
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'conference-publication-crop-')); let fd;
    try {
        fs.chmodSync(temporary, 0o700); const filename = path.join(temporary, 'input.json');
        fs.writeFileSync(filename, JSON.stringify(input), { mode: 0o600, flag: 'wx' });
        fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const raw = child.execFileSync('bash', [path.join(root, 'scripts/python-runtime.sh'),
            path.join(root, 'scripts', program), '3'], {
            cwd: root, timeout: 60000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe', fd] });
        const returned = JSON.parse(raw.toString('utf8'));
        if (returned.eligible === false && returned.reasonCode === 'unsupported_complete_figure_geometry') {
            throw Object.assign(new Error(returned.reason), { code: 'CROP_UNSUPPORTED_GEOMETRY', scope: 'paper' });
        }
        const pixels = Buffer.from(returned.generatedBytesBase64, 'base64');
        const geometryImplSha = hash(regular(path.join(root, 'scripts/conference_publication_figure_crop.py')).bytes);
        const verified = verifyGeometryProofResult(returned, pixels, source, figure, Number(number[1]), attestedSourceRef, completePage, geometryImplSha);
        source.assertUnchanged();
        return verified;
    } finally { if (fd !== undefined) fs.closeSync(fd); fs.rmSync(temporary, { recursive: true, force: true }); }
}
const defaultRunGeometry = runGeometry;
function runGeometryBatch(preparedTasks, geometryImplSha256) {
    const os = require('node:os'), child = require('node:child_process');
    const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'conference-publication-crop-batch-')); let fd;
    try {
        fs.chmodSync(temporary, 0o700);
        const writtenPdfs = new Map();
        const tasks = preparedTasks.map((entry, index) => {
            const pdfSha = entry.source.pdfSha256;
            let pdfFile = writtenPdfs.get(pdfSha);
            if (!pdfFile) {
                pdfFile = `pdf-${pdfSha}.pdf`;
                fs.writeFileSync(path.join(temporary, pdfFile), entry.source.pdf, { mode: 0o600, flag: 'wx' });
                writtenPdfs.set(pdfSha, pdfFile);
            }
            const task = {
                index,
                completePage: Boolean(entry.completePage),
                pdfFile,
                pdfSha256: pdfSha,
                figureNumber: entry.figureNumber,
                fullCaption: entry.figure.caption,
                title: entry.paper.title,
                authors: entry.paper.authors
            };
            if (entry.attested?.eligible === true) task.attestedSourceRef = entry.attested;
            return task;
        });
        const inputFilename = path.join(temporary, 'batch-input.json');
        const workerCap = Math.min(10, Math.max(1, os.cpus().length || 4));
        fs.writeFileSync(inputFilename, JSON.stringify({
            workDir: temporary,
            maxWorkers: Math.min(workerCap, Math.max(1, tasks.length)),
            tasks
        }), { mode: 0o600, flag: 'wx' });
        fd = fs.openSync(inputFilename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const raw = child.execFileSync('bash', [path.join(root, 'scripts/python-runtime.sh'),
            path.join(root, 'scripts', BATCH_CROP_PROGRAM), '3'], {
            cwd: root, timeout: 600000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe', fd] });
        const parsed = JSON.parse(raw.toString('utf8'));
        need(Array.isArray(parsed?.results) && parsed.results.length === preparedTasks.length, '批量几何程序返回集合不完整');
        return preparedTasks.map((entry, index) => {
            const returned = parsed.results[index];
            need(returned && returned.index === index, '批量几何程序返回顺序不一致');
            if (returned.eligible === false && returned.reasonCode === 'unsupported_complete_figure_geometry') {
                return { error: Object.assign(new Error(returned.reason), { code: 'CROP_UNSUPPORTED_GEOMETRY', scope: 'paper' }) };
            }
            need(returned.eligible === true && returned.pngFile === `out-${index}.png`, '批量几何程序返回资产路径非法');
            const pixels = regular(path.join(temporary, returned.pngFile), 8 * 1024 * 1024).bytes;
            const derived = verifyGeometryProofResult(returned, pixels, entry.source, entry.figure,
                entry.figureNumber, entry.attested, entry.completePage, geometryImplSha256);
            return { derived };
        });
    } finally { if (fd !== undefined) fs.closeSync(fd); fs.rmSync(temporary, { recursive: true, force: true }); }
}

function freezeData(value) {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) freezeData(child);
        Object.freeze(value);
    }
    return value;
}

function maintenancePublicationHistory(input, handle) {
    // The real issuer resolves canonical generation/review/baseline/parents and
    // current adopted descendant CAS before minting this private WeakMap token.
    // There is no CLI flag or JSON alternative for this read-only old evidence.
    const scope = require('./conference-reader-review-maintenance').readMaintenancePublicationHistory(handle);
    need(scope && scope.purpose === 'reader-maintenance-historical-publication-evidence'
        && scope.processId === input.processId && scope.conferenceId === input.conferenceId
        && scope.analysisRoot === path.join(input.runtimeRoot, 'conference-analysis-executions')
        && scope.processDirectory === path.join(input.runtimeRoot, 'conference-processes', input.processId)
        && typeof scope.assertUnchanged === 'function', '缺少真实维护历史出版来源能力');
    scope.assertUnchanged();
    const view = scope.generation?.figurePublicationView;
    need(view && view.processId === input.processId && view.conferenceId === input.conferenceId
        && (matchesRelocatedRepoPath(view.manifestPath, input.manifestPath)
            || matchesRelocatedRepoPath(input.manifestPath, view.manifestPath))
        && view.baseGenerationSha256 === input.expectedGenerationSha256
        && equal(view.nodeDerivation, input.expectedDerivation), '历史出版证据不属于实际维护原生成');
    need(scope.baselineState?.processId === input.processId && scope.baselineState.status === 'complete'
        && scope.baselineState.authority?.conferenceId === input.conferenceId
        && SHA.test(scope.baselineStateFileSha256 || '')
        && Object.values(scope.baselineState.items || {}).length > 0
        && Object.values(scope.baselineState.items).every(item => item.status === 'complete'), '历史能力缺少原实际完整基线');
    // This is explicitly the immutable historical baseline, not a fabricated
    // complete view of the current running process. Current state is separately
    // pinned by the issuer; source/Reader/stage below use this original owner.
    return { scope, state: { value: scope.baselineState, sha256: scope.baselineStateFileSha256 },
        items: Object.entries(scope.baselineState.items).sort(([a], [b]) => a.localeCompare(b)) };
}

const SOURCE_REVALIDATION = codec.contract('conference-publication-current-source-revalidation');
const LEGACY_SOURCE_COMMIT = 'd1a9e292d5b91b83dfc3f3ac036027a9a82fa397';
const BEFORE_CUMULATIVE_VIEW_COMMIT = 'fba3c35eeb035f0631fc015daea84e17d1edb948';
const BEFORE_CUMULATIVE_VIEW_MODULE_SHA = 'aaf36de8aa7c0d0768549d5f6a84ba3ec9f6c943ae4b9574746d3dea96a3e239';
const BEFORE_COMPLETE_PAGE_COMMIT = 'b63fbb8704f7ba576684b63f03c44f99372d975f';
const BEFORE_COMPLETE_PAGE_MODULE_SHA = '0746f60299402faf38202ae22cd39e2ee5a2a0ce0e8a035b3e7a71bf15f02c58';
const BEFORE_REPLAY_PERF_COMMIT = '0c5bbc3973f7805503ef6ab936b6683b79cc97e8';
const BEFORE_REPLAY_PERF_MODULE_SHA = 'f2725f65dfa551408941161b7bc3e5209c3ecfbd9e34768355bd35f234a314f8';
const BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA = '9536fdaef5c23fceec732cef8800453406de7ccf12c166208852b2c203f80ca5';
const BEFORE_PHASE_C_COMMIT = '90d3ec5ca7d5900d237b5e89f06b0effb61c3d61';
const BEFORE_PHASE_C_MODULE_SHA = 'c4e39171ff0e7b63b032b865b3ee949301a069e1f548c9e014fae2b1e12a3557';
const BEFORE_PHASE_C_CANONICAL_PDF_REPLAY_SHA = '7ba0a77998d2e35a975672bb4fe48cfd6388260e4edd864b522cbf0249608be1';
const BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA = 'b70035c8121571c03696de066e2dc268dfa64749ec62e132e1de99622340836c';
const BEFORE_RETROACTIVE_UNIVERSE_FIX_COMMIT = 'be263ebbfc0d2c1027609df80c6252612f2da32c';
const BEFORE_RETROACTIVE_UNIVERSE_FIX_MODULE_SHA = 'fe690611c5a2f97c24b0e4b46fa9762fdf3028d9f4771c64dfed36e7edad4eb5';
const BEFORE_RETROACTIVE_UNIVERSE_FIX_CANONICAL_PDF_REPLAY_SHA = '7ba0a77998d2e35a975672bb4fe48cfd6388260e4edd864b522cbf0249608be1';
const BEFORE_RETROACTIVE_UNIVERSE_FIX_RETAINED_SOURCE_REPLAY_SHA = '68795ee7577289631ecc4bf917663b1f6a8bfbea534be09479aef31e344819ec';
const BEFORE_REANALYSIS_RERENDER_COMMIT = 'aee5cf453f2c7d5cc4a4164d1be2a580862bdfc0';
const BEFORE_REANALYSIS_RERENDER_MODULE_SHA = '124a04e20f500295b57705a6dd7e75be077a32502925ccd9484d5abe7cddc263';
const BEFORE_REANALYSIS_RERENDER_CANONICAL_PDF_REPLAY_SHA = '6bca89cb62b367b05fe3c8691a554294762e2357cd1b87961b0acd020393c25f';
const BEFORE_REANALYSIS_RERENDER_RETAINED_SOURCE_REPLAY_SHA = '68795ee7577289631ecc4bf917663b1f6a8bfbea534be09479aef31e344819ec';
const BEFORE_FLOAT_SELF_HASH_COMMIT = 'b3f346f460827c03e40aad1bb4392ff7941a54ee';
const BEFORE_FLOAT_SELF_HASH_MODULE_SHA = 'bf1c08eec9d990929c7228fd91e17c496ed43600d13bca12c3134f22c0ada9b0';
const BEFORE_EMPTY_FAILURE_VIEW_COMMIT = '60517488f94f21e6303ef832ff5d59c1b8feb333';
const BEFORE_EMPTY_FAILURE_VIEW_MODULE_SHA = '403acce1bf79393d003d8f16bbef18e1d123d2c91962316f04d88e1e0a41e451';
const LEGACY_SOURCE_IMPLEMENTATION = Object.freeze({
    moduleSha256: '561b6f6539ca3c5e0b56098cfb90439e88c0174f176caf6888aa1250e4a88673',
    cliSha256: 'e4842546e5b4778e627f3e1aea0270e67548be36b00a7ac12c8e5ae2eb46c7f9',
    geometrySha256: '08d477bc45f8d5502a1dfa310acce1e3e46d76d856338217d805fe1b3c66297e',
    sharedPageGeometrySha256: '101417a041f5fa51859b5666076e83d506a2708b60cec6cb2fa273a1d458ee38',
    canonicalPdfReplaySha256: 'e2b0dca9d7b316620c4bf2b10cd7668b8fa6f46c9ed04baf16ca71605958c784',
    retainedSourceReplaySha256: '59d106dec623cc307db9dcfd17f9fd41f5401ab5378acba3e4c574a4b20a6280'
});
function verifyLegacySourceImplementation(original, implementationFiles) {
    need(equal(original.implementation, LEGACY_SOURCE_IMPLEMENTATION)
        && original.status === 'complete' && equal(original.blocked, []) && equal(original.unresolvedRoutes, []),
        '只有固定原六实现的完整历史派生可做当前来源重验');
    selfHash(original, 'derivationSha256');
    for (const [key, filename] of implementationFiles) {
        const relative = path.relative(root, filename).split(path.sep).join('/');
        need(relative.startsWith('scripts/') && !relative.includes('..'), '历史实现不属于固定源码');
        const bytes = require('node:child_process').execFileSync('git', ['show', `${LEGACY_SOURCE_COMMIT}:${relative}`],
            { cwd: root, maxBuffer: 2 * 1024 * 1024, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
        need(hash(bytes) === original.implementation[key], '原六实现真实Git blob与原声明不同');
    }
}

function verifyCompatGitBlob(commit, relativePath, expectedSha256, message) {
    const key = `${commit}:${relativePath}:${expectedSha256}`;
    if (verifiedCompatGitBlobs.has(key)) return;
    const bytes = require('node:child_process').execFileSync('git', ['show', `${commit}:${relativePath}`],
        { cwd: root, maxBuffer: 2 * 1024 * 1024, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
    need(hash(bytes) === expectedSha256, message);
    verifiedCompatGitBlobs.add(key);
}
function compatibleReplayImplementation(saved, live, cumulative) {
    const entries = new Map([
        [BEFORE_REANALYSIS_RERENDER_MODULE_SHA, {
            commit: BEFORE_REANALYSIS_RERENDER_COMMIT,
            canonicalPdfReplaySha256: BEFORE_REANALYSIS_RERENDER_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_REANALYSIS_RERENDER_RETAINED_SOURCE_REPLAY_SHA
        }],
        [BEFORE_RETROACTIVE_UNIVERSE_FIX_MODULE_SHA, {
            commit: BEFORE_RETROACTIVE_UNIVERSE_FIX_COMMIT,
            canonicalPdfReplaySha256: BEFORE_RETROACTIVE_UNIVERSE_FIX_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_RETROACTIVE_UNIVERSE_FIX_RETAINED_SOURCE_REPLAY_SHA
        }],
        [BEFORE_PHASE_C_MODULE_SHA, {
            commit: BEFORE_PHASE_C_COMMIT,
            canonicalPdfReplaySha256: BEFORE_PHASE_C_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
        }],
        [BEFORE_REPLAY_PERF_MODULE_SHA, {
            commit: BEFORE_REPLAY_PERF_COMMIT,
            canonicalPdfReplaySha256: BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
        }],
        [BEFORE_COMPLETE_PAGE_MODULE_SHA, {
            commit: BEFORE_COMPLETE_PAGE_COMMIT,
            canonicalPdfReplaySha256: BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
        }],
        [BEFORE_FLOAT_SELF_HASH_MODULE_SHA, {
            commit: BEFORE_FLOAT_SELF_HASH_COMMIT,
            canonicalPdfReplaySha256: BEFORE_REANALYSIS_RERENDER_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_REANALYSIS_RERENDER_RETAINED_SOURCE_REPLAY_SHA
        }],
        [BEFORE_EMPTY_FAILURE_VIEW_MODULE_SHA, {
            commit: BEFORE_EMPTY_FAILURE_VIEW_COMMIT,
            canonicalPdfReplaySha256: BEFORE_REANALYSIS_RERENDER_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_REANALYSIS_RERENDER_RETAINED_SOURCE_REPLAY_SHA
        }]
    ]);
    if (!cumulative) {
        entries.set(BEFORE_CUMULATIVE_VIEW_MODULE_SHA, {
            commit: BEFORE_CUMULATIVE_VIEW_COMMIT,
            canonicalPdfReplaySha256: BEFORE_REPLAY_PERF_CANONICAL_PDF_REPLAY_SHA,
            retainedSourceReplaySha256: BEFORE_PHASE_C_RETAINED_SOURCE_REPLAY_SHA
        });
    }
    const moduleSha256 = saved?.moduleSha256;
    const entry = entries.get(moduleSha256);
    if (!entry) return live;
    const canonicalPdfReplaySha256 = saved?.canonicalPdfReplaySha256;
    if (canonicalPdfReplaySha256 !== live.canonicalPdfReplaySha256
        && canonicalPdfReplaySha256 !== entry.canonicalPdfReplaySha256) return live;
    const retainedSourceReplaySha256 = saved?.retainedSourceReplaySha256;
    if (retainedSourceReplaySha256 !== live.retainedSourceReplaySha256
        && retainedSourceReplaySha256 !== entry.retainedSourceReplaySha256) return live;
    if (!equal(saved, { ...live, moduleSha256, canonicalPdfReplaySha256, retainedSourceReplaySha256 })) return live;
    verifyCompatGitBlob(entry.commit, 'scripts/lib/conference-publication-figure-crop.js',
        moduleSha256, '原图片派生实现的 Git 证据不闭合');
    if (canonicalPdfReplaySha256 !== live.canonicalPdfReplaySha256) {
        verifyCompatGitBlob(entry.commit, 'scripts/lib/conference-reader-publication-evidence.js',
            canonicalPdfReplaySha256, '原规范 PDF 来源回放实现的 Git 证据不闭合');
    }
    if (retainedSourceReplaySha256 !== live.retainedSourceReplaySha256) {
        verifyCompatGitBlob(entry.commit, 'scripts/lib/conference-retained-source-replay.js',
            retainedSourceReplaySha256, '原保留来源回放实现的 Git 证据不闭合');
    }
    return saved;
}

function reviewContainsImage(page, image) {
    const url = '/' + image.path;
    return [...page.toString('utf8').matchAll(/!\[[^\r\n]*?\]\((https:\/\/[^\s<>\)\]]+)\)/gu)]
        .filter(match => match[1].endsWith(url)).length === 1;
}

function inheritanceDecision(proof, figure, pdfSha256) {
    if (!figure) return 'retired';
    return figure.url === proof.figureUrl && figure.sourceDomSha256 === proof.sourceDomSha256
        && figure.assetSha256 === proof.originalReaderPixelSha256 && figure.assetBytes === proof.imageSize
        && figure.label === `Figure ${proof.geometryProof.figureNumber}`
        && hash(figure.caption) === proof.geometryProof.originalReaderCaptionSha256
        && pdfSha256 === proof.originalPdfSha256 ? 'retain' : 'needs-current-review';
}

function loadCachedAnalysis(adapter, analysisRoot, executionId, loadedCache, pins) {
    if (loadedCache) {
        const cached = loadedCache.get(executionId);
        if (cached) {
            try {
                if (regular(cached.intentFile).sha256 === cached.intentSha256
                    && regular(cached.runFile).sha256 === cached.runSha256
                    && regular(cached.sourceFile).sha256 === cached.sourceSha256
                    && regular(cached.analysisFile).sha256 === cached.analysisSha256) {
                    return cached.loaded;
                }
            } catch (_) { /* fall through to canonical load */ }
            loadedCache.delete(executionId);
        }
    }
    const loaded = adapter.loadConferenceAnalysis({ analysisRoot, executionId });
    if (loadedCache && typeof loaded?.directory === 'string') {
        const intentFile = path.join(loaded.directory, 'intent.json');
        const runFile = path.join(loaded.directory, 'run.json');
        const sourceFile = path.join(loaded.directory, 'source.json');
        const analysisFile = path.join(loaded.directory, 'analysis.json');
        if (fs.existsSync(intentFile) && fs.existsSync(runFile) && fs.existsSync(sourceFile) && fs.existsSync(analysisFile)) {
            const intentSha256 = regular(intentFile).sha256;
            const runSha256 = regular(runFile).sha256;
            const sourceSha256 = regular(sourceFile).sha256;
            const analysisSha256 = regular(analysisFile).sha256;
            if (runSha256 === loaded.runFileSha256 && sourceSha256 === loaded.sourceFileSha256
                && analysisSha256 === loaded.analysisFileSha256) {
                if (pins) {
                    pins.push(
                        { filename: intentFile, sha256: intentSha256 },
                        { filename: runFile, sha256: runSha256 },
                        { filename: sourceFile, sha256: sourceSha256 },
                        { filename: analysisFile, sha256: analysisSha256 }
                    );
                }
                loadedCache.set(executionId, { loaded, intentFile, runFile, sourceFile, analysisFile,
                    intentSha256, runSha256, sourceSha256, analysisSha256 });
            }
        }
    }
    return loaded;
}
function inheritPublicationViews(parent, current, runtimeRoot, publication, stageIndexes, pins, loadedCache = null) {
    const results = [], unsettled = [], retired = [];
    const staging = path.join(runtimeRoot, 'conference-page-staging');
    const adapter = require('./conference-analysis-adapter');
    const analysisRoot = path.join(runtimeRoot, 'conference-analysis-executions');
    const oldItems = parent.owner.state.value.items;
    for (const item of parent.outcome.derivations) {
        const before = oldItems[item.paperId], after = current.state.value.items[item.paperId];
        need(before && after, '累计视图纸面论文集合不一致');
        if (equal(before.analysisProof, after.analysisProof) && equal(before.pageProof, after.pageProof)) {
            results.push(item);
            continue;
        }
        const proofPath = relocatePathWithinRoot(item.proofPath, path.join(publication, 'figure-crop-derivations'));
        need(proofPath, '旧视图凭证不在规范派生目录');
        const proof = readJson(proofPath);
        need(selfHash(proof.value, 'proofSha256') === item.proofSha256
            && proof.value.paperId === item.paperId && proof.value.figureOrdinal === item.figureOrdinal,
            '旧视图凭证与已重放图像不一致');
        pins.push({ filename: proofPath, sha256: proof.sha256 });
        const loaded = loadCachedAnalysis(adapter, analysisRoot, after.analysisRunId, loadedCache, pins);
        need(loaded.run.status === 'complete' && loaded.analysis.status === 'complete'
            && loaded.run.paperId === item.paperId
            && loaded.analysisFileSha256 === after.analysisProof.analysisSha256
            && loaded.run.sourceSnapshotSha256 === after.analysisProof.sourceSnapshotSha256,
            '新上游已签 Reader 与当前完成证据不一致');
        const ranked = loaded.analysis.papers[0].apiReaderFigures.filter(figure => figure.ordinal === item.figureOrdinal);
        need(ranked.length <= 1, '新上游同时存在多个同图号资产');
        const stage = findStageBySha(staging, after.pageProof.manifestSha256, stageIndexes,
            { executionId: after.analysisRunId, paperId: item.paperId, pageProof: after.pageProof });
        pins.push({ filename: stage.filename, sha256: stage.sha256 });
        const action = inheritanceDecision(proof.value, ranked[0], after.sourceProof.pdfSha256);
        if (action === 'retired') {
            need(!stage.value.assets.some(asset => asset.path.endsWith('/figure-' + item.figureOrdinal + '.png')),
                '新 Reader 声称不再选择该图，但当前暂存仍显示同号资产');
            need(after.pageProof.contentSha256 !== before.pageProof.contentSha256, '原图移除必须形成新的正式页面字节');
            retired.push({ item, proof: proof.value, after });
            continue;
        }
        if (action === 'needs-current-review') {
            need(after.pageProof.contentSha256 !== before.pageProof.contentSha256,
                '旧图身份改变但原页面字节没有产生新的正常审查目标');
            unsettled.push({ item, proof: proof.value, after });
            continue;
        }
        const original = stage.value.assets.filter(asset => asset.path === 'static/images/conference/' + item.originalImagePath);
        if (original.length !== 1 || original[0].sha256 !== proof.value.originalReaderPixelSha256
            || original[0].size !== proof.value.imageSize) {
            need(after.pageProof.contentSha256 !== before.pageProof.contentSha256,
                '旧图的暂存定位改变但原页面字节没有产生新的正常审查目标');
            unsettled.push({ item, proof: proof.value, after });
            continue;
        }
        const filename = path.join(path.dirname(stage.filename), 'assets', original[0].path);
        const saved = regular(filename);
        need(saved.sha256 === original[0].sha256 && saved.bytes.length === original[0].size, '新上游签发图片字节漂移');
        pins.push({ filename, sha256: saved.sha256 });
        results.push(item);
    }
    return { results, unsettled, retired };
}

function verifyReviewReanalysisRoute({ route, failure, base, before, after, runtimeRoot, historical }) {
    const processId = base.value.processId;
    need(before && after && SHA.test(route.adoptionReceiptSha256 || '')
        && /^review-reanalysis-adoption-[a-f0-9-]{36}-[a-f0-9]{12}\.json$/.test(route.adoptionReceiptFile || ''),
        '上游重分析必须绑定正式采纳回执');
    if (!historical) {
        const pointer = after.reviewReanalysisAdoption;
        need(pointer?.receiptFile === route.adoptionReceiptFile && pointer.receiptSha256 === route.adoptionReceiptSha256,
            '当前流程未采纳该拒稿的上游重分析');
    }
    const filename = path.join(runtimeRoot, 'conference-processes', processId, route.adoptionReceiptFile);
    const receipt = readJson(filename), body = receipt.value;
    need(selfHash(body, 'receiptSha256') === route.adoptionReceiptSha256
        && body.contract === 'conference-review-reanalysis-adoption-v1'
        && body.processId === processId && body.conferenceId === base.value.conferenceId && body.paperId === failure.paperId
        && body.reviewFailureSha256 === failure.failureSha256
        && body.previousExecutionId === before.analysisRunId
        && body.previousAnalysisFileSha256 === before.analysisProof.analysisSha256
        && body.newExecutionId === after.analysisRunId
        && equal(body.proof?.analysisProof, after.analysisProof)
        && (equal(body.proof?.pageProof, after.pageProof)
            || (typeof body.proof?.pageProof?.pagePath === 'string'
                && body.proof.pageProof.pagePath.length > 0
                && body.proof.pageProof.pagePath === after.pageProof?.pagePath
                && SHA.test(body.proof?.pageProof?.contentSha256 || '')
                && SHA.test(after.pageProof?.contentSha256 || '')
                && SHA.test(after.pageProof?.manifestSha256 || '')))
        && after.pageProof.contentSha256 !== before.pageProof.contentSha256
        && before.sourceProof.pdfSha256 === after.sourceProof.pdfSha256
        && stable(body.previousItem) === body.previousItemSha256
        && equal(body.previousItem?.analysisProof, before.analysisProof)
        && equal(body.previousItem?.pageProof, before.pageProof), '上游重分析未绑定真实原拒稿及新的完成输出');
    const manifestPath = relocatePathWithinRoot(body.manifestFile, runtimeRoot);
    need(manifestPath, '上游重分析真实清单不在规范运行根');
    const manifest = readJson(manifestPath);
    const reanalysis = require('./conference-review-reanalysis');
    need(manifest.sha256 === body.manifestSha256 && manifest.value.contract === reanalysis.MANIFEST_CONTRACT
        && manifest.value.conferenceId === base.value.conferenceId && manifest.value.processId === processId
        && manifest.value.baseGenerationSha256 === base.value.generationSha256
        && manifest.value.members.filter(member => member.paperId === failure.paperId
            && member.reviewFailureSha256 === failure.failureSha256 && member.previousExecutionId === before.analysisRunId
            && member.previousAnalysisFileSha256 === before.analysisProof.analysisSha256).length === 1
        && reanalysis.reanalysisExecutionId(processId, failure.paperId, manifest.sha256) === after.analysisRunId,
        '上游重分析须由当前所选真失败、新执行及原清单导出');
    return [{ filename, sha256: receipt.sha256 }, { filename: manifestPath, sha256: manifest.sha256 }];
}
function projectHistoricalOutcome(current, original) {
    const old = new Map(original.derivations.map(item => [item.paperId + ':' + item.figureOrdinal, item]));
    need(old.size === original.derivations.length && current.derivations.length === old.size,
        '当前重验不能遗漏或重复原派生成员');
    const derivations = current.derivations.map(item => {
        const previous = old.get(item.paperId + ':' + item.figureOrdinal);
        need(previous, '当前重验出现未知派生成员');
        // These are the only changed fields: current proof locator/identity.
        // All pixels, URLs, source notes, target captions/pages and source owner
        // fields still participate in the complete outcome comparison below.
        need(displayModeFamily(item.reviewTarget.displayMode) === displayModeFamily(previous.reviewTarget.displayMode),
            '当前来源重验改变原展示模式');
        need(matchesRelocatedRepoPath(previous.derivedSourcePath, item.derivedSourcePath),
            '当前来源重验改变原派生像素路径');
        return { ...item, derivedSourcePath: previous.derivedSourcePath,
            reviewTarget: { ...item.reviewTarget, displayMode: previous.reviewTarget.displayMode },
            proofPath: previous.proofPath, proofSha256: previous.proofSha256 };
    });
    const {contract: currentContract, schemaFingerprint: currentFingerprint, derivationSha256, ...rest} = current;
    const body = { ...cropHeader(original), ...rest, implementation: original.implementation, derivations };
    const projected = { ...body, derivationSha256: stable(body) };
    need(equal(projected, original), '当前来源重验改变原像素、几何显示目标、URL或完整原派生集合');
    return projected;
}
function currentSourceReceipt({ original, current, issuanceStateFileSha256, baselineStateFileSha256,
    generationFileSha256, originalProofs, header = codec.recordHeader(SOURCE_REVALIDATION, SOURCE_REVALIDATION) }) {
    projectHistoricalOutcome(current, original);
    const body = { ...header, purpose: 'read-only-source-revalidation',
        publicationPassed: false, modelRequests: 0, originalOutcomeSha256: original.derivationSha256,
        originalOutcomeCanonicalBytesSha256: hash(jsonBytes(original)), legacyImplementationCommit: LEGACY_SOURCE_COMMIT,
        originalImplementation: original.implementation, currentImplementation: current.implementation,
        issuanceStateFileSha256, baselineStateFileSha256, generationFileSha256,
        manifestFileSha256: original.manifestFileSha256, originalProofs,
        currentOutcome: current };
    return { ...body, receiptSha256: stable(body) };
}
function validateNarrowTarget(selection, target) {
    // A narrow write is only a cache completion for one already-declared member
    // of the complete image-failure universe. It never authorizes a new member,
    // a new route, or a write outside the selected manifest.
    const member = (selection.members || []).find(row => row.paperId === target.paperId
        && row.figureOrdinal === target.figureOrdinal);
    need(member, '窄目标不是清单成员');
    const covered = (selection.imageFailureUniverse || []).some(entry => (entry.routes || []).some(route =>
        PUBLICATION_VIEW_ROUTES.includes(route.kind)
        && Array.isArray(route.figureOrdinals) && route.figureOrdinals.includes(target.figureOrdinal)));
    need(covered, '窄目标不在完整图片拒稿 universe 的真实 crop 路由中');
    return { member, paperId: target.paperId, figureOrdinal: target.figureOrdinal };
}
function replayMissingCacheWriteAllowed({ replay, history, baseView, repair, exists,
    proofShaMatches = true, pixelShaMatches = true }) {
    // Only a real replay with an original view (base or maintenance history) may
    // complete a missing cache file. Existing files are never touched, derive
    // and current-header writes are outside this path, and a SHA that does not
    // match the replay's own computed path is rejected.
    return replay === true && repair === true && exists === false
        && proofShaMatches === true && pixelShaMatches === true
        && (Boolean(history) || baseView === true);
}
function verifyRetroactiveRootFailureExtras({
    extraFailures,
    failureDirectory,
    selection,
    expectedDerivation,
    historicalOwner,
    history,
    descendantBatches,
    runtimeRoot
}) {
    if (!Array.isArray(extraFailures) || extraFailures.length === 0) return null;
    if (!expectedDerivation || typeof expectedDerivation !== 'object') return null;
    try { selfHash(expectedDerivation, 'derivationSha256'); } catch (_) { return null; }
    const ownerGeneration = historicalOwner?.value || history?.scope?.generation || null;
    if (!ownerGeneration || !Array.isArray(ownerGeneration.files)) return null;
    const ownerPagesByPath = new Map(ownerGeneration.files
        .filter(row => row && row.kind === 'paper')
        .map(row => [row.path, row]));
    const touchedPaperIds = new Set([
        ...(Array.isArray(selection.members) ? selection.members.map(member => member?.paperId) : []),
        ...(Array.isArray(expectedDerivation.derivations) ? expectedDerivation.derivations.map(item => item?.paperId) : [])
    ].filter(Boolean));
    const witnessPins = [];
    const witnesses = [...(descendantBatches || [])];
    if (!historicalOwner && history?.scope?.reviewBatchSha256 && SHA.test(history.scope.reviewBatchSha256)) {
        try {
            const batchRecord = verifiedReviewBatch(
                runtimeRoot,
                ownerGeneration,
                selection.reviewProtocolSha256,
                history.scope.reviewBatchSha256,
                { requireImageContentFailure: false }
            );
            witnessPins.push({ filename: batchRecord.filename, sha256: batchRecord.sha256 });
            witnesses.push({
                batch: batchRecord.value,
                protocol: selection.reviewProtocolSha256,
                declaredUniverse: new Set(Array.isArray(history.scope.declaredFailureShas)
                    ? history.scope.declaredFailureShas.filter(sha => SHA.test(sha || ''))
                    : [])
            });
        } catch (_) {
            // Invalid or mismatched-protocol maintenance review batch cannot witness retroactive extras.
        }
    }
    if (!witnesses.length) return null;
    for (const extraSha of extraFailures) {
        const extraFile = path.join(failureDirectory, extraSha + '.json');
        const extraRaw = regular(extraFile);
        const extra = readFailureSummary(failureDirectory, extraSha + '.json');
        if (!extra || !extra.selfHashOk || !extra.headerOk || extra.passed !== false
            || extra.stage !== 'image' || extra.failureKind !== 'content'
            || extra.completed !== true || extra.protocol !== selection.reviewProtocolSha256
            || extra.failureSha256 !== extraSha) {
            return null;
        }
        // Invariant 1: Root view must not have modified this paper's page;
        // the sealed generation owning this root view must still carry the exact same page bytes.
        if (touchedPaperIds.has(extra.paperId)) return null;
        const ownerPage = ownerPagesByPath.get(extra.path);
        if (!ownerPage || ownerPage.paperId !== extra.paperId || ownerPage.sourceSha256 !== extra.sha256) {
            return null;
        }
        // Invariant 2: A cryptographically verified post-root review batch under the same protocol must either:
        //   (W1) witness this unchanged (path, sha256) as passed or transient (proving extraSha did not exist
        //        yet when that post-root generation was reviewed under the same protocol), or
        //   (W2) record extraSha on this unchanged (path, sha256) AND explicitly cover extraSha in its
        //        declared universe / maintenance failure set.
        const witnessed = witnesses.some(desc => {
            if (!desc || desc.protocol !== selection.reviewProtocolSha256 || !Array.isArray(desc.batch?.pages)) {
                return false;
            }
            const row = desc.batch.pages.find(page => page.path === extra.path && page.sha256 === extra.sha256);
            if (!row) return false;
            const nonContentOutcome = row.passed === true
                || (row.passed === false && row.completed === true
                    && row.protocol === selection.reviewProtocolSha256 && row.failureKind === 'transient');
            const explicitlyCovered = row.passed === false && row.stage === 'image'
                && row.failureKind === 'content' && row.completed === true
                && row.protocol === selection.reviewProtocolSha256 && row.failureSha256 === extraSha
                && desc.declaredUniverse instanceof Set && desc.declaredUniverse.has(extraSha);
            return nonContentOutcome || explicitlyCovered;
        });
        if (!witnessed) return null;
        witnessPins.push({ filename: extraFile, sha256: extraRaw.sha256 });
    }
    return witnessPins;
}
function operation(input, replay = false, maintenanceHandle = undefined, registerSourceRevalidation = false, historicalOwner = null, sharedContext = null) {
    const isNested = sharedContext !== null;
    const ctx = sharedContext || {
        sourceCache: new Map(),
        sourceHandles: new Map(),
        stageIndexes: new Map(),
        completionCache: new Map(),
        loadedCache: new Map(),
        failureChecks: [],
        ownerChecks: [],
        allPins: [],
        deferredCropTasks: [],
        deferredLayers: [],
        descendantBatches: []
    };
    input = structuredClone(input); // Cache closures never depend on caller mutations.
    const hasNarrowTarget = input && (input.targetPaperId !== undefined || input.targetFigureOrdinal !== undefined);
    if (hasNarrowTarget) {
        need(!replay && typeof input.targetPaperId === 'string'
            && Number.isInteger(input.targetFigureOrdinal) && input.targetFigureOrdinal > 0,
            '窄目标只允许写模式且必须同时给出 paperId/ordinal');
    }
    const expectedInput = ['runtimeRoot', 'conferenceId', 'processId', 'manifestPath', 'expectedGenerationSha256',
        ...(replay ? ['expectedDerivation'] : []), ...(hasNarrowTarget ? ['targetPaperId', 'targetFigureOrdinal'] : [])];
    need(input && equal(Object.keys(input).sort(), expectedInput.sort()), '入口含未知字段或缺少固定字段');
    const { runtimeRoot, conferenceId, processId, manifestPath, expectedGenerationSha256 } = input;
    need(runtimeRoot === path.join(root, 'data/runtime') && /^[a-z0-9][a-z0-9-]{0,80}$/.test(conferenceId || '')
        && UUID.test(processId || ''), '运行根或会议/流程身份不合法');
    const publication = path.join(runtimeRoot, 'conference-publications', conferenceId, processId);
    const resolvedManifestPath = relocatePathWithinRoot(manifestPath, runtimeRoot) || path.resolve(manifestPath);
    const manifest = readJson(resolvedManifestPath, 8 * 1024 * 1024), selection = manifest.value;
    need(codec.hasValidHeader(selection, MANIFEST), '出版派生清单格式不合法');
    const selectionHeader = codec.recordHeader(selection.contract, MANIFEST, selection.schemaFingerprint);
    need(equal(Object.keys(selection).sort(), [...Object.keys(selectionHeader), 'conferenceId', 'processId',
        'baseGenerationSha256', 'baseGenerationFileSha256', 'reviewProtocolSha256', 'imageFailureUniverse', 'members',
        ...(Object.hasOwn(selection, 'reviewBatchSha256') ? ['reviewBatchSha256'] : [])].sort()),
        'manifest含未知字段或自由几何参数');
    need(selection.conferenceId === conferenceId
        && selection.processId === processId && selection.baseGenerationSha256 === expectedGenerationSha256
        && Array.isArray(selection.members) && selection.members.length >= 0 && selection.members.length <= 10000,
        '出版派生完整清单不合法');
    const allowedMemberFields = ['paperId', 'figureOrdinal', 'imagePath', 'imageSha256', 'imageSize', 'pagePath',
        'pageSha256', 'analysisSha256', 'sourceSnapshotSha256', 'reviewFailureSha256', 'figureUrl',
        'sourceDomSha256', 'readerArticleSha256', 'readerPlanSha256'];
    const narrowTarget = hasNarrowTarget
        ? validateNarrowTarget(selection, { paperId: input.targetPaperId, figureOrdinal: input.targetFigureOrdinal })
        : null;
    const base = findBaseGeneration(publication, selection.baseGenerationSha256, selection.baseGenerationFileSha256);
    const generationSelector = Object.hasOwn(base.value, 'schemaFingerprint') ? 'contract' : 'version';
    need(codec.hasValidHeader(base.value, 'conference-blog-generation', generationSelector)
        && codec.format(base.value[generationSelector], 'conference-blog-generation', base.value.schemaFingerprint) === 'external-images'
        && base.value.conferenceId === conferenceId && base.value.processId === processId, '旧生成不属于本会议流程');
    need(maintenanceHandle === undefined || replay === true, '历史来源能力只能只读重放');
    const history = maintenanceHandle === undefined ? null : maintenancePublicationHistory(input, maintenanceHandle);
    const repairMissingHistoricalProof = replay && Boolean(history)
        && typeof process !== 'undefined' && process.env?.ECCV_REPAIR_MISSING_HISTORICAL_PROOF === '1';
    const repairMissingBaseViewCache = replay && !history && Boolean(input.expectedDerivation)
        && typeof process !== 'undefined' && process.env?.ECCV_REPAIR_MISSING_BASE_VIEW_CACHE === '1';
    need(historicalOwner === null || (replay && !history), '只有累计祖先的真实凭证可以替代当前状态用于只读回放');
    const current = history || (historicalOwner ? viewOwnerCompletion(runtimeRoot, historicalOwner.value, ctx.completionCache)
        : actualState(runtimeRoot, processId, conferenceId));
    need(SHA.test(selection.reviewProtocolSha256 || ''), '缺少原完整审查协议');
    const previousView = base.value.figurePublicationView;
    let parent = null, parentBatch = null;
    if (previousView) {
        if (!historicalOwner && !history) require('./conference-process').assertState(current.state.value);
        need(codec.hasValidHeader(previousView, 'conference-publication-figure-view')
            && previousView.conferenceId === conferenceId && previousView.processId === processId
            && Array.isArray(previousView.rawFiles) && Array.isArray(previousView.rawImageFiles),
        '累计出版视图缺少真实原生 raw 或固定范围');
        selfHash(previousView, 'viewSha256');
        parentBatch = cumulativeReviewBatch(runtimeRoot, base.value, selection.reviewProtocolSha256, selection.reviewBatchSha256,
            { requireImageContentFailure: !(Array.isArray(selection.imageFailureUniverse) && selection.imageFailureUniverse.length === 0) });
        const owner = viewOwnerCompletion(runtimeRoot, base.value, ctx.completionCache);
        const descendantEntry = {
            batch: parentBatch.value,
            protocol: selection.reviewProtocolSha256,
            baseGenerationSha256: selection.baseGenerationSha256,
            declaredUniverse: new Set(Array.isArray(selection.imageFailureUniverse)
                ? selection.imageFailureUniverse.map(record => record?.failureSha256).filter(sha => SHA.test(sha || ''))
                : [])
        };
        ctx.descendantBatches.push(descendantEntry);
        let replayed;
        try {
            replayed = operation({ runtimeRoot, conferenceId, processId,
                manifestPath: previousView.manifestPath, expectedGenerationSha256: previousView.baseGenerationSha256,
                expectedDerivation: previousView.nodeDerivation }, true, undefined, false, base, ctx);
        } finally {
            ctx.descendantBatches.pop();
        }
        parent = { owner, ...replayed };
    } else need(!Object.hasOwn(selection, 'reviewBatchSha256'), '批次 SHA 仅用于累计父视图');
    const basePageRecords = new Map(base.value.files.filter(record => record.kind === 'paper')
        .map(record => [record.path, record]));
    const failureDirectory = path.join(runtimeRoot, 'conference-publications', 'page-review-failures');
    const snapshotFailureDirectory = () => {
        assertNoSymlinkDirectory(failureDirectory);
        const names = fs.readdirSync(failureDirectory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort();
        const stats = new Map();
        for (const name of names) {
            const st = fs.lstatSync(path.join(failureDirectory, name), { bigint: true });
            need(!st.isSymbolicLink() && st.isFile() && st.nlink === 1n, '文件类型或链接数不合法');
            stats.set(name, st);
        }
        return { names, stats };
    };
    const failureDirectoryUnchanged = before => {
        assertNoSymlinkDirectory(failureDirectory);
        const names = fs.readdirSync(failureDirectory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort();
        if (names.length !== before.names.length) return false;
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (name !== before.names[i]) return false;
            const prev = before.stats.get(name);
            const cur = fs.lstatSync(path.join(failureDirectory, name), { bigint: true });
            if (cur.isSymbolicLink() || !cur.isFile() || cur.nlink !== 1n
                || cur.dev !== prev.dev || cur.ino !== prev.ino || cur.size !== prev.size
                || cur.ctimeNs !== prev.ctimeNs || cur.mtimeNs !== prev.mtimeNs) {
                return false;
            }
        }
        return true;
    };
    const failureSet = (dirSnapshot = null) => {
        if (parentBatch) return parentBatch.value.pages
            .filter(row => basePageRecords.has(row.path) && row.passed === false && row.stage === 'image'
                && row.failureKind === 'content' && row.completed === true && row.protocol === selection.reviewProtocolSha256)
            .map(row => row.failureSha256).sort();
        const names = dirSnapshot ? dirSnapshot.names : (() => {
            assertNoSymlinkDirectory(failureDirectory);
            return fs.readdirSync(failureDirectory).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
        })();
        const result = [];
        for (const name of names) {
            const summary = readFailureSummary(failureDirectory, name);
            const page = basePageRecords.get(summary.path);
            if (!page || page.sourceSha256 !== summary.sha256 || summary.protocol !== selection.reviewProtocolSha256
                || summary.stage !== 'image' || summary.failureKind !== 'content' || summary.completed !== true) continue;
            need(summary.selfHashOk, 'failureSha256 不合法');
            need(summary.headerOk && summary.passed === false && summary.paperId === page.paperId
                && name === summary.failureSha256 + '.json', '原全批图片拒稿身份不合法');
            result.push(summary.failureSha256);
        }
        return result.sort();
    };
    const entryFailureDirSnapshot = parentBatch ? null : snapshotFailureDirectory();
    const originalFailureSet = failureSet(entryFailureDirSnapshot);
    const declaredFailureSet = Array.isArray(selection.imageFailureUniverse)
        ? selection.imageFailureUniverse.map(record => record?.failureSha256).sort()
        : [];
    const liveFailureLookup = new Set(originalFailureSet);
    const declaredFailureLookup = new Set(declaredFailureSet);
    let retroactiveWitnessPins = [];
    const inheritedEmptyUniverse = Boolean(parentBatch)
        && Array.isArray(selection.imageFailureUniverse)
        && selection.imageFailureUniverse.length === 0
        && originalFailureSet.length === 0;
    const exactUniverseMatch = Array.isArray(selection.imageFailureUniverse)
        && (inheritedEmptyUniverse
            || (originalFailureSet.length >= 1
                && liveFailureLookup.size === originalFailureSet.length
                && declaredFailureSet.length >= 1
                && declaredFailureLookup.size === declaredFailureSet.length
                && equal(declaredFailureSet, originalFailureSet)));
    if (!exactUniverseMatch) {
        const subsetOfLive = Array.isArray(selection.imageFailureUniverse)
            && !parentBatch && replay === true
            && originalFailureSet.length >= 1
            && liveFailureLookup.size === originalFailureSet.length
            && declaredFailureSet.length >= 1
            && declaredFailureLookup.size === declaredFailureSet.length
            && declaredFailureSet.every(sha => liveFailureLookup.has(sha));
        const extraFailures = subsetOfLive
            ? originalFailureSet.filter(sha => !declaredFailureLookup.has(sha))
            : [];
        const verifiedPins = subsetOfLive && extraFailures.length > 0
            ? verifyRetroactiveRootFailureExtras({
                extraFailures,
                failureDirectory,
                selection,
                expectedDerivation: input.expectedDerivation,
                historicalOwner,
                history,
                descendantBatches: ctx.descendantBatches,
                runtimeRoot
            })
            : null;
        need(Array.isArray(verifiedPins), '清单没有逐项记录原同协议完整图片拒稿universe');
        retroactiveWitnessPins = verifiedPins;
    }
    const cropRoutes = new Set(), completePageRoutes = new Set();
    const deferredRoutes = [], unresolvedRoutes = [], nonblockingObservations = [], routeEvidencePins = [...retroactiveWitnessPins];
    for (const entry of selection.imageFailureUniverse) {
        need(equal(Object.keys(entry).sort(), ['failureSha256', 'routes']), '拒稿universe含未知字段');
        const failureFile = path.join(failureDirectory, entry.failureSha256 + '.json');
        const failureRecord = readJson(failureFile), failure = failureRecord.value;
        selfHash(failure, 'failureSha256', failureRecord.bytes);
        need(failure.failureSha256 === entry.failureSha256, '原拒稿内容地址不闭合');
        if (parentBatch) {
            const row = parentBatch.value.pages.find(page => page.failureSha256 === entry.failureSha256);
            const { message, ...savedFailure } = row;
            need(equal(savedFailure, failure), '累计父审查的图片拒稿未绑定正式拒稿的实物字节');
        }
        routeEvidencePins.push({ filename: failureFile, sha256: failureRecord.sha256 });
        need(Array.isArray(entry.routes) && entry.routes.length >= 1 && Array.isArray(failure.issues), '拒稿没有明确issue路由');
        const covered = new Set();
        for (const route of entry.routes) {
            need(Number.isInteger(route.issueIndex) && route.issueIndex >= 0 && route.issueIndex < failure.issues.length
                && [...PUBLICATION_VIEW_ROUTES, 'reader-maintenance', 'review-reanalysis', 'protocol-replay',
                    'unresolved', 'nonblocking-observation'].includes(route.kind), 'issue路由索引或类型不合法');
            covered.add(route.issueIndex);
            const originalIssue = failure.issues[route.issueIndex];
            if (route.kind === 'nonblocking-observation') {
                need(equal(Object.keys(route).sort(), ['issueIndex', 'kind']), '非阻断观察不得附加修改权限');
                nonblockingObservations.push(retainNonblockingObservation(originalIssue, {
                    failureSha256: entry.failureSha256, paperId: failure.paperId, issueIndex: route.issueIndex,
                    originalPagePath: failure.path, originalPageSha256: failure.sha256,
                    originalFailureFileSha256: readJson(path.join(failureDirectory, entry.failureSha256 + '.json')).sha256 }));
                continue;
            }
            if (route.kind !== 'unresolved') need(originalIssue && typeof originalIssue.severity === 'string'
                && originalIssue.severity.toLowerCase() === 'error', '实际修复路由只能用于原真实blocking error');
            if (PUBLICATION_VIEW_ROUTES.includes(route.kind)) {
                const evidencePin = validatePublicationViewRoute(route, runtimeRoot);
                if (evidencePin) routeEvidencePins.push(evidencePin);
                // source-page-view makes no diagnosis or scientific repair
                // claim. Real member/PDF/Figure/source pins remain mandatory.
                for (const ordinal of route.figureOrdinals) {
                    const routeKey = entry.failureSha256 + ':' + ordinal;
                    cropRoutes.add(routeKey);
                    if (route.kind === COMPLETE_PAGE_ROUTE) completePageRoutes.add(routeKey);
                }
            } else {
                // This module records other real routes without declaring them
                // scientifically fixed or authorizing a changed review protocol.
                const required = route.kind === 'unresolved' ? ['issueIndex', 'kind', 'reason']
                    : route.kind === 'reader-maintenance' ? ['evidencePath', 'evidenceSha256', 'issueIndex', 'kind', 'maintenanceManifestPath', 'maintenanceManifestSha256']
                    : route.kind === 'review-reanalysis' ? ['adoptionReceiptFile', 'adoptionReceiptSha256', 'issueIndex', 'kind']
                    : ['evidencePath', 'evidenceSha256', 'issueIndex', 'kind'];
                need(equal(Object.keys(route).sort(), required), '非crop路由字段不完整');
                if (route.kind === 'review-reanalysis') {
                    need(parent, '上游重分析路由只能用于最新累计已审视图');
                    const before = parent.owner.state.value.items[failure.paperId];
                    const after = current.state.value.items[failure.paperId];
                    routeEvidencePins.push(...verifyReviewReanalysisRoute({ route, failure, base, before, after, runtimeRoot,
                        historical: Boolean(historicalOwner) }));
                } else if (route.kind !== 'unresolved') {
                    const resolvedEvidence = relocatePathWithinRoot(route.evidencePath, runtimeRoot) || path.resolve(route.evidencePath);
                    need(SHA.test(route.evidenceSha256 || '') && regular(resolvedEvidence).sha256 === route.evidenceSha256,
                        '路由来源分类实证SHA不闭合');
                    routeEvidencePins.push({ filename: resolvedEvidence, sha256: route.evidenceSha256 });
                    if (route.kind === 'reader-maintenance') {
                        const resolvedMaintenance = relocatePathWithinRoot(route.maintenanceManifestPath, runtimeRoot) || path.resolve(route.maintenanceManifestPath);
                        need(SHA.test(route.maintenanceManifestSha256 || '')
                            && regular(resolvedMaintenance).sha256 === route.maintenanceManifestSha256,
                            '独立正常Reader维护manifest引用不闭合');
                        routeEvidencePins.push({ filename: resolvedMaintenance, sha256: route.maintenanceManifestSha256 });
                    }
                } else need(typeof route.reason === 'string' && route.reason.trim(), 'unresolved必须保留真实原因');
                (route.kind === 'unresolved' ? unresolvedRoutes : deferredRoutes).push({ failureSha256: entry.failureSha256,
                    paperId: failure.paperId, originalPagePath: failure.path, originalPageSha256: failure.sha256, ...route });
            }
        }
        need(covered.size === failure.issues.length, '拒稿中有issue被遗漏');
    }
    need(equal([...cropRoutes].sort(), selection.members.map(member => member.reviewFailureSha256 + ':' + member.figureOrdinal).sort()),
        'crop成员与完整universe真实crop路由不一致');
    const baseMembers = (base.value.files || []).filter(file => file.kind === 'paper').map(file => file.paperId).sort();
    need(equal(baseMembers, current.items.map(([id]) => id).sort()), '全体成员不能随派生更换');
    const adapter = require('./conference-analysis-adapter'), pdfApi = require('./conference-reader-publication-evidence');
    const implementationFiles = [
        ['moduleSha256', __filename],
        ['cliSha256', path.join(__dirname, 'conference-publication-figure-crop-replay-cli.js')],
        ['geometrySha256', path.join(root, 'scripts/conference_publication_figure_crop.py')],
        ['sharedPageGeometrySha256', path.join(root, 'scripts/reader_pdf_page_geometry.py')],
        ['canonicalPdfReplaySha256', path.join(__dirname, 'conference-reader-publication-evidence.js')],
        ['retainedSourceReplaySha256', path.join(__dirname, 'conference-retained-source-replay.js')],
    ];
    if (completePageRoutes.size) implementationFiles.push(['completePageCliSha256', path.join(root, 'scripts', ORIGINAL_PAGE_PROGRAM)]);
    const liveImplementation = Object.fromEntries(implementationFiles.map(([key, filename]) => [key, regular(filename).sha256]));
    const implementation = replay
        ? compatibleReplayImplementation(input.expectedDerivation.implementation, liveImplementation, Boolean(previousView))
        : liveImplementation;
    const revalidation = history && !equal(implementation, input.expectedDerivation.implementation);
    const originalOutcomeHeader = replay ? cropHeader(input.expectedDerivation) : null;
    if (replay) selfHash(input.expectedDerivation, 'derivationSha256');
    const outcomeHeader = replay && !revalidation ? originalOutcomeHeader : cropHeader();
    const figureProofHeader = proofHeaderForOutcome(outcomeHeader);
    need(!registerSourceRevalidation || revalidation, '显式来源重验只用于真实历史实现升级');
    const oldProofPins = [];
    let receiptFile, receiptState, issuanceStateSnapshotPath, revalidationHeader;
    let currentStatePin;
    if (revalidation) {
        verifyLegacySourceImplementation(input.expectedDerivation, implementationFiles);
        // Source-only upgrade: geometry and every other fixed producer remain
        // the authentic historical implementation; no general code migration.
        for (const key of ['cliSha256', 'geometrySha256', 'sharedPageGeometrySha256', 'retainedSourceReplaySha256']) {
            need(implementation[key] === input.expectedDerivation.implementation[key], '来源重验不得迁移几何、CLI或封存来源实现');
        }
        need(typeof history.scope.assertIssuanceState === 'function', '来源重验缺少真实opaque签发状态核验器');
        const stateFile = path.join(history.scope.processDirectory, 'state.json');
        const actualStateAtEntry = regular(stateFile);
        history.scope.assertUnchanged();
        currentStatePin = { filename: stateFile, sha256: actualStateAtEntry.sha256 };
        const verificationDirectory = path.join(publication, 'figure-source-revalidations',
            input.expectedDerivation.derivationSha256, stable(implementation));
        receiptFile = path.join(verificationDirectory, 'receipt.json');
        if (fs.existsSync(receiptFile)) {
            const saved = readJson(receiptFile).value;
            need(codec.hasValidHeader(saved, SOURCE_REVALIDATION), '原来源重验格式不符');
            selfHash(saved, 'receiptSha256');
            revalidationHeader = codec.recordHeader(saved.contract, SOURCE_REVALIDATION, saved.schemaFingerprint);
            need(SHA.test(saved.issuanceStateFileSha256 || ''), '原来源重验缺少真实签发状态SHA');
            history.scope.assertIssuanceState(saved.issuanceStateFileSha256);
            issuanceStateSnapshotPath = path.join(verificationDirectory,
                'issuance-state-' + saved.issuanceStateFileSha256 + '.json');
            receiptState = regular(issuanceStateSnapshotPath);
            need(receiptState.sha256 === saved.issuanceStateFileSha256, '来源重验签发状态原字节漂移');
        } else {
            // No cold installation and no implicit state transition signing.
            need(registerSourceRevalidation, '当前来源重验receipt缺失，须显式正常重验');
            history.scope.assertIssuanceState(actualStateAtEntry.sha256);
            receiptState = actualStateAtEntry;
            issuanceStateSnapshotPath = path.join(verificationDirectory,
                'issuance-state-' + receiptState.sha256 + '.json');
            writeImmutable(issuanceStateSnapshotPath, receiptState.bytes);
        }
        const issuance = require('./conference-process').assertState(JSON.parse(receiptState.bytes.toString('utf8')));
        need(issuance.processId === processId && issuance.authority.conferenceId === conferenceId
            && equal(Object.keys(issuance.items).sort(), current.items.map(([id]) => id).sort()),
            '来源重验签发状态不属于同一真实完整成员集合');
    }

    const outRoot = path.join(publication, 'figure-crop-derivations', manifest.sha256);
    const results = [], blocked = [], seen = new Set(), destinations = new Map();
    const { stageIndexes, sourceCache, sourceHandles } = ctx;
    const pins = [{ filename: resolvedManifestPath, sha256: manifest.sha256 }, { filename: base.filename, sha256: base.sha256 }, ...routeEvidencePins,
        ...implementationFiles.map(([key, filename]) => ({ filename, sha256: liveImplementation[key] }))];
    if (historicalOwner) pins.push({ filename: historicalOwner.filename, sha256: historicalOwner.sha256 },
        { filename: current.completion.filename, sha256: current.completion.sha256 });
    if (parent) pins.push({ filename: parent.owner.completion.filename, sha256: parent.owner.completion.sha256 },
        { filename: parentBatch.filename, sha256: parentBatch.sha256 });
    if (revalidation) pins.push(currentStatePin, { filename: issuanceStateSnapshotPath, sha256: receiptState.sha256 });
    const inherited = parent ? inheritPublicationViews(parent, current, runtimeRoot, publication, stageIndexes, pins, ctx.loadedCache)
        : { results: [], unsettled: [], retired: [] };
    const inheritedByKey = new Map(inherited.results.map(item => [item.paperId + ':' + item.figureOrdinal, item]));
    const preparedTasks = [];
    for (const member of selection.members) {
        if (narrowTarget && (member.paperId !== narrowTarget.paperId
            || member.figureOrdinal !== narrowTarget.figureOrdinal)) continue;
        need(equal(Object.keys(member).sort(), allowedMemberFields.slice().sort()), '清单含未知字段或自由几何参数');
        need(Number.isInteger(member.figureOrdinal) && member.figureOrdinal > 0, '原figureOrdinal不合法');
        const key = member.paperId + ':' + member.figureOrdinal;
        const completePage = completePageRoutes.has(member.reviewFailureSha256 + ':' + member.figureOrdinal);
        const previousDerivation = inheritedByKey.get(key);
        need(!seen.has(key) && (!previousDerivation || (completePage && parent
            && displayModeFamily(previousDerivation.reviewTarget.displayMode) === 'source-pdf-figure-crop')),
        '派生成员重复或试图替换已绑定的旧视图');
        seen.add(key);
        imagePath(member.imagePath, conferenceId);
        const item = current.state.value.items[member.paperId]; need(item, '论文不在当前规范成员中');
        const failure = validateFailure(runtimeRoot, member);
        const reviewed = base.value.files.find(record => record.kind === 'paper' && record.paperId === member.paperId);
        const oldPage = (previousView?.rawFiles ?? base.value.files).filter(record => record.kind === 'paper' && record.paperId === member.paperId);
        const oldImage = (previousView?.rawImageFiles ?? base.value.imageFiles).filter(record => record.kind === 'asset' && record.paperId === member.paperId
            && record.path === member.imagePath);
        need(oldPage.length === 1 && oldImage.length === 1 && oldPage[0].path === member.pagePath
            && reviewed?.path === member.pagePath && reviewed.sourceSha256 === member.pageSha256
            && oldImage[0].sourceSha256 === member.imageSha256
            && oldImage[0].size === member.imageSize, '原生成图片及页面身份不闭合');
        if (previousView) {
            const reviewedImage = base.value.imageFiles.find(image => image.paperId === member.paperId
                && image.path === (previousDerivation?.newImagePath ?? member.imagePath));
            if (previousDerivation) {
                need(reviewedImage?.sourceSha256 === previousDerivation.sha256
                    && reviewedImage.size === previousDerivation.size,
                '完整原页替换须对应父视图中确切送审的裁切图');
                const reviewedPixelsPath = relocatePathWithinRoot(reviewedImage.sourcePath,
                    path.join(publication, 'figure-crop-derivations'));
                need(reviewedPixelsPath, '被拒裁切图不在父视图派生目录');
                const pixels = regular(reviewedPixelsPath);
                need(pixels.sha256 === reviewedImage.sourceSha256 && pixels.bytes.length === reviewedImage.size,
                    '被拒裁切图的真实像素与父视图不一致');
                pins.push({ filename: reviewedPixelsPath, sha256: pixels.sha256 });
            } else {
                need(equal(reviewedImage, oldImage[0]), '第二轮拒稿图片必须确为父视图中原 Reader 图片');
            }
            const reviewedPath = [path.join(publication, 'figure-publication-views'), path.join(runtimeRoot, 'conference-page-staging')]
                .map(directory => relocatePathWithinRoot(reviewed.sourcePath, directory)).find(Boolean);
            need(reviewedPath, '第二轮被拒页面不在父视图或原暂存根');
            const saved = regular(reviewedPath);
            need(saved.sha256 === member.pageSha256 && saved.bytes.length === reviewed.size
                && reviewContainsImage(saved.bytes, reviewedImage), '第二轮被拒页面没有实际送审的目标图片节点');
            pins.push({ filename: reviewedPath, sha256: saved.sha256 });
        }
        const rawPageSha = oldPage[0].sourceSha256;
        const stagingRoot = path.join(runtimeRoot, 'conference-page-staging');
        let oldPageSourcePath;
        for (const record of [oldPage[0], oldImage[0]]) {
            const resolvedSource = relocatePathWithinRoot(record.sourcePath, stagingRoot);
            need(resolvedSource, '文件越出固定根目录');
            beneath(stagingRoot, resolvedSource);
            const saved = regular(resolvedSource); need(saved.sha256 === record.sourceSha256 && saved.bytes.length === record.size,
                '原生成来源实物漂移'); pins.push({ filename: resolvedSource, sha256: saved.sha256 });
            if (record === oldPage[0]) oldPageSourcePath = resolvedSource;
        }
        const originalStage = readJson(path.join(path.dirname(oldPageSourcePath), 'manifest.json'));
        selfHash(originalStage.value, 'manifestSha256');
        need(originalStage.value.manifestSha256 === oldPage[0].manifestSha256
            && oldImage[0].manifestSha256 === oldPage[0].manifestSha256
            && originalStage.value.paperId === member.paperId && originalStage.value.analysisExecutionId === item.analysisRunId
            && originalStage.value.analysisSha256 === member.analysisSha256
            && originalStage.value.sourceSnapshotSha256 === member.sourceSnapshotSha256
            && originalStage.value.contentSha256 === rawPageSha, '原完整暂存与当前执行/来源不同');
        pins.push({ filename: path.join(path.dirname(oldPageSourcePath), 'manifest.json'), sha256: originalStage.sha256 });
        // Current stage may have different implementation metadata, but its
        // actual page/asset bytes and this member's analysis must be identical.
        need(item.pageProof.contentSha256 === rawPageSha && item.analysisProof.analysisSha256 === member.analysisSha256
            && item.analysisProof.sourceSnapshotSha256 === member.sourceSnapshotSha256, '成员已改变，须新真实图片审查');
        const stage = findStageBySha(path.join(runtimeRoot, 'conference-page-staging'), item.pageProof.manifestSha256, stageIndexes,
            { executionId: item.analysisRunId, paperId: member.paperId, pageProof: item.pageProof });
        const stagePage = regular(path.join(path.dirname(stage.filename), 'page.md'));
        need(stage.value.paperId === member.paperId && stage.value.analysisExecutionId === item.analysisRunId
            && stage.value.analysisSha256 === member.analysisSha256 && stage.value.contentSha256 === stagePage.sha256
            && stagePage.sha256 === rawPageSha, '当前暂存来源不同');
        const sourceAsset = 'static/images/conference/' + member.imagePath;
        const currentAsset = stage.value.assets.filter(record => record.path === sourceAsset);
        need(currentAsset.length === 1 && currentAsset[0].sha256 === member.imageSha256
            && currentAsset[0].size === member.imageSize, '当前暂存像素已变化');
        pins.push({ filename: stage.filename, sha256: stage.sha256 },
            { filename: path.join(path.dirname(stage.filename), 'page.md'), sha256: stagePage.sha256 });
        const stagedPixels = regular(path.join(path.dirname(stage.filename), 'assets', sourceAsset));
        need(stagedPixels.sha256 === member.imageSha256 && stagedPixels.bytes.length === member.imageSize, '当前暂存像素实物不符');
        pins.push({ filename: path.join(path.dirname(stage.filename), 'assets', sourceAsset), sha256: stagedPixels.sha256 });
        const loaded = loadCachedAnalysis(adapter, path.join(runtimeRoot, 'conference-analysis-executions'), item.analysisRunId, ctx.loadedCache, pins);
        const paper = loaded.analysis.papers[0];
        need(loaded.run.status === 'complete' && loaded.analysis.status === 'complete'
            && loaded.run.paperId === member.paperId && loaded.analysisFileSha256 === member.analysisSha256
            && loaded.run.completionReceipt.receiptSha256 === item.analysisProof.completionReceiptSha256
            && loaded.run.sourceSnapshotSha256 === member.sourceSnapshotSha256
            && hash(paper.apiReaderArticle) === member.readerArticleSha256 && paper.apiReaderPlanSha256 === member.readerPlanSha256,
            '真实当前完成稿或Reader已变化');
        const figures = (paper.apiReaderFigures || []).filter(f => f.ordinal === member.figureOrdinal);
        need(figures.length === 1, '原图片序号不唯一'); const figure = figures[0];
        need(figure.url === member.figureUrl && figure.sourceDomSha256 === member.sourceDomSha256
            && figure.assetSha256 === member.imageSha256 && figure.assetBytes === member.imageSize,
            '原Reader像素或来源图身份改变');
        const originalSource = loaded.source.sourceDetails.structuredArtifacts.figures.filter(f => f.ordinal === figure.ordinal);
        need(originalSource.length === 1 && originalSource[0].label === figure.label
            && require('../deep-analyzer').getApiReaderFigureInventory(loaded.source.sourceDetails.structuredArtifacts)
                .some(candidate => candidate.ordinal === figure.ordinal && candidate.label === figure.label
                    && candidate.caption === figure.caption && candidate.url === figure.url && candidate.sourceDomSha256 === figure.sourceDomSha256)
            && originalSource[0].sourceDomSha256 === figure.sourceDomSha256
            && originalSource[0].images.some(image => image.url === figure.url), '原来源图号/完整或截断caption身份不一致');
        const sourceIdentity = require('./conference-reader-pdf-identity').projectSavedExecution(loaded);
        const sourceKey = loaded.run.executionId + ':' + loaded.analysisFileSha256 + ':' + loaded.sourceFileSha256;
        let source = sourceCache.get(sourceKey);
        if (!source) {
            const handle = pdfApi.replayCanonicalReaderPdfSource(paper, sourceIdentity);
            source = pdfApi.readVerifiedPublicationReaderPdfSource(handle);
            need(source && source.paperId === member.paperId && equal(source.sourceIdentity, sourceIdentity), '缺少真实PDF来源能力');
            sourceCache.set(sourceKey, source); sourceHandles.set(sourceKey, handle);
        } else {
            need(equal(source.sourceIdentity, sourceIdentity), '同操作PDF来源能力身份改变');
        }
        const attested = pdfApi.readVerifiedPublicationReaderPdfAttestedFigureRef(sourceHandles.get(sourceKey), { ordinal: figure.ordinal });
        need(attested && (attested.eligible === false && attested.reason === 'original_attested_figure_page_ref_unavailable'
            || attested.eligible === true && attested.paperId === member.paperId && attested.executionId === sourceIdentity.executionId
                && attested.ordinal === figure.ordinal && attested.sourceDomSha256 === figure.sourceDomSha256
                && attested.originalCaptionSha256 === hash(originalSource[0].caption) && attested.readerCaptionSha256 === hash(figure.caption) && attested.pdfSha256 === source.pdfSha256
                && figure.label === `Figure ${attested.figureNumber}`), '原图原始页码证明未绑定本次真实来源能力');
        const number = /^Figure\s+([1-9][0-9]*)\s*[:.]?$/i.exec(figure.label || '');
        need(number, '原作者Figure编号不明确');
        preparedTasks.push({
            member, completePage, failure, oldPage, stagePage, paper, figure,
            sourceIdentity, sourceKey, source, attested, figureNumber: Number(number[1])
        });
    }
    const useCrossLevelBatch = runGeometry === defaultRunGeometry;
    const taskOffset = ctx.deferredCropTasks.length;
    if (useCrossLevelBatch) ctx.deferredCropTasks.push(...preparedTasks);

    const finalizeLayer = (taskOutcomes, usedBatchRunner) => {
        for (let idx = 0; idx < preparedTasks.length; idx++) {
            const { member, failure, oldPage, stagePage, figure, sourceIdentity, source } = preparedTasks[idx];
            const taskResult = taskOutcomes[idx];
            if (taskResult.error) {
                const error = taskResult.error;
                if (!usedBatchRunner) source.assertUnchanged();
                const failed = { ...blockedHeaderForOutcome(outcomeHeader), purpose: 'publication-display-only',
                    manifestFileSha256: manifest.sha256, baseGenerationSha256: selection.baseGenerationSha256, implementation,
                    ...member, reasonCode: error.code, reason: error.message,
                    geometryImplementationSha256: liveImplementation.geometrySha256 };
                const receipt = { ...failed, blockedSha256: stable(failed) };
                const blockedReceiptPath = path.join(outRoot, 'blocked-' + receipt.blockedSha256 + '.json');
                if (replay) need(regular(blockedReceiptPath).bytes.equals(jsonBytes(receipt)), '未支持项的原真实阻断记录漂移');
                else writeImmutable(blockedReceiptPath, jsonBytes(receipt));
                pins.push({ filename: blockedReceiptPath, sha256: hash(jsonBytes(receipt)) });
                blocked.push({ paperId: member.paperId, figureOrdinal: member.figureOrdinal,
                    reviewFailureSha256: member.reviewFailureSha256, reasonCode: error.code, reason: error.message,
                    blockedReceiptPath, blockedReceiptSha256: receipt.blockedSha256 });
                continue;
            }
            const derived = taskResult.derived;
            const directoryIdentity = { paperId: member.paperId, figureOrdinal: figure.ordinal,
                figureNumber: derived.figureNumber, originalSourceDomSha256: figure.sourceDomSha256,
                publicationPixelSha256: hash(derived.pixels) };
            const directoryHash = stable(directoryIdentity);
            const newImagePath = `${conferenceId}/${directoryHash.slice(0, 12)}/figure-${figure.ordinal}.png`;
            need(newImagePath !== member.imagePath && !base.value.imageFiles.some(record => record.path === newImagePath), '新内容地址与既有目录冲突');
            need(!destinations.has(newImagePath), '12位路径发生碰撞'); destinations.set(newImagePath, directoryHash);
            const oldUrlSuffix = '/' + member.imagePath;
            const urls = [...stagePage.bytes.toString('utf8').matchAll(/https:\/\/[^\s<>\)\]]+/g)].map(match => match[0]).filter(url => url.endsWith(oldUrlSuffix));
            need(new Set(urls).size === 1, '原页面图片URL不唯一'); const originalUrl = urls[0];
            const newUrl = originalUrl.slice(0, -member.imagePath.length) + newImagePath;
            const proofBody = { ...figureProofHeader, purpose: 'publication-display-only', baseGenerationSha256: selection.baseGenerationSha256,
                baseGenerationFileSha256: selection.baseGenerationFileSha256, originalCompletionReceiptSha256: base.value.completionReceiptSha256,
                manifestFileSha256: manifest.sha256, conferenceId, processId, implementation, ...member,
                originalStageManifestSha256: oldPage[0].manifestSha256, originalReaderPixelSha256: member.imageSha256,
                canonicalSourceIdentity: sourceIdentity, originalPdfSha256: source.pdfSha256,
                geometryProof: derived.proof, directoryIdentity, directorySha256: directoryHash,
                originalUrl, newUrl, newImagePath, publicationPixelSha256: hash(derived.pixels),
                readerInputPixelsChanged: false, sourceNote: derived.proof.geometry.limitedSourcePageOnly
                    ? `原论文 PDF 第 ${derived.proof.geometry.page} 页，本文讨论 Figure ${derived.figureNumber}（完整原页；图注未完整抽取，以原页为准）`
                    : derived.proof.geometry.fullPage
                    ? `原论文 PDF 第 ${derived.proof.geometry.page} 页，本文讨论 Figure ${derived.figureNumber}（完整原页）`
                    : `原论文 PDF 第 ${derived.proof.geometry.page} 页 Figure ${derived.figureNumber}（出版显示裁切）` };
            const proof = { ...proofBody, proofSha256: stable(proofBody) };
            const derivedSourcePath = path.join(outRoot, hash(derived.pixels) + '.png');
            const proofPath = revalidation
                ? path.join(publication, 'figure-source-revalidations', input.expectedDerivation.derivationSha256,
                    stable(implementation), 'proofs', proof.proofSha256 + '.json')
                : path.join(outRoot, proof.proofSha256 + '.json');
            if (revalidation) {
                const old = input.expectedDerivation.derivations.filter(item => item.paperId === member.paperId
                    && item.figureOrdinal === member.figureOrdinal);
                need(old.length === 1, '原派生没有唯一同论文同图证明');
                const {contract: proofContract, schemaFingerprint: proofFingerprint, ...originalFields} = proofBody;
                const originalBody = { ...proofHeaderForOutcome(originalOutcomeHeader), ...originalFields,
                    implementation: input.expectedDerivation.implementation };
                const originalProof = { ...originalBody, proofSha256: stable(originalBody) };
                const expectedPath = path.join(outRoot, originalProof.proofSha256 + '.json');
                need(matchesRelocatedRepoPath(old[0].proofPath, expectedPath) && old[0].proofSha256 === originalProof.proofSha256,
                    '原proof路径或身份与本次同PDF几何重算不一致');
                const previous = regular(expectedPath);
                need(previous.bytes.equals(jsonBytes(originalProof)), '原完整proof与当前正常几何或源逐字不同');
                oldProofPins.push({ filename: expectedPath, sha256: previous.sha256 });
                pins.push({ filename: expectedPath, sha256: previous.sha256 });
            }
            if (replay) {
                let savedPixels = null;
                try { savedPixels = regular(derivedSourcePath, 8 * 1024 * 1024).bytes; }
                catch (error) {
                    if (!replayMissingCacheWriteAllowed({ replay, history, baseView: !history,
                        repair: repairMissingHistoricalProof || repairMissingBaseViewCache, exists: false,
                        pixelShaMatches: hash(derived.pixels) === path.basename(derivedSourcePath, '.png') })) throw error;
                    writeImmutable(derivedSourcePath, derived.pixels);
                    savedPixels = derived.pixels;
                }
                need(savedPixels.equals(derived.pixels), '保存的派生图无法冷重放');
                if (revalidation && registerSourceRevalidation) writeImmutable(proofPath, jsonBytes(proof));
                else {
                    let savedProof = null;
                    try { savedProof = regular(proofPath).bytes; }
                    catch (error) {
                        if (!replayMissingCacheWriteAllowed({ replay, history, baseView: !history,
                            repair: repairMissingHistoricalProof || repairMissingBaseViewCache, exists: false,
                            proofShaMatches: proof.proofSha256 === path.basename(proofPath, '.json') })) throw error;
                        writeImmutable(proofPath, jsonBytes(proof));
                        savedProof = jsonBytes(proof);
                    }
                    need(savedProof.equals(jsonBytes(proof)), '保存的完整proof无法冷重放');
                }
            } else { writeImmutable(derivedSourcePath, derived.pixels); writeImmutable(proofPath, jsonBytes(proof)); }
            pins.push({ filename: derivedSourcePath, sha256: hash(derived.pixels) },
                { filename: proofPath, sha256: hash(jsonBytes(proof)) });
            if (!usedBatchRunner) source.assertUnchanged();
            pins.push({ filename: failure.filename || path.join(runtimeRoot, 'conference-publications', 'page-review-failures', member.reviewFailureSha256 + '.json'), sha256: failure.sha256 });
            results.push({ paperId: member.paperId, figureOrdinal: figure.ordinal, figureNumber: derived.figureNumber,
                originalImagePath: member.imagePath, originalUrl, newImagePath, newUrl, derivedSourcePath,
                sha256: hash(derived.pixels), size: derived.pixels.length, sourceNote: proof.sourceNote,
                reviewTarget: { displayMode: displayModeForGeometry(derived.proof.geometry, outcomeHeader),
                    pdfPage: derived.proof.geometry.page, targetPrintedFigureNumber: derived.figureNumber,
                    originalPdfSha256: derived.proof.originalPdfSha256, completeTargetCaption: derived.proof.geometry.limitedSourcePageOnly ? null : derived.proof.geometry.caption.rawText,
                    ...(derived.proof.geometry.limitedSourcePageOnly ? {captionExtractionStatus: derived.proof.geometry.captionExtractionStatus} : {}) },
                proofPath, proofSha256: proof.proofSha256 });
        }
        ctx.allPins.push(...pins);
        ctx.failureChecks.push(() => {
            if (entryFailureDirSnapshot && failureDirectoryUnchanged(entryFailureDirSnapshot)) return;
            need(equal(failureSet(), originalFailureSet), '图片拒稿集合在操作中改变');
        });
        ctx.ownerChecks.push(() => {
            if (history) {
                history.scope.assertUnchanged();
                const checked = maintenancePublicationHistory(input, maintenanceHandle);
                need(checked.state.sha256 === current.state.sha256, '历史维护基线在操作中改变');
            } else {
                assertCompletionOwnerUnchanged(runtimeRoot, processId, conferenceId, current, historicalOwner, ctx.completionCache);
            }
        });
        const assertUnchanged = () => {
            pdfApi.assertVerifiedPublicationReaderPdfSourcesUnchanged([...ctx.sourceHandles.values()]);
            for (const checkFailure of ctx.failureChecks) checkFailure();
            const uniquePins = new Map();
            for (const pin of ctx.allPins) {
                const resolved = path.resolve(pin.filename);
                const existing = uniquePins.get(resolved);
                if (existing !== undefined) need(existing === pin.sha256, '派生过程中原字节漂移');
                else uniquePins.set(resolved, pin.sha256);
            }
            for (const [filename, expectedSha] of uniquePins.entries()) {
                need(regular(filename).sha256 === expectedSha, '派生过程中原字节漂移');
            }
            for (const checkOwner of ctx.ownerChecks) checkOwner();
        };
        if (!isNested) assertUnchanged();
        for (const { item, proof, after } of inherited.unsettled) {
            if (results.some(result => result.paperId === item.paperId && result.figureOrdinal === item.figureOrdinal)) continue;
            deferredRoutes.push({ failureSha256: proof.reviewFailureSha256, paperId: item.paperId, originalPagePath: proof.pagePath,
                originalPageSha256: proof.pageSha256, figureOrdinal: item.figureOrdinal, kind: 'fresh-page-review',
                currentRawPageSha256: after.pageProof.contentSha256, currentExecutionId: after.analysisRunId });
        }
        for (const { item, proof, after } of inherited.retired) {
            deferredRoutes.push({ failureSha256: proof.reviewFailureSha256, paperId: item.paperId, originalPagePath: proof.pagePath,
                originalPageSha256: proof.pageSha256, figureOrdinal: item.figureOrdinal, kind: 'historical-figure-no-longer-selected',
                currentRawPageSha256: after.pageProof.contentSha256, currentExecutionId: after.analysisRunId });
        }
        if (parent) {
            const verifiedParentOutcome = parent.deferredRef ? parent.deferredRef.verifiedOutcome : parent.outcome;
            need(verifiedParentOutcome, '父出版视图未完成冷重放核验');
            const latestPages = new Map(parentBatch.value.pages.map(row => [row.path, row]));
            const hasNewReviewTarget = (paperId, pagePath) => {
                const prior = parent.owner.state.value.items[paperId];
                const active = current.state.value.items[paperId];
                return latestPages.get(pagePath)?.passed === true
                    || (prior && active && prior.pageProof.contentSha256 !== active.pageProof.contentSha256);
            };
            for (const route of verifiedParentOutcome.unresolvedRoutes) {
                if (!hasNewReviewTarget(route.paperId, route.originalPagePath)) unresolvedRoutes.push(route);
            }
            for (const blockedItem of verifiedParentOutcome.blocked) {
                const previousPage = base.value.files.find(row => row.paperId === blockedItem.paperId && row.kind === 'paper');
                const replaced = results.some(item => item.paperId === blockedItem.paperId && item.figureOrdinal === blockedItem.figureOrdinal);
                if (!replaced && !hasNewReviewTarget(blockedItem.paperId, previousPage?.path)) blocked.push(blockedItem);
            }
        }
        const newlyDerived = new Set(results.map(item => item.paperId + ':' + item.figureOrdinal));
        const retained = inherited.results.filter(item => !newlyDerived.has(item.paperId + ':' + item.figureOrdinal));
        const body = { ...outcomeHeader, purpose: 'publication-display-only', conferenceId, processId,
            baseGenerationSha256: selection.baseGenerationSha256, baseGenerationFileSha256: selection.baseGenerationFileSha256,
            manifestFileSha256: manifest.sha256, implementation, status: blocked.length || unresolvedRoutes.length ? 'partial' : 'complete',
            ...(parent ? { parentGenerationViewSha256: previousView.viewSha256 } : {}),
            publicationPassed: false, derivations: [...retained, ...results], blocked, deferredRoutes, unresolvedRoutes, nonblockingObservations };
        const outcome = { ...body, derivationSha256: stable(body) };
        if (revalidation) {
            const receipt = currentSourceReceipt({ original: input.expectedDerivation, current: outcome,
                issuanceStateFileSha256: receiptState.sha256, baselineStateFileSha256: history.scope.baselineStateFileSha256,
                generationFileSha256: history.scope.generationFileSha256, originalProofs: oldProofPins, header: revalidationHeader });
            history.scope.assertUnchanged();
            need(regular(path.join(history.scope.processDirectory, 'state.json')).sha256 === currentStatePin.sha256,
                '当前来源重验期间真实state变化');
            if (registerSourceRevalidation) writeImmutable(receiptFile, jsonBytes(receipt));
            else need(regular(receiptFile).bytes.equals(jsonBytes(receipt)), '当前来源重验receipt不能正常重放');
            ctx.allPins.push({ filename: receiptFile, sha256: hash(jsonBytes(receipt)) });
            assertUnchanged();
            return Object.freeze({ referencedOriginalOutcome: freezeData(structuredClone(input.expectedDerivation)),
                currentOutcome: freezeData(structuredClone(outcome)), currentRevalidationReceipt: freezeData(receipt),
                currentRevalidationReceiptPath: receiptFile, issuanceStateSnapshotPath, assertUnchanged });
        }
        let finalOutcome = outcome;
        if (replay && !equal(outcome, input.expectedDerivation)) {
            const expected = input.expectedDerivation;
            const relocatedMatch = Array.isArray(expected?.derivations)
                && expected.derivations.length === outcome.derivations.length
                && Array.isArray(expected?.blocked)
                && expected.blocked.length === outcome.blocked.length
                && outcome.derivations.every((item, idx) =>
                    matchesRelocatedRepoPath(expected.derivations[idx]?.derivedSourcePath, item.derivedSourcePath)
                    && matchesRelocatedRepoPath(expected.derivations[idx]?.proofPath, item.proofPath))
                && outcome.blocked.every((item, idx) =>
                    matchesRelocatedRepoPath(expected.blocked[idx]?.blockedReceiptPath, item.blockedReceiptPath));
            let projected = null;
            if (relocatedMatch) {
                const projectedBody = {
                    ...body,
                    derivations: outcome.derivations.map((item, idx) => ({
                        ...item,
                        derivedSourcePath: expected.derivations[idx].derivedSourcePath,
                        proofPath: expected.derivations[idx].proofPath
                    })),
                    blocked: outcome.blocked.map((item, idx) => ({
                        ...item,
                        blockedReceiptPath: expected.blocked[idx].blockedReceiptPath
                    }))
                };
                projected = { ...projectedBody, derivationSha256: stable(projectedBody) };
            }
            need(projected && equal(projected, expected), '完整派生清单或来源发生漂移');
            finalOutcome = expected;
        }
        return history || historicalOwner
            ? Object.freeze({ outcome: freezeData(structuredClone(finalOutcome)), assertUnchanged })
            : finalOutcome;
    };

    if (isNested && useCrossLevelBatch) {
        const deferredRef = { verifiedOutcome: null };
        ctx.deferredLayers.push({
            offset: taskOffset,
            count: preparedTasks.length,
            finalize: (slice, usedBatchRunner) => {
                const verified = finalizeLayer(slice, usedBatchRunner);
                deferredRef.verifiedOutcome = verified.outcome;
                return verified;
            }
        });
        return Object.freeze({ outcome: freezeData(structuredClone(input.expectedDerivation)), deferredRef });
    }

    if (useCrossLevelBatch) {
        const totalTasks = ctx.deferredCropTasks;
        let allOutcomes = [];
        let usedBatchRunner = false;
        if (totalTasks.length > 1) {
            const batchProgramPath = path.join(root, 'scripts', BATCH_CROP_PROGRAM);
            ctx.allPins.push({ filename: batchProgramPath, sha256: regular(batchProgramPath).sha256 });
            allOutcomes = runGeometryBatch(totalTasks, liveImplementation.geometrySha256);
            const allHandles = [...ctx.sourceHandles.values()];
            if (allHandles.length) pdfApi.assertVerifiedPublicationReaderPdfSourcesUnchanged(allHandles);
            usedBatchRunner = true;
        } else if (totalTasks.length === 1) {
            const entry = totalTasks[0];
            try { allOutcomes = [{ derived: runGeometry(entry.source, entry.paper, entry.figure, entry.attested, entry.completePage) }]; }
            catch (error) {
                if (error.code !== 'CROP_UNSUPPORTED_GEOMETRY') throw error;
                allOutcomes = [{ error }];
            }
        }
        for (const layer of ctx.deferredLayers) {
            layer.finalize(allOutcomes.slice(layer.offset, layer.offset + layer.count), usedBatchRunner);
        }
        return finalizeLayer(allOutcomes.slice(taskOffset, taskOffset + preparedTasks.length), usedBatchRunner);
    }

    const immediateOutcomes = preparedTasks.map(entry => {
        try { return { derived: runGeometry(entry.source, entry.paper, entry.figure, entry.attested, entry.completePage) }; }
        catch (error) {
            if (error.code !== 'CROP_UNSUPPORTED_GEOMETRY') throw error;
            return { error };
        }
    });
    return finalizeLayer(immediateOutcomes, false);
}
async function derivePublicationFigureCrops(input) {
    return require('./analysis-stop-control').withModelRequestsForbidden(() => operation(input, false));
}
async function replayPublicationFigureCrops(input) {
    return require('./analysis-stop-control').withModelRequestsForbidden(() => operation(input, true));
}
function replayPublicationFigureCropsForMaintenance(input, maintenanceHandle) {
    need(input && input.expectedDerivation && maintenanceHandle, '维护历史重放需要真实原派生及私有能力');
    return require('./analysis-stop-control').withModelRequestsForbidden(() => operation(input, true, maintenanceHandle));
}
function revalidatePublicationFigureCropsForMaintenance(input, maintenanceHandle) {
    need(input && input.expectedDerivation && maintenanceHandle, '显式当前来源重验需要真实历史能力');
    return require('./analysis-stop-control').withModelRequestsForbidden(() => operation(input, true, maintenanceHandle, true));
}
module.exports = { CONTRACT, validateNarrowTarget, replayMissingCacheWriteAllowed, derivePublicationFigureCrops, replayPublicationFigureCrops, replayPublicationFigureCropsForMaintenance,
    revalidatePublicationFigureCropsForMaintenance };
