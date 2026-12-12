'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reviewScoringClaims, enforceScoringClaims } = require('../scripts/lib/scoring-source-review');
const { tagEvidenceLocations } = require('../scripts/lib/tag-rules');
test('替换范围与隐藏层同值不混用，实测 CPU 不替目标 DSP 背书',()=>{
    const source='width 1024\nThe leading 1024 whitened dimensions replace the regressed ones. We sample with 8 Euler steps at temperature 0.\nRyzen CPU';
    const audit={dimensions:{reproducibility:{reason:'替换维度采样步数未完整披露'}}};
    assert.deepEqual(reviewScoringClaims(audit,source).map(x=>x.lines),[[2],[2]]);
    assert.throws(()=>enforceScoringClaims(audit,source));
    assert.doesNotThrow(()=>enforceScoringClaims({dimensions:{engineering:{reason:'目标设备未报告实测'}}},source));
    assert.throws(()=>enforceScoringClaims({dimensions:{reproducibility:{reason:'缺少可下载配置文件URL'}}},source));
});
test('标题、指标名和计划不足以支持产物、任务或实时标签',()=>{
    const selection={conceptIds:['artifact.dataset','setting.real-time','task.asr']};
    const result=tagEvidenceLocations('Cross-Corpus Benchmark\nWe use WER.\nFuture work will measure latency 5 ms on CPU.',selection);
    assert.equal(result.findings.length,3);
    assert.ok(result.findings.every(f=>f.review));
    const evidence='Title\nWe introduce a new benchmark for speech.\nWe build a dataset.\nCPU latency 5 ms.\nTarget speaker extraction with reference audio.';
    const actual=tagEvidenceLocations(evidence,selection);
    assert.deepEqual(actual.findings.filter(x=>x.lines.length).map(x=>x.id),
        ['artifact.benchmark','artifact.dataset','setting.real-time','task.target-speaker']);
    assert.deepEqual(actual.findings,tagEvidenceLocations(evidence.replace('Title','Dataset'),selection).findings);
});
