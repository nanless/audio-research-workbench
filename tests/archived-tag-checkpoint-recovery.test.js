'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {selectArchivedCheckpoints}=require('../scripts/recover-archived-tag-checkpoints.js');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const good=()=>({analysisManifest:{stages:{tagSelection:{status:'complete',registrySha256:'a'.repeat(64),inputAnalysisSha256:sha('before'),outputAnalysisSha256:sha('after')}}},analysisStaleSnapshots:[{payload:{analysisStageCheckpoints:{tagSelection:'after',structureRepair:'before'}}}]});
test('只从本稿历史快照取回输入/输出摘要精确匹配的原始标签和结构检查点',()=>{const p=good();assert.deepEqual(selectArchivedCheckpoints(p),{tagSelection:'after',structureRepair:'before'});p.analysisManifest.stages.tagSelection.status='not_needed';assert.deepEqual(selectArchivedCheckpoints(p),{tagSelection:'after',structureRepair:'before'});});
test('缺失哈希匹配检查点/篡改旧字节/未完成状态均拒绝不造字节',()=>{for(const mutate of [p=>{p.analysisStaleSnapshots[0].payload.analysisStageCheckpoints.tagSelection='tampered';},p=>{p.analysisStaleSnapshots[0].payload.analysisStageCheckpoints.structureRepair='tampered';},p=>{p.analysisManifest.stages.tagSelection.status='failed';},p=>{p.analysisStaleSnapshots=[]}]){const p=good();mutate(p);assert.throws(()=>selectArchivedCheckpoints(p));}});
