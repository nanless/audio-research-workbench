'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const claims = require('../scripts/lib/reader-resource-claims.js');
const { stableFingerprint } = require('../scripts/deep-analyzer.js');

const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const MODEL_URL = 'https://huggingface.co/aradhye/duplex-qwen3-4b';
const source = `Weights are available at ${MODEL_URL}.`;
const quote = `validated project metadata: ${MODEL_URL}`;
const resource = {
    type: 'model', origin: 'validated_demo', originalUrl: MODEL_URL, finalUrl: MODEL_URL,
    redirects: [], sourceQuote: quote, sourceQuoteSha256: sha256(quote),
    availability: 'available', status: 200, retryable: false
};
const identityBody = {
    contract: 'api-reader-resource-identity-v1',
    sourceTextSha256: sha256(source),
    resources: [resource]
};
const identity = { ...identityBody, identitySha256: stableFingerprint(identityBody) };

function issues(body) {
    return claims.readerResourceClaimIssues({
        sections: [{ kind: 'reproduction', body }]
    }, identity, source);
}

test('仅有 model available 时，模型限定词修饰的仓库可访问不误报为 code 声明', () => {
    for (const body of [
        '模型权重仓库 aradhye/duplex-qwen3-4b 当前可访问，其中的训练后权重可供加载。',
        '模型仓库 aradhye/duplex-qwen3-4b 当前可用，训练后权重可以获取。',
        '模型权重仓库当前可访问，但推理代码是否公开可用尚无法确认。',
        'The model repository is accessible and contains the trained weights.'
    ]) {
        assert.deepEqual(issues(body), [], body);
    }
});

test('独立 code/脚本声明及模型仓库+推理脚本合并声明仍拒绝', () => {
    for (const body of [
        '代码仓库当前可用。',
        '模型权重仓库和推理脚本均可用。',
        '模型权重仓库 aradhye/duplex-qwen3-4b 当前可用，含训练后权重和推理脚本。',
        '模型仓库 aradhye/duplex-qwen3-4b 当前可用，含训练后权重和推理脚本。',
        'The code repository is accessible.',
        'The model repository and inference scripts are available.'
    ]) {
        assert.ok(issues(body).length > 0, body);
    }
});

test('模型仓库可访问与模型权重已公开声明仍正常识别，不存在 code 资源时不能改称 code 已开源', () => {
    for (const body of [
        '本文冻结代码仓库已公开可用。',
        '模型仓库可访问，本文开源代码也已公开。'
    ]) {
        assert.ok(issues(body).length > 0, body);
    }
});
