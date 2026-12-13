#!/usr/bin/env node
'use strict';
const { requireExternalRuntime } = require('./env-loader.js');
requireExternalRuntime('llm-usage-report');
const fs = require('node:fs');
const path = require('node:path');
const Config = require('./config.js');
const { summarizeLlmUsage, usagePaperKey, isUsageEventFormat } = require('./lib/llm-usage.js');

function adjacentDateWindow(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const ms = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
    const fmt = deltaDays => new Date(ms + deltaDays * 86400_000).toISOString().slice(0, 10);
    return new Set([fmt(-1), date, fmt(1)]);
}

function readDailyIndexEvents(dailyDir, dates, targetDate) {
    if (!dailyDir) return null;
    let root;
    try {
        root = fs.lstatSync(dailyDir);
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
    if (!root.isDirectory() || root.isSymbolicLink()) {
        throw new Error('用量日索引目录必须是真实目录，不能是符号链接');
    }
    const events = [];
    let foundTargetFile = false;
    for (const date of [...dates].sort()) {
        const file = path.join(dailyDir, `${date}.jsonl`);
        let fd;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || (process.platform !== 'win32' && stat.nlink !== 1) || stat.size > 256 * 1024 * 1024) {
                throw new Error(`用量日索引文件不安全或过大: ${file}`);
            }
            if (date === targetDate) foundTargetFile = true;
            const raw = fs.readFileSync(fd, 'utf8');
            for (const line of raw.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                const value = JSON.parse(trimmed);
                if (!isUsageEventFormat(value) || !['request', 'request_started', 'disposition'].includes(value.kind)) {
                    throw new Error('用量日索引包含非法事件记录');
                }
                events.push(value);
            }
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw error;
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    }
    // 必须确认目标日期 <D>.jsonl 本身存在才采用快速索引；若仅邻日存在而 <D>.jsonl 缺失，必须回退扫描完整用量目录，绝不静默报 0。
    return foundTargetFile ? events : null;
}

function readUsageEvents(directory, options = {}) {
    if (!fs.existsSync(directory)) return [];
    const root = fs.lstatSync(directory);
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('用量事件目录必须是真实目录，不能是符号链接');
    const dateWindow = options.date ? adjacentDateWindow(options.date) : null;
    if (options.fast && dateWindow) {
        const resolvedDir = path.resolve(directory);
        const dailyDir = options.dailyIndexDir
            || (resolvedDir === path.resolve(Config.FILES.llmUsageDir)
                ? Config.FILES.llmUsageDailyDir
                : path.join(path.dirname(resolvedDir), `${path.basename(resolvedDir)}-daily`));
        const indexed = readDailyIndexEvents(dailyDir, dateWindow, options.date);
        if (indexed !== null) return indexed;
    }
    const events = [];
    const readDirJsonFiles = (dirPath) => {
        for (const name of fs.readdirSync(dirPath).sort()) {
            if (!name.endsWith('.json')) continue;
            const file = path.join(dirPath, name);
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768) throw new Error('用量事件必须是普通文件，不能是符号链接或超过 32 KiB');
            const value = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!isUsageEventFormat(value) || !['request', 'request_started', 'disposition'].includes(value.kind)) throw new Error('用量事件格式不对：格式声明或 kind 不属于已登记的用量记录');
            events.push(value);
        }
    };
    readDirJsonFiles(directory);
    for (const entry of fs.readdirSync(directory).sort()) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry)) continue;
        // 按北京日期分片时，指定 --date 仅需扫描 [D-1, D, D+1] 子目录（含跨午夜请求配对），跳过无关历史日期分片。
        if (dateWindow && !dateWindow.has(entry)) continue;
        const sub = path.join(directory, entry);
        const subStat = fs.lstatSync(sub);
        if (!subStat.isDirectory() || subStat.isSymbolicLink()) throw new Error('用量日期子目录必须是真实目录，不能是符号链接');
        readDirJsonFiles(sub);
    }
    return events;
}

function main(args = process.argv.slice(2)) {
    const options = {};
    let fast = false;
    for (let i = 0; i < args.length; ) {
        const name = args[i];
        if (name === '--fast') {
            if (fast) throw new Error('用法：usage:report [--paper ID] [--stage NAME] [--date YYYY-MM-DD] [--run UUID] [--dir DIR] [--fast]');
            fast = true;
            i += 1;
            continue;
        }
        if (!['--dir', '--paper', '--stage', '--date', '--run'].includes(name) || !args[i + 1]
            || args[i + 1].startsWith('--') || options[name]) throw new Error('用法：usage:report [--paper ID] [--stage NAME] [--date YYYY-MM-DD] [--run UUID] [--dir DIR] [--fast]');
        options[name] = args[i + 1];
        i += 2;
    }
    if (options['--paper'] && !usagePaperKey(options['--paper'])) throw new Error('论文 ID 不合法：请使用 arXiv ID 或完整会议论文 ID');
    if (options['--run'] && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(options['--run'])) throw new Error('运行 ID 必须是规范 UUID v4');
    if (options['--date']) {
        const date = options['--date'];
        const parsed = new Date(`${date}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime())
            || parsed.toISOString().slice(0, 10) !== date) throw new Error('日期必须是有效的 YYYY-MM-DD 日历日期');
    }
    const allEvents = readUsageEvents(path.resolve(options['--dir'] || Config.FILES.llmUsageDir), {
        date: options['--date'] || null,
        fast
    });
    const events = allEvents.filter(event => {
        if (options['--run'] && event.runId !== options['--run']) return false;
        if (options['--paper'] && usagePaperKey(event.paperId) !== usagePaperKey(options['--paper'])) return false;
        if (options['--stage'] && event.stage !== options['--stage']) return false;
        if (options['--date']) {
            const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(event.at));
            const date = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
            if (date !== options['--date']) return false;
        }
        return true;
    });
    const result = summarizeLlmUsage(events, { pairingEvents: allEvents });
    console.log(JSON.stringify(result, null, 2));
    return result;
}

if (require.main === module) {
    try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { main, readUsageEvents };
