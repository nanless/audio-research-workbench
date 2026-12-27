'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const maintenance = require('../scripts/lib/conference-reader-review-maintenance');

const resource = { type: 'third_party', origin: 'paper_source', sourceQuote: 'available at : https://example.org/project/',
    sourceQuoteSha256: 'a'.repeat(64), originalUrl: 'https://example.org/project/', finalUrl: 'https://example.org/project/',
    redirects: [], status: 200, availability: 'available', retryable: false };
const paper = { apiReaderResources: { contract: 'api-reader-resource-identity', schemaFingerprint: 'b'.repeat(64),
    sourceTextSha256: 'c'.repeat(64), resources: [resource], identitySha256: 'd'.repeat(64) } };
const refreshed = structuredClone(paper.apiReaderResources);
refreshed.resources[0].type = 'dataset';
refreshed.identitySha256 = 'e'.repeat(64);

test('unissued资源恢复只允许同源同证据的确定性type更新', () => {
    assert.equal(maintenance.deterministicResourceTypeUpdate(paper, refreshed), true);
    const unchanged = structuredClone(paper.apiReaderResources);
    assert.equal(maintenance.deterministicResourceTypeUpdate(paper, unchanged), false);
    const changedUrl = structuredClone(refreshed); changedUrl.resources[0].originalUrl = 'https://example.org/other/';
    assert.equal(maintenance.deterministicResourceTypeUpdate(paper, changedUrl), false);
    const changedStatus = structuredClone(refreshed); changedStatus.resources[0].status = 404;
    assert.equal(maintenance.deterministicResourceTypeUpdate(paper, changedStatus), false);
    const changedQuote = structuredClone(refreshed); changedQuote.resources[0].sourceQuoteSha256 = 'f'.repeat(64);
    assert.equal(maintenance.deterministicResourceTypeUpdate(paper, changedQuote), false);
    const extra = structuredClone(refreshed); extra.resources.push({ ...resource, type: 'code' });
    assert.equal(maintenance.deterministicResourceTypeUpdate(paper, extra), false);
});
