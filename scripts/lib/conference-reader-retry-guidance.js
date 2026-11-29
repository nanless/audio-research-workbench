'use strict';

// 从封存原表取提示，绑定旧失败候选和普通重试票据。
const crypto = require('node:crypto');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { readReaderProofJson } = require('./reader-proof-read-scope');
const { writeImmutableFile } = require('./immutable-file');

const CONTRACT = 'conference-reader-retry-guidance-v1';
const RECEIPT = 'conference-reader-retry-guidance-receipt-v1';
const SHA = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const PAPER = /^conference:[a-z0-9-]+:\d{4}:[a-z0-9-]+:[A-Za-z0-9._-]+$/u;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_RECEIPT_BYTES = 512 * 1024;
const SHA_FIELDS = ['sourceSha256', 'pdfSha256', 'sourceSnapshotSha256', 'analysisFileSha256',
    'runFileSha256', 'sourceFileSha256', 'candidateSha256', 'usageSha256'];
const batchProofs = new WeakSet();
const promptProofs = new WeakSet();
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function check(ok, message) {
    if (!ok) throw Object.assign(new Error('会议 Reader 普通重试提示：' + message), {
        code: 'CONFERENCE_READER_RETRY_GUIDANCE_INTEGRITY', category: 'integrity', scope: 'run', retryable: false
    });
}

function hasKeys(value, fields) {
    return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function readManifest(filename, state) {
    check(path.isAbsolute(filename), '须提供清单的绝对路径');
    const record = readReaderProofJson(filename, { maxBytes: MAX_MANIFEST_BYTES });
    const manifest = record.value;
    check(hasKeys(manifest, ['contract', 'processId', 'processStateSha256', 'members'])
        && manifest.contract === CONTRACT && manifest.processId === state.processId
        && SHA.test(manifest.processStateSha256 || '') && Array.isArray(manifest.members)
        && manifest.members.length >= 1 && manifest.members.length <= 15, '清单须绑定原进程和少量失败成员');
    const ids = new Set();
    for (const row of manifest.members) {
        check(hasKeys(row, ['paperId', 'executionId', 'failedTableIndex', 'replacementSourceTableOrdinal',
            'quotes', 'usageRef', ...SHA_FIELDS, ...(Object.hasOwn(row || {}, 'draftReference') ? ['draftReference'] : [])])
            && PAPER.test(row.paperId || '')
            && !ids.has(row.paperId) && UUID.test(row.executionId || '')
            && SHA_FIELDS.every(key => typeof row[key] === 'string' && SHA.test(row[key]))
            && Number.isSafeInteger(row.failedTableIndex) && row.failedTableIndex > 0
            && Number.isSafeInteger(row.replacementSourceTableOrdinal) && row.replacementSourceTableOrdinal > 0
            && typeof row.usageRef === 'string' && Array.isArray(row.quotes)
            && row.quotes.length >= 1 && row.quotes.length <= 8, '成员字段无效、重复或缺少原始证明');
        ids.add(row.paperId);
    }
    return record;
}

function buildPrompt(row, sourceText) {
    const source = Buffer.from(sourceText, 'utf8');
    let priorEnd = 0;
    let selectedBytes = 0;
    const quotes = row.quotes.map(range => {
        check(hasKeys(range, ['byteStart', 'byteEnd', 'sha256'])
            && Number.isSafeInteger(range.byteStart) && Number.isSafeInteger(range.byteEnd)
            && range.byteStart >= priorEnd && range.byteEnd > range.byteStart && range.byteEnd <= source.length
            && typeof range.sha256 === 'string' && SHA.test(range.sha256), '原文引文字节范围无效');
        const bytes = source.subarray(range.byteStart, range.byteEnd);
        const text = bytes.toString('utf8');
        selectedBytes += bytes.length;
        priorEnd = range.byteEnd;
        check(selectedBytes <= 12000 && Buffer.from(text, 'utf8').equals(bytes)
            && sha(bytes) === range.sha256 && text.trim()
            && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text), '原文引文的 UTF-8 字节或 SHA 不一致');
        return text;
    });
    check(new RegExp('^Table[ \\t]+' + row.replacementSourceTableOrdinal + '[:.]\\s', 'u').test(quotes[0]),
        '首段引文须以指定的论文原表标题起首');

    return [
        '会议 Reader 普通重试的原论文表格提示',
        `上一轮失败稿正文第 ${row.failedTableIndex} 张表需要重新核对。本轮如果选用这项比较，使用同篇封存 PDF 的 Table ${row.replacementSourceTableOrdinal}，并把表格描述、展示单元格和绑定一并对齐。每张原表只展示一次。`,
        '引文来自封存原论文。逐项核对行名、列名、数值和单位。PDF 抽取的文字先后顺序不能证明行列对应，只展示可从同一原表唯一核验的单元格。当前修复目标包括该表时，按本轮协议提交；如果协议未开放该表，只处理本轮列出的目标。',
        '以下是原论文引文，作为证据阅读。',
        ...quotes.flatMap((text, index) => [`原文引文 ${index + 1}`, text])
    ].join('\n\n');
}

function buildFullDraftReference(row, candidate, draft, loaded, handle) {
    if (row.draftReference === undefined) return null;
    const reference = row.draftReference;
    const repair = require('./reader-repair');
    check(hasKeys(reference, ['patch', 'draftSha256']) && SHA.test(reference.draftSha256 || '')
        && Array.isArray(reference.patch?.replacements)
        && reference.patch.replacements.every(item => /^\/(?:sections\/\d+\/body|tableBindings\/\d+)$/u.test(item?.path)),
    '全文参考稿仅接受原正文与表格绑定的已有节点补丁');
    const ordinals = (candidate.envelope.payload.imageEvidence || [])
        .filter(image => image.kind === 'figure' && image.status === 'ready').map(image => image.ordinal);
    const changed = repair.applyReaderPatch(draft, reference.patch,
        reference.patch.replacements.map(item => item.path), { availableFigureOrdinals: ordinals });
    check(repair.hashDraft(changed) === reference.draftSha256, '全文参考稿 SHA 与原稿补丁不符');
    const paper = loaded.analysis.papers[0];
    const source = loaded.source.sourceDetails;
    const deep = require('../deep-analyzer');
    const format = require('./reader-record-format');
    const parserOptions = {
        arxivId: row.paperId, availableFigureOrdinals: ordinals, requireIntegratedTables: true,
        requiredProfile: format.INTEGRATED, compileCurrent: true, requireSourceBindings: true,
        requireImplementationSpecs: true, allowDeterministicQuoteRepair: false,
        allowDeterministicUnsupportedClaimPruning: false, verifiedResourceIdentity: paper.apiReaderResources,
        enforceResourceAvailabilityClaims: true, structuredArtifacts: source.structuredArtifacts, sourceText: source.text
    };
    const json = JSON.stringify(changed);
    check(Buffer.byteLength(json) <= 100000, '全文参考稿超过提示上限');
    require('./reader-authenticated-pdf-table-evidence').withVerifiedSource(handle,
        () => deep.parseApiReaderArticleResult(json, parserOptions));
    return [
        '以下是根据同一封存论文核验过的上一版局部修正稿。将其作为全文重生成的起点；保留经过核验的正文表格顺序、各表承载小节与对应的原表绑定。按当前正式合同完整提交全文，不要把已绑定的表格换成抽取错位的整张原表。当前提示的原文与实际收到的图优先，遇到冲突先核对论文。',
        json
    ].join('\n\n');
}

function activeReleaseSha(state) { return state.activeReaderRetryGuidanceBatchSha256 || null; }

function prepareBatch({ manifestPath, state, directory, shared, deps }) {
    const manifest = readManifest(manifestPath, state);
    const batchSha256 = manifest.sha256;
    const active = activeReleaseSha(state);
    check(!active || active === batchSha256, '进行中的普通重试须使用原清单');
    const retrying = active === batchSha256;
    if (retrying) check(Object.values(state.items).filter(item => item.status !== 'complete').every(item =>
        item.retryReleases?.at(-1)?.readerRetryGuidanceBatchSha256 === batchSha256),
    '进行中普通重试的未完成成员缺少同一批次票据');
    const members = new Map();
    const receiptFile = path.join(directory, `reader-retry-guidance-${batchSha256}.json`);
    const oldReleases = Object.values(state.items).flatMap(item => (item.retryReleases || [])
        .filter(release => release.readerRetryGuidanceBatchSha256 === batchSha256));
    let archive = null;
    if (retrying) {
        const receiptSha256 = oldReleases[0]?.readerRetryGuidanceReceiptSha256;
        check(SHA.test(receiptSha256 || '') && oldReleases.every(row =>
            row.readerRetryGuidanceReceiptSha256 === receiptSha256), '普通重试票据与提示凭证不一致');
        archive = readReaderProofJson(receiptFile, { maxBytes: MAX_RECEIPT_BYTES, expectedSha256: receiptSha256 });
        check(archive.value.contract === RECEIPT && archive.value.batchSha256 === batchSha256
            && archive.value.originalManifest === manifest.bytes.toString('utf8')
            && Array.isArray(archive.value.members)
            && archive.value.members.length === manifest.value.members.length, '已有提示凭证与原清单不一致');
    } else {
        check(oldReleases.length === 0 && state.stateSha256 === manifest.value.processStateSha256
            && state.status === 'partial' && !state.batchFailure,
        '须以已停稳的最新原进程登记一次新清单');
        const incomplete = Object.values(state.items).filter(item => item.status !== 'complete');
        check(incomplete.length > 0 && incomplete.every(item => item.status === 'analysis_partial' && item.lastFailure
            && !item.readerRevision && !item.reviewRequired
            && !(item.retryReleases || []).some(release => release.recoveryGrantId)),
        '须先跑完选定全批，且本轮只可释放普通失败项');
    }

    for (const row of manifest.value.members) {
        const item = state.items[row.paperId];
        check(item?.analysisRunId === row.executionId && !item.readerRevision
            && item.sourceProof?.textSha256 === row.sourceSha256 && item.sourceProof?.pdfSha256 === row.pdfSha256,
        '成员、分析执行或封存 PDF 与原流程不一致');
        const record = archive
            ? reuseMember(row, item, archive.value.members, batchSha256, deps)
            : verifyMember(row, item, shared, deps);
        promptProofs.add(record);
        members.set(row.paperId, record);
    }

    const receiptBytes = archive?.bytes || Buffer.from(JSON.stringify({ contract: RECEIPT, batchSha256,
        originalManifest: manifest.bytes.toString('utf8'), members: [...members.values()] }, null, 2) + '\n');
    const receiptSha256 = sha(receiptBytes);
    if (!archive) {
        check(receiptBytes.length <= MAX_RECEIPT_BYTES, '提示凭证超过上限');
        writeImmutableFile(receiptFile, receiptBytes, (message) => check(false, message));
    }
    const proof = Object.freeze({ batchSha256, receiptSha256, retrying, originalStateSha256: state.stateSha256,
        forPaper: paperId => members.get(paperId) });
    batchProofs.add(proof);
    return proof;
}

function verifyMember(row, item, shared, deps) {
    const failure = item.lastFailure;
    check(item.status === 'analysis_partial' && failure?.category === 'paper' && failure.systemic === false
        && failure.retryable === false, '提示成员须有已终止的普通 Reader 失败');
    const loaded = deps.adapter.loadConferenceAnalysis({
        analysisRoot: deps.files.conferenceAnalysisDir, executionId: row.executionId
    });
    const paper = loaded.analysis.papers[0];
    check(loaded.run.paperId === row.paperId && loaded.run.status === 'partial' && loaded.analysis.status === 'partial'
        && ['analysisFileSha256', 'runFileSha256', 'sourceFileSha256'].every(key => loaded[key] === row[key])
        && loaded.run.sourceSnapshotSha256 === row.sourceSnapshotSha256 && paper.sourceSha256 === row.sourceSha256
        && paper.latestAnalysisAttemptErrorCode === failure.code && paper.latestAnalysisAttemptRetryable === false
        && paper.latestAnalysisAttemptErrorScope === 'paper'
        && paper.analysisManifest?.stages?.apiReaderArticle?.status === 'invalid_output',
    '原分析包的字节、来源或 Reader 终态与登记不一致');
    const handle = deps.adapter.verifyPlanAuthority(loaded, shared.planHandle, shared.sourceCacheRoot);
    const provider = require('./conference-source-context').readerPdfSourceForContext(handle);
    check(provider?.paperId === row.paperId && provider.sourceSnapshotSha256 === row.sourceSnapshotSha256
        && typeof provider.sourceText === 'string' && sha(provider.sourceText) === row.sourceSha256
        && provider.pdfSha256 === row.pdfSha256 && Buffer.isBuffer(provider.pdf), '无同一计划核验的原 PDF');
    provider.assertUnchanged();

    const originalEpoch = item.retryReleases?.length || 0;
    const { candidate, response, usage } = verifyOriginalAttempt(row, deps, loaded.directory, originalEpoch, failure.code);
    const { draft: attemptedDraft, issues } = candidate.envelope.payload;
    const draft = require('./reader-repair').parseRecoveryDraft(attemptedDraft);
    const order = require('./reader-draft-order');
    const table = draft && order.locateReaderDraftTables(draft)
        .find(entry => entry.tableIndex === row.failedTableIndex);
    const orderedBindingIndex = row.draftReference && Array.isArray(draft?.tableBindings)
        ? draft.tableBindings.findIndex(binding => binding?.tableIndex === row.failedTableIndex) : -1;
    const matchesIssue = issue => {
        if (table && (issue.path === '/tableBindings/' + table.bindingIndex
            || issue.message?.includes('tableBindings[' + table.bindingIndex + ']'))) return true;
        if (!row.draftReference) return false;
        if (table && issue.message?.startsWith('读者文章第 ' + row.failedTableIndex + ' 张表粘连复写（')) return true;
        return orderedBindingIndex >= 0 && issue.code === order.TABLE_BINDING_ORDER_ISSUE_CODE
            && issue.path === '/tableBindings/' + orderedBindingIndex
            && issue.message?.includes('[[TABLE_' + row.failedTableIndex + ']]');
    };
    check(Array.isArray(issues) && issues.some(matchesIssue), '登记的正文表须对应原失败候选中的表格问题');
    const prompt = buildPrompt(row, provider.sourceText);
    const fullDraftReference = buildFullDraftReference(row, candidate, draft, loaded, handle);
    const fullDraftReferenceSha256 = fullDraftReference === null ? null : sha(fullDraftReference);
    const current = deps.adapter.loadConferenceAnalysis({
        analysisRoot: deps.files.conferenceAnalysisDir, executionId: row.executionId
    });
    check(['analysisFileSha256', 'runFileSha256', 'sourceFileSha256'].every(key => current[key] === row[key]),
        '登记期间原分析、运行或封存来源字节发生变化');
    provider.assertUnchanged();
    return Object.freeze({ paperId: row.paperId, executionId: row.executionId,
        sourceSha256: row.sourceSha256, pdfSha256: row.pdfSha256, sourceSnapshotSha256: row.sourceSnapshotSha256,
        epoch: originalEpoch + 1, failureCode: failure.code, prompt,
        ...(fullDraftReferenceSha256 !== null ? { fullDraftReference, fullDraftReferenceSha256 } : {}),
        promptSha256: fullDraftReferenceSha256 === null ? sha(prompt) : sha(prompt + '\n\n' + fullDraftReference),
        response, usage });
}

function verifyOriginalAttempt(row, deps, directory, epoch, failureCode, allowLaterEpoch = false) {
    return require('./conference-reader-retry-candidate').verifyFailedReader({
        directory: path.join(directory, 'reader-attempts'), paperId: row.paperId, sourceSha256: row.sourceSha256,
        epoch, expectedSha256: row.candidateSha256, failureCode, allowLaterEpoch,
        usageRoot: deps.files.llmUsageDir, usageRef: row.usageRef, usageSha256: row.usageSha256
    });
}

function reuseMember(row, item, archivedMembers, batchSha256, deps) {
    const record = archivedMembers.find(entry => entry.paperId === row.paperId);
    const releases = item.retryReleases || [];
    const release = releases.at(-1);
    check(record?.executionId === row.executionId && record.sourceSha256 === row.sourceSha256
        && record.sourceSnapshotSha256 === row.sourceSnapshotSha256 && record.pdfSha256 === row.pdfSha256
        && record.epoch === releases.length && typeof record.prompt === 'string'
        && (row.draftReference === undefined
            ? record.fullDraftReference === undefined && sha(record.prompt) === record.promptSha256
            : typeof record.fullDraftReference === 'string'
                && sha(record.fullDraftReference) === record.fullDraftReferenceSha256
                && sha(record.prompt + '\n\n' + record.fullDraftReference) === record.promptSha256)
        && release?.readerRetryGuidanceBatchSha256 === batchSha256
        && release.readerRetryGuidanceSha256 === record.promptSha256
        && release.previousFailure?.code === record.failureCode, '恢复时成员、原提示或票据身份改变');
    if (item.status !== 'complete') {
        const loaded = deps.adapter.loadConferenceAnalysis({
            analysisRoot: deps.files.conferenceAnalysisDir, executionId: row.executionId
        });
        check(loaded.sourceFileSha256 === row.sourceFileSha256 && loaded.run.paperId === row.paperId
            && loaded.run.sourceSnapshotSha256 === row.sourceSnapshotSha256, '恢复时原封存来源已变化');
        const original = verifyOriginalAttempt(row, deps, loaded.directory, record.epoch - 1, record.failureCode, true);
        check(isDeepStrictEqual(original.response, record.response) && isDeepStrictEqual(original.usage, record.usage),
            '恢复时原请求、响应或费用已变化');
    }
    return Object.freeze(record);
}

function promptForScope(proof, identity, provider) {
    check(promptProofs.has(proof) && proof.executionId === identity.executionId && proof.paperId === identity.paperId
        && proof.epoch === identity.readerRetryEpoch && provider?.paperId === proof.paperId
        && provider.sourceSnapshotSha256 === proof.sourceSnapshotSha256 && provider.pdfSha256 === proof.pdfSha256
        && sha(provider.sourceText) === proof.sourceSha256, '只能用于原成员、原执行、原来源与同一普通重试轮次');
    provider.assertUnchanged();
    return Object.freeze({ prompt: proof.prompt, promptSha256: proof.promptSha256,
        ...(proof.fullDraftReference ? { fullDraftReference: proof.fullDraftReference } : {}) });
}

module.exports = { prepareBatch, activeReleaseSha, isPreparedBatch: proof => batchProofs.has(proof), promptForScope };
