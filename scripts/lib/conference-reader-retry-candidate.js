'use strict';

// 复核普通 Reader 原失败候选、末次响应及对应已记账请求。
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const repair = require('./reader-repair');
const { assertSafeDirectory } = require('./fresh-rewrite-run');
const { is: isReaderContentMode } = require('./reader-content-mode');
const { readReaderProofJson, withReaderProofReadScope } = require('./reader-proof-read-scope');
const { hasDiagnosticFormat, sameDiagnosticFormat } = require('./reader-diagnostic-format');
const { resolveUsageLedgerFile } = require('./llm-usage-ledger');
const { isUsageEventFormat } = require('./llm-usage-format');

const HEX_SHA = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const CANDIDATE_FILE = /^[a-f0-9]{64}\.json$/u;
const USAGE_PATH = /^(?:\d{4}-\d{2}-\d{2}\/)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/u;
const TERMINAL_CODES = new Set([
    'READER_REPAIR_NO_PROGRESS', 'READER_REPAIR_ATTEMPTS_EXHAUSTED', 'READER_FULL_ATTEMPTS_EXHAUSTED'
]);

function reject(message) {
    throw Object.assign(new Error('会议 Reader 重试原稿凭证不符：' + message), {
        code: 'CONFERENCE_READER_RETRY_CANDIDATE_PROOF', category: 'integrity', scope: 'paper', retryable: false
    });
}

function matchingCandidates(directory, { paperId, sourceSha256, epoch, allowLaterEpoch }) {
    assertSafeDirectory(directory);
    const files = fs.readdirSync(directory).filter(name => CANDIDATE_FILE.test(name)).sort();
    if (!files.length || files.length > 32) reject('缺少有界原失败候选');
    return files.map(name => {
        const file = path.join(directory, name);
        const candidate = repair.readFailedCandidateEnvelope(directory, null, file);
        const identity = candidate?.envelope.identity;
        const actualEpoch = identity?.conferenceReaderRetryEpoch ?? 0;
        if (!identity || identity.paperId !== paperId || identity.sourceSha256 !== sourceSha256
            || identity.freshAnalysis !== undefined || identity.conferenceReaderGrant !== undefined
            || !isReaderContentMode(identity, 'source-only')
            || !Number.isSafeInteger(actualEpoch) || actualEpoch < 0
            || (actualEpoch === 0 && identity.conferenceReaderRetryEpoch !== undefined)
            || (actualEpoch > epoch && !allowLaterEpoch)) reject('候选不是同源普通运行的原轮次');
        return { name, epoch: actualEpoch, candidate };
    });
}

function requireTerminalCandidate(candidate, failureCode) {
    const { identity, payload } = candidate.envelope;
    if (!repair.parseRecoveryDraft(payload.draft) || !payload.issues.length
        || payload.attempts < 2 || payload.fullAttempts < 1) reject('候选缺少原 Reader 停止证据');
    switch (failureCode) {
        case 'READER_REPAIR_NO_PROGRESS':
            if (payload.noProgress < 2 && !(payload.validationFailureStreak >= 2
                && payload.validationFailureSignature)) reject('候选缺少原停止修复的无进展证据');
            break;
        case 'READER_FULL_ATTEMPTS_EXHAUSTED':
            if (payload.fullAttempts !== 2) reject('候选缺少原全文预算耗尽证据');
            break;
        case 'READER_REPAIR_ATTEMPTS_EXHAUSTED':
            if (payload.attempts !== identity.maxAttempts) reject('候选缺少原修复预算耗尽证据');
            break;
    }
}

function terminalReaderResponse(directory, { envelope }) {
    const folder = assertSafeDirectory(path.join(directory, 'request-diagnostics'));
    const names = fs.readdirSync(folder).sort();
    if (names.length > 256) reject('候选原诊断超出范围');
    const matched = [];
    for (const name of names) {
        const id = name.slice(0, 36);
        if (!UUID.test(id) || name !== id + '.request.json') continue;
        const request = readReaderProofJson(path.join(folder, name));
        const r = request.value;
        if (!isDeepStrictEqual(r?.identity, envelope.identity) || r.contentAttempt !== envelope.payload.attempts) continue;

        // An image isolation attempt may record a request before a transport failure.
        // It cannot qualify as the completed response for this content attempt.
        let response;
        try { response = readReaderProofJson(path.join(folder, id + '.response.json')); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        const s = response.value;
        if (!hasDiagnosticFormat(r) || !s || !sameDiagnosticFormat(r, s) || r.id !== id || s.id !== id
            || typeof r.prompt !== 'string' || !Array.isArray(r.repairTargets)
            || r.promptSha256 !== repair.shaText(r.prompt) || r.draftSha256 !== repair.hashDraft(r.draft)
            || typeof s.rawResponse !== 'string' || !s.rawResponse
            || s.requestSha256 !== request.sha256 || s.outputTextSha256 !== repair.shaText(s.rawResponse)) reject('原末次请求和响应绑定不符');
        matched.push({
            proof: { id, requestSha256: request.sha256, responseSha256: response.sha256,
                outputTextSha256: s.outputTextSha256 },
            requestAt: Date.parse(r.at), responseAt: Date.parse(s.at)
        });
    }
    // The ordinary Reader stores request/response diagnostics for repair requests.
    // A full request with no preserved diagnostic cannot prove this link.
    if (matched.length !== 1) reject('需要唯一末次已保存 Reader 修复响应');
    return matched[0];
}

function verifyUsage({ usageRoot, usageRef, usageSha256 }, { identity, payload }, terminal) {
    assertSafeDirectory(usageRoot);
    const file = resolveUsageLedgerFile(usageRoot, usageRef);
    if (!file || file !== path.join(usageRoot, usageRef)) reject('原费用文件路径不符');
    const record = readReaderProofJson(file, { expectedSha256: usageSha256, maxBytes: 1024 * 1024 });
    const e = record.value;
    const { proof, requestAt, responseAt } = terminal;
    const at = Date.parse(e?.at);
    if (!isUsageEventFormat(e) || !UUID.test(e.eventId || '')
        || e.kind !== 'request' || e.workflow !== 'conference' || (e.runId ?? null) !== null || e.paperId !== identity.paperId
        || e.stage !== 'apiReaderRepair' || e.contentAttempt !== payload.attempts
        || e.outputTextSha256 !== proof.outputTextSha256 || e.model !== identity.model?.model
        || e.protocol !== identity.model?.protocol || !HEX_SHA.test(e.inputSha256 || '')
        || (e.unitId != null && e.unitId !== repair.shaText(proof.id))
        || e.outcome !== 'completed' || e.statusCode !== 200 || e.transportStarted !== true
        || ![at, requestAt, responseAt].every(Number.isFinite) || requestAt > at
        || requestAt > responseAt || Math.abs(responseAt - at) > 30000) reject('原费用与末次 Reader 响应不符');
    return { relativePath: usageRef, sha256: record.sha256, eventId: e.eventId, inputSha256: e.inputSha256 };
}

// allowLaterEpoch is only for evidence already pinned in an existing release.
function verifyFailedReader({ directory, paperId, sourceSha256, epoch, expectedSha256, failureCode,
    usageRoot, usageRef, usageSha256, allowLaterEpoch = false }) {
    if (typeof paperId !== 'string' || !paperId.startsWith('conference:')
        || ![sourceSha256, expectedSha256, usageSha256].every(value => typeof value === 'string' && HEX_SHA.test(value))
        || !Number.isSafeInteger(epoch) || epoch < 0 || !TERMINAL_CODES.has(failureCode)
        || typeof usageRef !== 'string' || !USAGE_PATH.test(usageRef) || typeof allowLaterEpoch !== 'boolean') reject('原失败候选或费用身份无效');

    return withReaderProofReadScope(() => {
        const scope = { paperId, sourceSha256, epoch, allowLaterEpoch };
        const original = matchingCandidates(directory, scope);
        const selected = original.filter(entry => entry.epoch === epoch);
        if (selected.length !== 1) reject('登记轮次需要唯一活跃失败候选');
        const { candidate } = selected[0];
        if (candidate.envelopeSha256 !== expectedSha256) reject('候选原 SHA 与声明不符');
        requireTerminalCandidate(candidate, failureCode);
        const terminal = terminalReaderResponse(directory, candidate);
        const usageInput = { usageRoot, usageRef, usageSha256 };
        const usage = verifyUsage(usageInput, candidate.envelope, terminal);

        const summary = entries => entries.map(({ name, candidate: record }) => [name, record.envelopeSha256]);
        if (!isDeepStrictEqual(summary(original), summary(matchingCandidates(directory, scope)))
            || !isDeepStrictEqual(terminal, terminalReaderResponse(directory, candidate))
            || !isDeepStrictEqual(usage, verifyUsage(usageInput, candidate.envelope, terminal))) reject('核对期间原失败材料变化');
        return { candidate, response: terminal.proof, usage };
    });
}

module.exports = { verifyFailedReader };
