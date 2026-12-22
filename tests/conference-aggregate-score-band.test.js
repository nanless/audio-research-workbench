'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregateScoreBandDisplay } = require('../scripts/lib/conference-postprocess.js');

test('会议聚合排行榜固定评分档按真实分数段展示，未知/空值原样保留', () => {
    assert.equal(aggregateScoreBandDisplay('前10%'), '≥8.5');
    assert.equal(aggregateScoreBandDisplay('前25%'), '7.5–<8.5');
    assert.equal(aggregateScoreBandDisplay('前50%'), '6.0–<7.5');
    assert.equal(aggregateScoreBandDisplay('后50%'), '<6.0');
    assert.equal(aggregateScoreBandDisplay('自定义'), '自定义');
    assert.equal(aggregateScoreBandDisplay(''), '');
});
