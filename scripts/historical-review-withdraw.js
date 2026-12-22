#!/usr/bin/env node
'use strict';

// 撤回已耗尽、中断或放弃的历史拒稿恢复义务：归档旧证，回退到原暂存基线。
const { requireExternalRuntime } = require('./env-loader');

const parse = require('./lib/historical-review-withdrawal').parse;

async function main(argv) {
    requireExternalRuntime('historical-review-withdraw.js');
    const options = parse(argv);
    const result = await require('./lib/historical-review-withdrawal').run(options);
    console.log(JSON.stringify(result, null, 2));
    return result;
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(error => {
        const runner = require('./lib/historical-direct-rewrite-runner');
        console.error('[history-review-withdraw] ' + runner.safeErrorText(error));
        process.exitCode = 1;
    });
}

module.exports = { parse, main };
