'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const versions = require('../scripts/lib/daily-version-evidence');
const baseId = '2612.10000', resolvedId = baseId + 'v2';
const abs = 'https://arxiv.org/abs/' + resolvedId;
const pdf = 'https://arxiv.org/pdf/' + resolvedId + '.pdf';
const html = 'https://arxiv.org/html/' + resolvedId;
const requests = { html, htmlFinal: html, pdf, pdfFinal: pdf };

test('版号独立核验不采用孤立的图片链接，拒绝缺证和冲突', () => {
    const evidence = { firstPage: [{id: resolvedId, line: 1}], xmp: [] };
    const cheerio = require('cheerio');
    assert.equal(versions.htmlDeclaration(cheerio.load('<img src="' + html + '/fig1.png">')), null);
    assert.equal(versions.htmlDeclaration(cheerio.load('<meta name="citation_arxiv_id" content="' + resolvedId + '">')), resolvedId);
    assert.throws(() => versions.buildVersionEvidence(baseId, resolvedId, null, {firstPage: [], xmp: []}, requests));
    assert.throws(() => versions.buildVersionEvidence(baseId, resolvedId, baseId+'v1', evidence, requests));
    assert.throws(() => versions.buildVersionEvidence(baseId, resolvedId, null, evidence, {...requests, pdfFinal: pdf.replace('v2','v3')}));
    assert.equal(versions.buildVersionEvidence(baseId, resolvedId, resolvedId, evidence, requests).resolvedId, resolvedId);
});

test('独立页与四种引用逐字段同版，正文下载链接也须相符', () => {
    const page = ['---', ...Object.entries({id:baseId, version:2,versioned_id:resolvedId,abs_url:abs,pdf_url:pdf})
        .map(([k,v]) => 'paper_digest_arxiv_' + k + ': ' + JSON.stringify(v)), '---', '[原文](' + pdf + ')'].join('\n');
    const json = JSON.stringify({id:resolvedId,arxivId:baseId,arxivVersionedId:resolvedId,absUrl:abs,pdfUrl:pdf});
    const sidecars = {'citation.json':json,'rethink-context.json':json,
        'citation.bib':'eprint = {'+resolvedId+'},\nurl = {'+abs+'}',
        'citation.ris':'ID  - '+resolvedId+'\nUR  - '+abs+'\nL1  - '+pdf};
    const verify = versions.verifyPublicationVersions;
    assert.equal(verify({page,sidecars,baseId,resolvedId}),true);
    for (const key of Object.keys(sidecars)) {
        assert.throws(() => verify({page,baseId,resolvedId,sidecars:{...sidecars,[key]:sidecars[key].replaceAll('v2','v1')}}));
    }
    assert.throws(() => verify({page:page+'\n'+pdf.replace('v2','v1'),sidecars,baseId,resolvedId}));
    assert.throws(() => verify({page:page+'\n'+html.replace('v2','v1')+'/fig.png',sidecars,baseId,resolvedId}));
    assert.throws(() => verify({page:page.split('[原文]')[0],sidecars,baseId,resolvedId}));
});

test('指定版先取，缺版不能冒用另一版或冒报全地址404', async () => {
    const fetchPdf = require('../scripts/lib/deep-arxiv-source-fetch').fetchArxivPdfUncached;
    const calls = [];
    function run(success) {
        return fetchPdf(baseId, {dailyCandidate:resolvedId,dispatcher:{},fetchImpl:async url=>{
            calls.push(url);
            return url === success ? new Response('%PDF-', {headers:{'Content-Type':'application/pdf'}}) : new Response('',{status:404});
        }});
    }
    assert.equal((await run(pdf)).sourceId,resolvedId);
    assert.deepEqual(calls,[pdf]);
    await assert.rejects(run(pdf.replace('v2','')),/指定版/);
    await assert.rejects(run(null),{code:'ARXIV_PDF_NOT_FOUND'});
});

test('锁版真实四件回读，独立取证且同代恢复不再下载', async t => {
    const api = require('../scripts/lib/fresh-arxiv-rewrite-source');
    const rootDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'pinned-version-'));
    t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}));
    const bytes = execFileSync('bash',[path.resolve(__dirname,'../scripts/python-runtime.sh'),'-B','-c',
        'import pymupdf,sys; d=pymupdf.open(); p=d.new_page(); p.insert_text((70,70),"arXiv:2612.10000v2 [cs.SD] 1 Dec 2026"); sys.stdout.buffer.write(d.tobytes())']);
    let calls = 0;
    const options = {rootDir,arxivId:baseId,candidateId:resolvedId,generation:1};
    const transport = {
        fetchText:async()=>{calls++;return {source:'html',url:html,sourceId:resolvedId,htmlIdEvidence:resolvedId,text:'Title\nAbstract\nStudy. '.repeat(200)};},
        fetchPdf:async()=>{calls++;return {url:pdf,sourceId:resolvedId,bytes};}
    };
    const saved = await api.captureFreshArxivRewriteSource(options, transport);
    assert.equal(saved.runtimeDetails.versionEvidence.resolvedId,resolvedId);
    assert.equal(fs.readdirSync(saved.directory).length,4);
    assert.equal((await api.captureFreshArxivRewriteSource(options,transport)).status,'recovered');
    assert.equal(calls,2);
    await assert.rejects(api.captureFreshArxivRewriteSource({...options,candidateId:baseId+'v1'},transport));
    await assert.rejects(api.captureFreshArxivRewriteSource({...options,generation:2},{...transport,
        fetchText: async()=>({...await transport.fetchText(),htmlIdEvidence:baseId+'v1'})}),/冲突|不符/);
    assert.equal(api.generationExists(rootDir,baseId,2),false);
    const fallback = await api.captureFreshArxivRewriteSource({...options,generation:2},{...transport,
        fetchText:async()=>({...await transport.fetchText(),htmlIdEvidence:null}),
        extractPdfText: async (_,actual)=>{assert.deepEqual(actual,bytes);return {text:'PDF text '.repeat(100)};}});
    assert.equal(fallback.manifest.text.source,'pdf');
    fs.writeFileSync(path.join(saved.directory,'source.pdf'),'%PDF-modified');
    await assert.rejects(api.captureFreshArxivRewriteSource(options,transport));
});
