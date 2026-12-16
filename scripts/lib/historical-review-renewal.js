'use strict';

// 为“已派发但无可验证结果”的历史拒稿恢复义务开立新的付费派发轮。
// 只读取证据：原派发必须缺少任何已完成响应或已采纳候选，旧派发、旧义务和
// 旧费用记录原样归档；不得用它掩盖已完成却被丢弃的响应。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { strictJson } = require('./strict-json');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function collectUsageEvidence({ usageDir, dispatchId, earliestIso }) {
    if (typeof usageDir !== 'string' || !path.isAbsolute(usageDir)) throw new Error('usageDir 必须是绝对路径');
    if (typeof dispatchId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(dispatchId)) {
        throw new Error('dispatchId 不合法');
    }
    const earliest = earliestIso.slice(0, 10);
    const events = [];
    const blocked = [];
    if (!fs.existsSync(usageDir)) return { events, blocked, scannedDays: [] };
    const days = fs.readdirSync(usageDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name) && entry.name >= earliest)
        .map(entry => entry.name).sort();
    for (const day of days) {
        const directory = path.join(usageDir, day);
        for (const name of fs.readdirSync(directory)) {
            if (!name.endsWith('.json')) continue;
            const filename = path.join(directory, name);
            let bytes; let record;
            try { bytes = fs.readFileSync(filename); record = strictJson(bytes, filename); }
            catch { continue; }
            if (!record || record.runId !== dispatchId) continue;
            const summary = {
                relativePath: `${day}/${name}`, fileSha256: sha(bytes), eventId: record.eventId,
                kind: record.kind, outcome: record.outcome ?? null, errorCode: record.errorCode ?? null,
                statusCode: record.statusCode ?? null, at: record.at ?? null, stage: record.stage ?? null,
                logicalRequestId: record.logicalRequestId ?? null
            };
            events.push(summary);
            if (record.kind === 'request' && record.outcome === 'completed') {
                blocked.push({ eventId: record.eventId, reason: '旧派发已有 completed 模型响应，须沿原派发创建候选并恢复，不能另开新轮' });
            }
            if (record.kind === 'disposition' && record.disposition === 'accepted') {
                blocked.push({ eventId: record.eventId, reason: '旧派发响应已被采纳，须按采纳证据恢复，不能另开新轮' });
            }
        }
    }
    events.sort((left, right) => String(left.at).localeCompare(String(right.at)) || String(left.eventId).localeCompare(String(right.eventId)));
    return { events, blocked, scannedDays: days };
}

function renewalArchivePayload(evidence) {
    return {
        contract: 'historical-review-renewal-evidence-v1',
        ...evidence
    };
}

module.exports = { collectUsageEvidence, renewalArchivePayload };
