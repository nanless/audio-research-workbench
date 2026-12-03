'use strict';
// Narrow replay cache completion: only a real maintenance-history replay may
// add a missing historical-header proof/pixel; existing bytes and derive mode
// must never enter this path.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const api = require(path.join(process.cwd(), 'scripts/lib/conference-publication-figure-crop.js'));

test('missing-cache write is allowed only for existing maintenance replay with opt-in', () => {
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: {}, repair: true, exists: false }), true);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: {}, repair: true, exists: true }), false);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: false, history: {}, repair: true, exists: false }), false);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: null, repair: true, exists: false }), false);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: {}, repair: false, exists: false }), false);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: null, baseView: true, repair: true, exists: false }), true);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: null, baseView: true, repair: true, exists: true }), false);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: null, baseView: true, repair: true, exists: false, proofShaMatches: false }), false);
    assert.equal(api.replayMissingCacheWriteAllowed({ replay: true, history: null, baseView: true, repair: true, exists: false, pixelShaMatches: false }), false);
});

test('narrow target must be a declared crop member of the complete image-failure universe', () => {
    const selection = {
        members: [{ paperId: 'p', figureOrdinal: 2 }],
        imageFailureUniverse: [{ failureSha256: 'f', routes: [{ issueIndex: 0, kind: 'source-page-view', figureOrdinals: [2] }] }],
    };
    assert.equal(api.validateNarrowTarget(selection, { paperId: 'p', figureOrdinal: 2 }).paperId, 'p');
    assert.throws(() => api.validateNarrowTarget(selection, { paperId: 'p', figureOrdinal: 3 }), /窄目标不是清单成员/);
    const noUniverse = { members: [{ paperId: 'p', figureOrdinal: 2 }], imageFailureUniverse: [] };
    assert.throws(() => api.validateNarrowTarget(noUniverse, { paperId: 'p', figureOrdinal: 2 }), /窄目标不在完整图片拒稿/);
});
