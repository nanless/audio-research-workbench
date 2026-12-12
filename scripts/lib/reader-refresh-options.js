'use strict';

const MAX_REFRESH_CONCURRENCY = 60;

function parseRefreshOptions(args, defaults = {}) {
    const options = {
        authorsOnly: false,
        scoringAndReader: false,
        figuresOnly: false,
        surfaceBindingsOnly: false,
        reviewFeedback: '',
        reviewFeedbackFile: '',
        reviewFeedbackById: null,
        factFeedbackFiles: [],
        naturalResourceProse: false,
        all: false,
        date: null,
        concurrency: defaults.apiReaderConcurrency ?? 5,
        maxRounds: defaults.batchMaxRounds ?? 3,
        ids: []
    };
    const seenFlags = new Set();
    const repeatableFlags = new Set(['--fact-feedback-file']);
    for (let index = 0; index < args.length; index++) {
        const value = args[index];
        if (value.startsWith('--') && !repeatableFlags.has(value)) {
            if (seenFlags.has(value)) throw new Error(`参数 ${value} 不能重复使用。`);
            seenFlags.add(value);
        }
        if (value === '--authors-only') options.authorsOnly = true;
        else if (value === '--scoring-and-reader') options.scoringAndReader = true;
        else if (value === '--figures-only') options.figuresOnly = true;
        else if (value === '--surface-bindings-only') options.surfaceBindingsOnly = true;
        else if (value === '--natural-resource-prose') options.naturalResourceProse = true;
        else if (value === '--all') options.all = true;
        else if (value === '--date' || value === '--concurrency' || value === '--rounds' || value === '--feedback' || value === '--feedback-file' || value === '--fact-feedback-file') {
            const next = args[index + 1];
            if (!next || next.startsWith('--')) throw new Error(`参数 ${value} 缺少对应的值。`);
            index += 1;
            if (value === '--date') options.date = next;
            else if (value === '--feedback') options.reviewFeedback = next.trim();
            else if (value === '--feedback-file') options.reviewFeedbackFile = next;
            else if (value === '--fact-feedback-file') options.factFeedbackFiles.push(next);
            else {
                if (!/^\d+$/.test(next)) throw new Error(`${value} 的值必须是整数。`);
                options[value === '--rounds' ? 'maxRounds' : 'concurrency'] = Number.parseInt(next, 10);
            }
        } else if (value.startsWith('--')) {
            throw new Error(`无法识别参数 ${value}。`);
        } else {
            options.ids.push(value);
        }
    }
    if ([options.authorsOnly, options.scoringAndReader, options.figuresOnly,
        options.surfaceBindingsOnly]
        .filter(Boolean).length > 1) {
        throw new Error('同一次刷新只能选择一种模式。');
    }
    if (!Number.isInteger(options.concurrency)
        || options.concurrency < 1 || options.concurrency > MAX_REFRESH_CONCURRENCY) {
        throw new Error(`--concurrency 的值必须是 1-${MAX_REFRESH_CONCURRENCY} 之间的整数。`);
    }
    if (!Number.isInteger(options.maxRounds) || options.maxRounds < 1 || options.maxRounds > 10) {
        throw new Error('--rounds 的值必须是 1-10 之间的整数。');
    }
    if (options.all) {
        if (options.ids.length > 0) throw new Error('--all 不能与指定的论文 ID 同时使用。');
        const dateMatch = String(options.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        const validDate = dateMatch && (() => {
            const year = Number(dateMatch[1]);
            const month = Number(dateMatch[2]);
            const day = Number(dateMatch[3]);
            const parsed = new Date(Date.UTC(year, month - 1, day));
            return parsed.getUTCFullYear() === year
                && parsed.getUTCMonth() === month - 1
                && parsed.getUTCDate() === day;
        })();
        if (!validDate) {
            throw new Error('使用 --all 时，必须同时提供有效的日期：--date YYYY-MM-DD'
                + `（收到 --date ${String(options.date || '(空)')}）。`);
        }
    } else if (options.date) {
        throw new Error(`--date 只能与 --all 一起做整批刷新；按论文 ID 刷新不需要 --date（收到 --date ${options.date}`
            + (options.ids.length ? ` 和 ${options.ids.length} 个论文 ID：${options.ids.join(', ')}` : '')
            + '）。');
    }
    if (!options.all && options.ids.length === 0) {
        throw new Error('请指定论文 ID，或使用 --all --date YYYY-MM-DD 刷新整个批次。');
    }
    if (options.reviewFeedback) {
        if (options.all || options.ids.length !== 1) {
            throw new Error('使用 --feedback 时，只能指定一个论文 ID。');
        }
        if (options.authorsOnly || options.figuresOnly || options.surfaceBindingsOnly) {
            throw new Error('--feedback 只能用于刷新完整读者文章，或同时重新审查评分并刷新文章。');
        }
        if (options.reviewFeedback.length > 4000) {
            throw new Error('--feedback 的内容不能超过 4000 个字符。');
        }
    }
    if (options.reviewFeedbackFile) {
        if (options.reviewFeedback || options.all || options.authorsOnly || options.figuresOnly || options.surfaceBindingsOnly) {
            throw new Error('--feedback-file 必须与明确论文 ID 和完整读者文章刷新一起使用，不能混用其他反馈或局部模式。');
        }
    }
    return options;
}

module.exports = { parseRefreshOptions, MAX_REFRESH_CONCURRENCY };
