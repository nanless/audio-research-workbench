'use strict';

// generation 目录不是来源凭证。只信任配置目录中的独立会议记录，绝不从待证文件生成凭证。
const fs = require('node:fs');
const path = require('node:path');
const ledger = require('./conference-source-ledger');

function reject(message, cause) { throw new Error('历史会议来源台账拒绝：' + message, { cause }); }

function trustedDirectory(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) reject('会议证明目录不安全');
    try {
        if (fs.realpathSync(dir) === dir && fs.lstatSync(dir).isDirectory()) return dir;
    } catch (error) {
        reject(`无法核验会议证明目录 ${dir}（${error.code || '读取失败'}）`, error);
    }
    reject('会议证明目录不安全');
}

function loadAuthority(root, conferenceId) {
    const files = require('../config').FILES;
    const generation = /^generation-([a-f0-9]{64})$/.exec(path.basename(root))?.[1];
    // 先拒绝范围外路径，干净检出无需预建运行目录。范围内仍须核验真实目录。
    if (!generation || path.dirname(root) !== files.conferenceSourceCacheDir) {
        reject('来源目录不属于已登记的会议 generation');
    }
    trustedDirectory(files.conferenceSourceCacheDir);
    const ledgerRoot = trustedDirectory(files.conferenceSourceLedgerDir);
    const suffix = '-' + generation.slice(0, 12) + '-ledger.json';
    const matches = fs.readdirSync(ledgerRoot).filter(name => name.startsWith(conferenceId + '-')
        && name.endsWith(suffix)
        && /^[a-f0-9]{16}$/.test(name.slice(conferenceId.length + 1, -suffix.length)));
    if (matches.length !== 1) reject('无法唯一定位当前会议和代次的原始台账');
    const name = matches[0], stem = name.slice(0, -'-ledger.json'.length);
    const handle = ledger.loadLedgerHandle(path.join(ledgerRoot, name));
    const loaded = ledger.ledgerHandleReadOnlyView(handle);
    const original = ledger.readRegularJson(path.join(ledgerRoot, stem + '-ledger.import-receipt.json'));
    const receipt = require('./conference-importer').normalizeImportReceipt(original.value);
    const plan = require('./conference-plan').normalizeSecureReceipt(ledger.readRegularJson(
        path.join(trustedDirectory(files.conferenceRunsDir), stem + '-run.plan-receipt.json')).value);
    if (receipt.ledger.name !== name || loaded.ledgerSha256 !== receipt.ledger.sha256
        || loaded.ledger.memberSetSha256 !== receipt.ledger.memberSetSha256
        || receipt.counts.blocked || receipt.counts.verified !== loaded.ledger.members.length
        || receipt.counts.imported !== loaded.ledger.members.length
        || plan.import.receiptFileSha256 !== original.sha256 || plan.import.receiptSha256 !== receipt.receiptSha256
        || ledger.stableHash(plan.ledger) !== ledger.stableHash(receipt.ledger)
        || plan.filter.selectionReceiptSha256 !== receipt.selectionReceiptSha256
        || stem !== [conferenceId, receipt.selectionReceiptSha256.slice(0, 16), generation.slice(0, 12)].join('-')) {
        reject('会议计划、导入凭证与台账不一致');
    }

    // 文件名只含前 12 位。按原进程的完整来源指纹核对，不能借用迁移后的执行指纹。
    const processRoot = trustedDirectory(files.conferenceProcessDir);
    const states = [];
    for (const id of fs.readdirSync(processRoot)) {
        if (!/^[a-f0-9-]{36}$/.test(id)) continue;
        const filename = path.join(processRoot, id, 'state.json');
        if (!fs.existsSync(filename)) continue;
        trustedDirectory(path.dirname(filename));
        const state = ledger.readRegularJson(filename).value;
        if (state.authority?.conferenceId !== conferenceId
            || state.authority.selectionReceiptSha256 !== receipt.selectionReceiptSha256
            || (state.sourceImplementationSha256 || state.authority.implementationSha256) !== generation) continue;
        require('./conference-process').assertState(state);
        if (id !== state.processId || state.authority.selectedMemberSetSha256 !== receipt.selectedMemberSetSha256) {
            reject('会议进程身份不一致');
        }
        states.push(state);
    }
    if (states.length !== 1) reject('缺少唯一的完整来源代次证明');
    const state = states[0];
    if (plan.members.length !== loaded.ledger.members.length) reject('会议计划成员数不符');
    for (const { paperId, sourceIdentity } of plan.members) {
        const member = ledger.ledgerHandleReadOnlyMember(handle, sourceIdentity);
        const item = state.items[paperId];
        if (!member || member.status.state !== 'verified' || item?.paperId !== paperId
            || item.sourceIdentity !== sourceIdentity || item.sourceProof?.pdfSha256 !== member.pdfSha256) {
            reject('会议进程和成员证据不一致');
        }
    }
    return handle;
}

module.exports = { loadAuthority };
