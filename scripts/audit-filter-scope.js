#!/usr/bin/env node
'use strict';
if (require.main === module) require('./env-loader').requireExternalRuntime('audit-filter-scope.js');
// Read-only review. No project environment, model access or production writes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { strictJson } = require('./lib/strict-json');
const { buildFilterInputSha256 } = require('./lib/filter-input-contract');
const { simulate } = require('./lib/daily-scope-review');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const read = filename => strictJson(fs.readFileSync(filename), filename);
const id = paper => (paper.paper_id || paper.arxivId || paper.id).replace(/v\d+$/, '');
const manifest = path.join(__dirname,'../tests/fixtures/filter-scope/cases.json');

// This view conceals reviewer identity and decision history, not the scientific subject.
// Keep title, task and categories; remove the byline and direct identifiers.
function redact(packet, authors = []) {
    function clean(text) {
        let output = text.replace(/(?:https?:\/\/|www\.)[^\s]+/giu,'[链接]')
            .replace(/[\w.+%{}-]+@[\w.-]+\.[a-z]{2,}/giu,'[邮箱]')
            .replace(/(?:arXiv\s*:\s*)?\b\d{4}\.\d{4,5}(?:v\d+)?\b/giu,'[编号]')
            .replace(/\b10\.\d{4,9}\/\S+/gu,'[文献标识]');
        for (const name of authors) {
            if (typeof name !== 'string' || name.trim().length < 4) continue;
            const parts=name.trim().split(/\s+/).map(s=>s.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&'));
            output=output.replace(new RegExp(parts.join('\\s+'),'giu'),'[署名]');
        }
        return output;
    }
    let excerpt=packet.excerpt;
    if (excerpt) {
        const header=excerpt.match(/^(?:\s*\[原文字符位置 [^\]]+\]\s*)?/u)[0];
        const rest=excerpt.slice(header.length);
        const cut=rest.search(/\babstract\b|\\Keywords/iu);
        if (cut<0 || cut>4000) throw Error('正文开头无法可靠隐藏署名，需先复核');
        const content = clean(rest.slice(cut)).split('\n');
        const start = content.findIndex((line,i)=>i<45 && /^(?:\[署名\]\d|[†‡]+(?:address|footnotetext):|\d+(?:National Engineering|Harbin Institute|University of))/iu.test(line));
        if (start>=0) {
            const end = content.findIndex((line,i)=>i>=start && i<start+15 && line.includes('[邮箱]') &&
                !content[i+1]?.includes('[邮箱]'));
            if (end<0) throw Error('需人工复核署名范围');
            content.splice(start,end-start+1,'[省略单位与通信信息]');
        }
        excerpt=header+'[省略题头及署名]\n'+content.join('\n');
    }
    return {...packet, title:clean(packet.title),abstract:clean(packet.abstract),excerpt};
}

function collect(folders, expected, anonymous = false) {
    const candidates = new Map(), diagnostics = [];
    for (const folder of folders) {
        const raw = read(path.join(folder,'raw-candidates.json'));
        const saved = read(path.join(folder,'filter-decisions.json'));
        const date = raw.batchDate;
        if (!saved.stats.complete || !['batchId','batchDate','rawPapersSha256','candidateFingerprint'].every(k =>
            raw[k] && raw[k] === saved[k])) throw Error('批次不完整或身份不符');
        const day = {date, addedFullText:0, addedModel:0, missingEvidence:0, reviewedIncluded:null, falseAccepts:null, cases:[]};
        for (const paper of raw.papers) {
            const key = date + '/' + id(paper);
            const decision = saved.decisions[id(paper)];
            if (!decision || candidates.has(key)) throw Error('候选缺决定或重复 ' + key);
            candidates.set(key,{paper,decision});
            const result = simulate(paper, decision);
            if (!result) continue;
            day.cases.push({key, ...result});
            if (result.needsSource) {
                day.missingEvidence++;
                if (decision.parseSource === 'keyword_prefilter') day.addedFullText++;
            } else {
                const evidence = decision.filterScopeEvidence;
                const root = path.basename(path.resolve(folder)) === 'current' ? path.resolve(folder,'..') : path.resolve(folder,'../..');
                const dir = path.resolve(root, 'runtime/fetched-arxiv-sources/filter-scope',date,
                    evidence.candidateInputSha256,id(paper),'generation-000001');
                if (!/^[0-9a-f]{64}$/.test(evidence.candidateInputSha256)
                    || !/^\d{4}\.\d{4,5}$/.test(id(paper)) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error('取证路径异常');
                const file = path.join(dir,'source.txt');
                if (!fs.existsSync(file)) { day.missingEvidence++; continue; }
                const detail = simulate(paper,decision,fs.readFileSync(file,'utf8'));
                day.cases[day.cases.length-1] = {key,...detail};
                if (detail.newlyProposedForModel) day.addedModel++;
            }
        }
        diagnostics.push(day);
    }
    const packets = expected.map(item => {
        const record = candidates.get(item.key);
        if (!record) throw Error('缺少固定输入 ' + item.key);
        const {paper,decision} = record;
        const evidence = decision.filterScopeEvidence;
        const actual = buildFilterInputSha256(paper,evidence);
        if (actual !== decision.inputSha256 || actual !== item.inputSha256 || decision.filterPromptHash !== item.prompt
            || (evidence && hash(evidence.text) !== evidence.selectedTextSha256)) throw Error('固定输入漂移 ' + item.key);
        const token = hash(item.key + '/' + actual);
        const packet={token, title:paper.title, abstract:paper.abstract || paper.summary || '',
            categories:paper.categories || [], excerpt:evidence?.text || null};
        return anonymous ? redact(packet,paper.authors) : packet;
    }).sort((a,b) => a.token.localeCompare(b.token));
    return {packets,diagnostics};
}

function assess({packets}, reviews) {
    if (reviews.length !== 2 || new Set(reviews.map(x=>String(x.reviewer).trim().toLowerCase())).size !== 2) throw Error('须有两位不同复核者');
    const ids = new Set(packets.map(p=>p.token));
    const maps = reviews.map(review=>{
        const result = new Map();
        if (!review.reviewer?.trim()) throw Error('缺复核者');
        for (const r of review.rows) {
            if (result.has(r.token) || !ids.has(r.token) || !['include','exclude','uncertain'].includes(r.verdict)
                || !['input','variable','metric','evidence'].every(k=>typeof r[k]==='string' && r[k].trim())) {
                throw Error('复核项重复、缺证或不属于本组');
            }
            result.set(r.token,r);
        }
        if (result.size !== ids.size) throw Error('缺复核项');
        return result;
    });
    return packets.map(({token})=>{
        const pair = maps.map(m=>m.get(token).verdict);
        return {token,pair,needsAdjudication:pair[0] !== pair[1] || pair.includes('uncertain')};
    });
}

module.exports = { collect, assess, redact };
if (require.main === module) {
    const [mode,...args] = process.argv.slice(2);
    if (!['anonymous','blind','diagnose','compare'].includes(mode)) throw Error('使用 anonymous、blind 或 diagnose 后接批次目录，compare 先给两份独立复核表');
    const reviews = mode === 'compare' ? args.splice(0,2).map(read) : [];
    const result = collect(args,read(manifest),mode === 'anonymous');
    const form = { reviewer:'', rows: result.packets.map(p=>({token:p.token,input:'',variable:'',metric:'',evidence:'',verdict:''})) };
    const output = (mode === 'blind' || mode === 'anonymous') ? {packets:result.packets,form} :
        mode === 'diagnose' ? result.diagnostics : assess(result,reviews);
    console.log(JSON.stringify(output));
}
