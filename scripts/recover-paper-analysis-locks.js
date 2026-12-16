#!/usr/bin/env node
'use strict';

// 只回收本机已退出进程留下的规范论文分析锁（.analysis-runs/<id>.lock）。
// 使用操作者确认死进程策略；锁不完整、跨主机、持有进程仍存活或无法确认时保持原样。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Config = require('./config.js');
const engine = require('./analysis-engine.js');
const { requireExternalRuntime } = require('./env-loader.js');

function pidIsDead(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; return false; }
}

function paperLockDirectory(paperId) {
    if (!/^arxiv:\d{4}\.\d{4,5}$/.test(paperId)) throw new Error('论文编号必须是规范 arXiv ID');
    return path.join(path.resolve(__dirname, '..'), 'data', 'current', '.analysis-runs', paperId.slice(6));
}

function recoverPaperLocks({ paperIds = null } = {}, options = {}) {
    const lockEngine = options.engine || engine;
    const currentHost = options.hostname || os.hostname();
    const isDead = options.pidIsDead || pidIsDead;
    const directory = path.join(path.resolve(__dirname, '..'), 'data', 'current', '.analysis-runs');
    const ids = paperIds || (fs.existsSync(directory)
        ? fs.readdirSync(directory).filter(name => name.endsWith('.lock')).map(name => 'arxiv:' + name.slice(0, -5))
        : []);
    const recoveryPolicy = lockEngine.OPERATOR_CONFIRMED_DEAD_OPERATION_LOCK_RECOVERY;
    const recovered = []; const skipped = [];
    for (const paperId of ids) {
        const lock = path.join(directory, paperId.slice(6));
        const snapshot = lockEngine.inspectFileLockState(lock, { recoveryPolicy });
        if (!snapshot.exists) continue;
        const owner = snapshot.owner;
        if (!snapshot.reclaimable || snapshot.active || !owner || typeof owner !== 'object'
            || owner.hostname !== currentHost || !Number.isInteger(owner.pid) || owner.pid <= 0
            || !isDead(owner.pid)) {
            skipped.push({ paperId, reason: '锁文件不完整，或持有进程仍活着、位于其他主机或无法确认已退出' });
            continue;
        }
        lockEngine.withFileLockSync(lock, () => {}, { recoveryPolicy });
        recovered.push({ paperId, pid: owner.pid, host: owner.hostname });
    }
    return { recovered, skipped };
}

function main(argv = process.argv.slice(2)) {
    requireExternalRuntime('recover-paper-analysis-locks.js');
    let paperIds = null;
    if (argv.length) {
        if (argv.length !== 2 || argv[0] !== '--paper-ids' || !argv[1]) throw new Error('用法：npm run history:recover-locks [-- --paper-ids arxiv:2611.33059,...]');
        paperIds = argv[1].split(',').map(value => value.trim());
        if (!paperIds.length || paperIds.some(value => !/^arxiv:\d{4}\.\d{4,5}$/.test(value))) throw new Error('论文编号必须是规范 arXiv ID');
    }
    const result = recoverPaperLocks({ paperIds });
    console.log(JSON.stringify(result));
    return result;
}

if (require.main === module) {
    try { main(); } catch (error) { console.error('[recover-paper-analysis-locks] ' + error.message); process.exitCode = 1; }
}

module.exports = { recoverPaperLocks, paperLockDirectory, pidIsDead };
