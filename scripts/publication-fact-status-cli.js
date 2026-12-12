'use strict';
if (require.main === module) require('./env-loader').requireExternalRuntime('publication-fact-status-cli.js');
if (require.main === module) {
    const fs = require('node:fs');
    const { factStatus } = require('./lib/publication-fact-status');
    const { runDir, papers, date } = JSON.parse(fs.readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(papers.map(paper => factStatus(runDir, paper, date))));
}
