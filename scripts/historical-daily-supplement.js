#!/usr/bin/env node
'use strict';

// 为冻结日更清单中遗漏的工作台单篇建立独立增补计划。

const path = require('node:path');
const { requireExternalRuntime } = require('./env-loader');
const usage = '--dry-run|--apply --inventory ABS --receipt ABS --catalog ABS --plan ABS --projection ABS --blog-root ABS --paper-ids ID[,ID...]';
function parseArgs(argv) {
    const [mode, ...args] = argv;
    const flags = ['inventory', 'receipt', 'catalog', 'plan', 'projection', 'blog-root', 'paper-ids'];
    const options = { apply: mode === '--apply' };
    if (!['--apply', '--dry-run'].includes(mode) || args.length !== flags.length * 2) throw new Error(usage);
    for (let i = 0; i < args.length; i += 2) {
        const key = args[i].slice(2), value = args[i + 1];
        if (!args[i].startsWith('--') || !flags.includes(key) || Object.hasOwn(options, key)
            || !value || (key !== 'paper-ids' && (!path.isAbsolute(value) || path.resolve(value) !== value))) {
            throw new Error(usage);
        }
        options[key] = value;
    }
    const ids = options['paper-ids'].split(',');
    if (ids.some(id => !/^arxiv:\d{4}\.\d{4,5}$/u.test(id)) || new Set(ids).size !== ids.length) throw new Error(usage);
    return { ...options, blogRoot: options['blog-root'], paperIds: ids.sort() };
}
function main(argv = process.argv.slice(2)) {
    requireExternalRuntime('historical-daily-supplement.js');
    const options = parseArgs(argv);
    const config = require('./config.js');
    if (options.apply && options.blogRoot !== config.PUBLISH_CONFIG.blogRepo) {
        throw new Error('保存增补计划时必须使用项目配置的门户真实路径');
    }
    return require('./lib/historical-daily-supplement').prepare(options, config.FILES);
}
if (require.main === module) {
    try { console.log(JSON.stringify(main())); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { parseArgs, main };
