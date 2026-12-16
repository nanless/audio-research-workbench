'use strict';

// 检查、登记或修订历史页面审查退回的已签 arXiv 解读。
const path = require('node:path');
const { requireExternalRuntime } = require('./env-loader');
const usage = 'history:review:recover -- inspect|preview|prepare|apply|batch|residual-preview|residual-prepare|residual-apply --publication-id UUID --plan ABS --registry-file ABS --generation N [--routing ABS] [--manifest ABS --paper-id arxiv:... 或 --concurrency 1..8] [--residual-file ABS]';
function parse(argv) {
    const [mode,...args]=argv;
    const keys = { '--publication-id':'publicationId','--plan':'planFile','--registry-file':'registryFile','--generation':'generation' };
    if (['preview','prepare','apply','batch'].includes(mode)) keys['--routing']='routingFile';
    if (mode==='batch') Object.assign(keys,{'--manifest':'manifestFile','--concurrency':'concurrency'});
    const residual=['residual-preview','residual-prepare','residual-apply'].includes(mode);
    if(residual) Object.assign(keys,{'--routing':'routingFile','--manifest':'manifestFile'});
    if(mode==='residual-apply') keys['--residual-file']='residualFile';
    if (mode==='apply') Object.assign(keys,{'--manifest':'manifestFile','--paper-id':'paperId'});
    if ((!residual && !['inspect','preview','prepare','apply','batch'].includes(mode))||args.length!==2*Object.keys(keys).length) throw new Error(usage);
    const out={mode};
    for(let n=0;n<args.length;n+=2){
        const key=keys[args[n]];
        if (!Object.hasOwn(keys,args[n])||Object.hasOwn(out,key)||!args[n+1]) throw new Error(usage);
        if (key.endsWith('File')&&!path.isAbsolute(args[n+1])) throw new Error(usage);
        out[key]=args[n+1];
    }
    if(!/^[1-9]\d{0,5}$/.test(out.generation)||mode==='apply'&&!/^arxiv:\d{4}\.\d{4,5}$/.test(out.paperId)) throw new Error(usage);
    if (mode==='batch') {
        if(!/^[1-8]$/.test(out.concurrency)) throw new Error(usage);
        out.concurrency=Number(out.concurrency);
    }
    out.generation=Number(out.generation);
    return out;
}
async function main(argv) {
    requireExternalRuntime('historical-review-recover.js');
    const result=await require('./lib/historical-review-recovery').recover(parse(argv));
    console.log(JSON.stringify(result,null,2));
    if (['paused','blocked'].includes(result.status)) process.exitCode=1;
}
if(require.main===module)main(process.argv.slice(2)).catch(e=>{
    console.error(require('./lib/historical-direct-rewrite-runner').safeErrorText(e));process.exitCode=1;
});
module.exports={parse};
