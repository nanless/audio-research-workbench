'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const claims = require('../scripts/lib/reader-resource-claims.js');
const { stableFingerprint } = require('../scripts/lib/public-resource-probe.js');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function checkDraft(draft) {
    const sourceText = 'The paper evaluates six audio-language models: four open-weight and two closed-source.';
    const identityBody = {
        contract: 'api-reader-resource-identity-v1',
        sourceTextSha256: sha(sourceText),
        resources: []
    };
    const identity = { ...identityBody, identitySha256: stableFingerprint(identityBody) };
    return claims.readerResourceClaimIssues(draft, identity, sourceText);
}

function check(body) {
    return checkDraft({ sections: [{ kind: 'problem', heading: '评测对象', body }] });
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

test('否定披露清单与小标题资源名词不误判为本文资源声明', () => {
    assert.deepEqual(
        checkDraft({
            sections: [{ kind: 'limitation', heading: '边界', body: '当前材料未见公开链接。' }],
            implementationSpecs: { openSourceArtifacts: '原文未说明本研究代码、刺激数据或权重公开；' }
        }),
        []
    );
    assert.deepEqual(
        check('#### 数据与代码的公开边界\n\nSPS 数据来自公开可访问的 YouTube 视频，原文明确限定为内部非商业研究使用。'),
        []
    );
});

test('链接可达但不足以证明公开、概念区分与仓库名 Public 不误判为本文资源声明', () => {
    assert.deepEqual(
        check('链接可达只能证明论文提及了这些地址，不能自动证明 DialogueSidon 的权重已经公开，也不能证明完整系统开箱即可运行。'),
        []
    );
    assert.deepEqual(
        check('已披露的合成器是 OmniVoice，外部合成数据按挑战规则披露，这一点与代码公开是两件不同的事。'),
        []
    );
    assert.deepEqual(
        checkDraft({
            sections: [{ kind: 'limitation', heading: '边界', body: '当前材料未见公开链接。' }],
            implementationSpecs: { openSourceArtifacts: '论文提及数据集采用 CC BY-NC 4.0 许可，并给出 GitHub 仓库地址 LTG-UoJ/TaLK-Corpus-Public；' }
        }),
        []
    );
});

test('仍拦截本文自身模型/权重开源与可下载声明', () => {
    for (const body of [
        '本文模型已开源，权重可下载。',
        '被评测模型中，本文模型为开放权重模型，权重已公开发布。',
        '六个被评测模型均可用，本文模型已开源。',
        '原文未说明代码但权重公开。',
        '本文代码已 public.'
    ]) {
        assert.notDeepEqual(check(body), [], body);
    }
});

test('同一模型链接状态为 temporarily_unreachable 时仍拒绝 Reader 声称已开源或可用', () => {
    const sourceText = 'Model: https://huggingface.co/Lab/Model';
    const sourceQuote = sourceText;
    const resource = {
        type: 'model', origin: 'paper_source',
        originalUrl: 'https://huggingface.co/Lab/Model',
        finalUrl: 'https://huggingface.co/Lab/Model',
        redirects: [], sourceQuote, sourceQuoteSha256: sha(sourceQuote),
        availability: 'temporarily_unreachable', retryable: true, status: null
    };
    const identityBody = {
        contract: 'api-reader-resource-identity-v1',
        sourceTextSha256: sha(sourceText),
        resources: [resource]
    };
    const identity = { ...identityBody, identitySha256: stableFingerprint(identityBody) };
    const draft = { sections: [{ kind: 'problem', heading: '公开状态', body: '本文模型已开源，权重可下载。' }] };
    assert.notDeepEqual(claims.readerResourceClaimIssues(draft, identity, sourceText), []);
});
