'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const claims = require('../scripts/lib/reader-resource-claims.js');
const { stableFingerprint } = require('../scripts/lib/public-resource-probe.js');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function check(body) {
    const sourceText = 'The paper evaluates six audio-language models: four open-weight and two closed-source.';
    const identityBody = {
        contract: 'api-reader-resource-identity-v1',
        sourceTextSha256: sha(sourceText),
        resources: []
    };
    const identity = { ...identityBody, identitySha256: stableFingerprint(identityBody) };
    return claims.readerResourceClaimIssues(
        { sections: [{ kind: 'problem', heading: '评测对象', body }] },
        identity,
        sourceText
    );
}

test('被评测模型按开放权重/闭源分组不误判为本文作者开源声明', () => {
    assert.deepEqual(
        check('六个被评测模型中，论文将其中四个归为开放权重模型、两个归为闭源模型，比较时须在同一设置与同一信噪比下进行；'),
        []
    );
    assert.deepEqual(
        check('六个被评测模型中，其中四个为开放权重模型、两个为闭源模型，比较时须在同一设置下进行。'),
        []
    );
});

test('仍拦截本文自身模型/权重开源与可下载声明', () => {
    for (const body of [
        '本文模型已开源，权重可下载。',
        '被评测模型中，本文模型为开放权重模型，权重已公开发布。',
        '六个被评测模型均可用，本文模型已开源。'
    ]) {
        assert.notDeepEqual(check(body), [], body);
    }
});
