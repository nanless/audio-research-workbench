'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const claims = require('../scripts/lib/reader-resource-claims.js');
const {
    probeHuggingFaceResourceMetadata,
    stableFingerprint
} = require('../scripts/lib/public-resource-probe.js');
const {
    assessReaderTableSelectionEligibility,
    assessReaderCompleteTableEligibility,
    findReaderTablePasteDuplication,
    renderReaderCompleteTable
} = require('../scripts/lib/reader-tables.js');
const { headerIssue } = require('../scripts/lib/reader-column-identity.js');
const { projectReaderCellTexDisplay } = require('../scripts/lib/reader-source-display.js');
const {
    preflightReaderModelImages,
    compactReaderModelImagesForTotalBudget,
    API_READER_MODEL_IMAGE_GATEWAY_TOTAL_BYTES
} = require('../scripts/lib/deep-image-pipeline.js');
const { assertNoDuplicateJsonKeys, strictJson } = require('../scripts/lib/strict-json.js');
const conferenceAdapter = require('../scripts/lib/conference-analysis-adapter.js');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function makeIdentity(sourceText, resources = []) {
    const body = {
        contract: 'api-reader-resource-identity-v1',
        sourceTextSha256: sha(String(sourceText || '')),
        resources: resources.map(r => ({
            origin: 'paper_source',
            sourceQuoteSha256: sha(String(r.sourceQuote || '')),
            finalUrl: r.finalUrl || r.originalUrl,
            redirects: [],
            status: r.availability === 'available' ? 200 : (r.availability === 'unavailable' ? 404 : null),
            retryable: r.availability === 'temporarily_unreachable',
            ...r
        }))
    };
    return { ...body, identitySha256: stableFingerprint(body) };
}

function makeCompleteTable(matrix, headerRows = [0], ordinal = 1) {
    const cells = [];
    for (let r = 0; r < matrix.length; r += 1) {
        for (let c = 0; c < matrix[r].length; c += 1) {
            cells.push({
                row: r,
                column: c,
                rowspan: 1,
                colspan: 1,
                header: headerRows.includes(r),
                text: matrix[r][c],
                sourceDomSha256: sha(`r${r}:c${c}:${matrix[r][c]}`)
            });
        }
    }
    return {
        ordinal,
        caption: `Table ${ordinal}`,
        headerRows,
        bodyRows: matrix.map((_, idx) => idx).filter(idx => !headerRows.includes(idx)),
        matrix,
        cells,
        recoveryStatus: 'complete',
        sourceDomSha256: sha(JSON.stringify(matrix))
    };
}

describe('Issue 1: Batch 1 resource-claim validator false positives & fail-closed guards', () => {
    it('区分第三方评测集的跨域差距与同句实际资源可达声明', () => {
        const url = 'https://huggingface.co/datasets/test/MultiTalkBench';
        const original = 'The benchmark is listed at ' + url;
        const resources = makeIdentity(original, [{ type: 'third_party', originalUrl: url,
            sourceQuote: original, availability: 'temporarily_unreachable' }]);
        const check = body => claims.readerResourceClaimIssues(
            { sections: [{ kind: 'results', heading: '跨域评测', body }] }, resources, original);
        const result = '原文强调在 MultiTalkPT 与 MultiTalkFT 上训练、在 MultiTalkBench 上评测，按构造即为跨域评估，现有得分只说明合成到真实的鸿沟被闭合到可用程度';
        assert.deepEqual(check(result + '，未来方向包括对话感知合成。'), []);
        assert.deepEqual(check('在 MultiTalkBench 上评测，结果表明跨域差距缩小到可用程度。'), []);
        for (const positive of ['MultiTalkBench 当前可用。', 'MultiTalkBench 已可下载。',
            'MultiTalkBench 的链接可用程度很高。', 'MultiTalkBench 的得分与实验结果可用。',
            result + '，但该链接当前可用。', result + '，MultiTalkBench 可下载。']) {
            assert.ok(check(positive).length > 0, positive);
        }
    });

    const sourceText = 'We compare benchmark systems, scalar CFG guidance weights, and existing dialogue corpora.';
    const identity = makeIdentity(sourceText, []);
    const checkSection = (body, kind = 'method_overview') => claims.readerResourceClaimIssues(
        { sections: [{ kind, heading: '实验与边界', body }] },
        identity,
        sourceText
    );
    const checkImplSpec = text => claims.readerResourceClaimIssues(
        {
            sections: [{ kind: 'limitation', heading: '边界', body: '当前材料未确认公开权重。' }],
            implementationSpecs: { trainingDetails: text }
        },
        identity,
        sourceText
    );

    it('accepts all 4 verified Batch 1 false-positive excerpts (2611.27215, 2611.34801, 2611.38537, 2612.05554)', () => {
        // arxiv:2611.27215 (/sections/0/body & /sections/3/body)
        assert.deepEqual(
            checkSection('在 Podonos 榜单上 11 个可下载权重系统中 9 个准确率仅为 47.63% 至 62.89%，接近平衡测试集上的随机猜测，其中一个将全部片段判为伪造。'),
            []
        );
        assert.deepEqual(
            checkSection('在 Podonos 榜单上，11 个可下载权重系统中 9 个准确率仅为 47.63% 至 62.89%，在类别均衡时接近随机猜测，还有一个把全部片段判为伪造。'),
            []
        );
        assert.deepEqual(
            checkSection('下表为该版本完整 28 行，类型中 A 为 Neural Defend ARCAS，C 为其他商业系统，O 为可下载权重开源模型，其中 Pella Research（pellav2）兼具两类。'),
            []
        );

        // arxiv:2611.34801 (/sections/4/body & /implementationSpecs)
        assert.deepEqual(
            checkSection('本表比较常数、区间引导、TV-CFG、线性调度在已发布权重与本文常数下的表现，并列出本文逐噪声调度的平均权重 7.82，指标方向保留 ↓ 与 ↑。'),
            []
        );
        assert.deepEqual(
            checkSection('区间引导已发布平均权重 4.02 的 FID ↓ 为 15.80，线性引导已发布平均权重 3.28 的 FID ↓ 为 13.91，均低于常数，但召回 ↑ 与精度的排序不同。'),
            []
        );
        assert.deepEqual(
            checkImplSpec('推理沿用各模型已发布采样器与步数，SD 3.5 Medium 常数 4.14 与调度平均 7.82 均不增加单步前向次数；'),
            []
        );

        // arxiv:2611.38537 (/sections/5/body)
        assert.deepEqual(
            checkSection('复现须区分链接可达与权重开源。', 'limitation'),
            []
        );

        // arxiv:2612.05554 (/sections/0/body)
        assert.deepEqual(
            checkSection('Fisher 与 Switchboard 以及 AMI Meeting Corpus 与 ICSI Meeting Corpus 多为开放闲聊与会议对话，缺少任务语义与对话状态标注，难以支撑意图与轮次决策之间关系的受控分析，也难以代表面向系统的简短请求与局部改述。'),
            []
        );
    });

    it('still fails closed on genuine first-party open-source claims and bypass attempts', () => {
        const mustBlock = [
            '本文在 Podonos 榜单上发布的 11 个可下载权重系统现已开源。',
            '本文在 Podonos 榜单上，11 个可下载权重系统已公开。',
            '在 Podonos 榜单上 11 个可下载权重系统中表现领先，本文模型权重已公开。',
            '在 Podonos 榜单上，11 个可下载权重系统中表现领先，本文模型权重已公开。',
            '类型中 O 为可下载权重开源模型，本文模型权重也已公开。',
            '本文模型权重已发布。',
            '推理沿用本文已发布模型权重与采样器；',
            '推理沿用各模型已发布权重与步数；',
            '复现须区分链接可达与本文权重开源。',
            '复现须区分链接可达与权重开源，但本文权重已开源。',
            '本文权重已开源，复现须区分链接可达与权重开源。',
            '本论文构建的 AMI Meeting Corpus 扩展语料库为开放资源。',
            '本文数据集已开放下载。',
            '该数据集为开放数据集。'
        ];
        for (const text of mustBlock) {
            const issues = checkSection(text);
            assert.ok(issues.length > 0, `must block genuine claim: ${text}`);
        }
    });
});

describe('Issue 2: table eligibility, distinct numeric SNR sets, and LaTeXML [0pt][0pt] spacer', () => {
    it('keeps clean 1-parameter horizontal sweep table eligible while flagging packed data-in-header tables upfront', () => {
        // arxiv:2612.00675 table[0]: clean 1-parameter horizontal sweep
        const sweepTable = makeCompleteTable([
            ['k', '5', '7', '9', '11', '13'],
            ['WER', '5.67', '5.47', '5.44', '5.44', '5.60']
        ], [0], 1);
        assert.equal(headerIssue(sweepTable.matrix[0]), '');
        assert.equal(assessReaderTableSelectionEligibility(sweepTable).eligible, true);
        assert.equal(assessReaderCompleteTableEligibility(sweepTable).eligible, true);

        // arxiv:2612.00675 table[1]: genuine packed data row in header must be rejected upfront by eligibility
        const packedHeaderTable = makeCompleteTable([
            ['', 'LibriSpeech dev-clean test-clean test-other', 'RelPos (109.8M) 2.02 2.17 5.07', 'RelPos (109.8M) 2.02 2.17 5.07', 'CD-RoPE (107.6M) 1.96 2.13 4.95', 'CD-RoPE (107.6M) 1.96 2.13 4.95'],
            ['', 'SRB (test-clean)', 'Sev. 2', 'Sev. 4', 'Sev. 2', 'Sev. 4'],
            ['Temporal', 'Tempo↓', '2.29', '4.00', '2.13', '3.38']
        ], [0], 2);
        assert.match(headerIssue(packedHeaderTable.matrix[0]), /疑似数据行进入表头/);
        assert.equal(assessReaderTableSelectionEligibility(packedHeaderTable).eligible, false);
        assert.ok(assessReaderTableSelectionEligibility(packedHeaderTable).reasonCodes.includes('header_identity_unavailable'));
        assert.equal(assessReaderCompleteTableEligibility(packedHeaderTable).eligible, false);
        assert.ok(assessReaderCompleteTableEligibility(packedHeaderTable).reasonCodes.includes('header_identity_unavailable'));
    });

    it('accepts clean distinct signed numeric sets (2612.12641) while blocking duplicated sets and intra-number duplications', () => {
        const snrTable = makeCompleteTable([
            ['Stage', 'Init.', 'Ep.', 'Pn', 'SNRs (dB)', 'Batch', 'Train data'],
            ['A: Single stream', '–', '8', '0.5', '{3,6,9}', '16', 'train'],
            ['C: Full noise', 'B', '3', '0.5', '{3,6,9, 0,5,−5,−10}', '20', 'train'],
            ['D: Outset FT', 'C', '1', '0.5', '{0,5,−5,−10}', '20', 'train+ eval_unseen']
        ], [0], 2);
        assert.equal(assessReaderTableSelectionEligibility(snrTable).eligible, true);
        assert.equal(assessReaderCompleteTableEligibility(snrTable).eligible, true);

        // Negative cases must remain strictly blocked
        assert.ok(findReaderTablePasteDuplication('{0,5,−5,−10}{0,5,−5,−10}', { sourceTexts: ['{0,5,−5,−10}{0,5,−5,−10}'] }));
        assert.ok(findReaderTablePasteDuplication('{0,5,−5,5,−5}', { sourceTexts: ['{0,5,−5,5,−5}'] }));
        assert.ok(findReaderTablePasteDuplication('{0,123123,−5}', { sourceTexts: ['{0,123,−5}'] }));
        assert.ok(findReaderTablePasteDuplication('{0,5.55.5,−5}', { sourceTexts: ['{0,5.55.5,−5}'] }));
        // Unbound set (absent from sourceTexts) must remain blocked
        assert.ok(findReaderTablePasteDuplication('{0,5,−5,−10}', { sourceTexts: ['{3,6,9}'] }));
    });

    it('projects leading LaTeXML [0pt][0pt] vertical spacer cleanly (2611.41267) and rejects non-leading/stacked/non-zero variants', () => {
        assert.equal(projectReaderCellTexDisplay('[0pt][0pt] Duration'), 'Duration');
        assert.equal(projectReaderCellTexDisplay('[0pt][0pt] Dysarthria'), 'Dysarthria');
        // Idempotent
        assert.equal(projectReaderCellTexDisplay(projectReaderCellTexDisplay('[0pt][0pt] Duration')), 'Duration');

        // Negative guards: stacked, mid-cell, standalone, non-zero dims, empty remainder stay untouched
        for (const bad of [
            '[0pt][0pt]',
            '[0pt][0pt] [0pt][0pt] Duration',
            'foo [0pt][0pt] bar',
            '[1pt][1pt] Duration'
        ]) {
            assert.equal(projectReaderCellTexDisplay(bad), bad, `must not strip: ${bad}`);
        }
        assert.equal(projectReaderCellTexDisplay('[0pt][0pt] ()'), '[0pt][0pt]');

        // Complete table with [0pt][0pt] divider rows becomes eligible and renders cleanly
        const dividerTable = makeCompleteTable([
            ['Model', '0', '1/4', '1/2', '3/4', '1'],
            ['[0pt][0pt] Duration', '[0pt][0pt] Duration', '[0pt][0pt] Duration', '[0pt][0pt] Duration', '[0pt][0pt] Duration', '[0pt][0pt] Duration'],
            ['Gemini 3.8 Flash', '−21.9', '−21.9', '−24.2', '−26.6', '−23.4'],
            ['[0pt][0pt] Dysarthria', '[0pt][0pt] Dysarthria', '[0pt][0pt] Dysarthria', '[0pt][0pt] Dysarthria', '[0pt][0pt] Dysarthria', '[0pt][0pt] Dysarthria'],
            ['Qwen3.5 Omni Plus', '−8.6', '−26.6', '−29.7', '−23.4', '−31.2']
        ], [0], 4);
        assert.equal(assessReaderCompleteTableEligibility(dividerTable).eligible, true);
        const rendered = renderReaderCompleteTable({ tableIndex: 4, completeTable: { sourceTableOrdinal: 4 } }, { tables: [dividerTable] });
        assert.match(rendered.markdown, /\| Duration \|/);
        assert.match(rendered.markdown, /\| Dysarthria \|/);
        assert.doesNotMatch(rendered.markdown, /\[0pt\]\[0pt\]/);
    });
});

describe('Issue 3: HuggingFace >4MB metadata fallback (arxiv:2611.29773 Swindl/S1Arena-MM)', () => {
    const mockValidateUrl = async rawUrl => new URL(rawUrl);
    const jsonResp = (status, body, headers = {}) => ({
        status,
        ok: status >= 200 && status < 300,
        headers: { get: k => headers[String(k).toLowerCase()] ?? null },
        arrayBuffer: async () => Buffer.from(JSON.stringify(body), 'utf8')
    });

    it('falls back to lightweight expand[] metadata + bounded /tree/main listing on >4MB overflow', async () => {
        const requestedUrls = [];
        const requestImpl = async url => {
            requestedUrls.push(url);
            if (url === 'https://huggingface.co/api/datasets/Swindl/S1Arena-MM') {
                const err = new Error('response body 4.0MB exceeds limit');
                err.code = 'RESPONSE_TOO_LARGE';
                throw err;
            }
            if (url.startsWith('https://huggingface.co/api/datasets/Swindl/S1Arena-MM?expand[]=')) {
                return jsonResp(200, {
                    id: 'Swindl/S1Arena-MM',
                    gated: false,
                    private: false,
                    disabled: false,
                    tags: ['license:apache-2.0'],
                    cardData: { license: 'apache-2.0' }
                });
            }
            if (url === 'https://huggingface.co/api/datasets/Swindl/S1Arena-MM/tree/main?recursive=false') {
                return jsonResp(200, [
                    { type: 'file', path: 'README.md' },
                    { type: 'directory', path: 'data' }
                ]);
            }
            if (url === 'https://huggingface.co/api/datasets/Swindl/S1Arena-MM/tree/main/data?recursive=false') {
                return jsonResp(200, [
                    { type: 'file', path: 'data/train-00000-of-00100.parquet' }
                ]);
            }
            throw new Error(`unexpected URL: ${url}`);
        };

        const res = await probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/Swindl/S1Arena-MM', {
            validateUrlImpl: mockValidateUrl,
            requestImpl,
            detectProxyImpl: () => ''
        });
        assert.equal(res.ok, true);
        assert.equal(res.resourceKind, 'dataset');
        assert.equal(res.gated, false);
        assert.equal(res.privateRepo, false);
        assert.equal(res.spdxLicense, 'apache-2.0');
        assert.equal(res.hasDatasetFiles, true);
        assert.equal(res.metadataFallback, 'expand_lightweight');
        assert.equal(res.treeTruncated, undefined);
        assert.equal(requestedUrls.length, 4);
    });

    it('fails closed on gated, disabled, 401/403, or off-host redirects during fallback', async () => {
        // Gated dataset via fallback
        const gatedRes = await probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/org/huge-gated', {
            validateUrlImpl: mockValidateUrl,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url === 'https://huggingface.co/api/datasets/org/huge-gated') {
                    const err = new Error('response body 4.0MB exceeds limit');
                    err.code = 'RESPONSE_TOO_LARGE';
                    throw err;
                }
                return jsonResp(200, { gated: 'manual', private: false, disabled: false, tags: [] });
            }
        });
        assert.equal(gatedRes.ok, true);
        assert.equal(gatedRes.gated, true);
        assert.equal(gatedRes.gatedMode, 'manual');
        assert.equal(gatedRes.hasDatasetFiles, false);

        // Disabled dataset fails closed
        const disabledRes = await probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/org/disabled-ds', {
            validateUrlImpl: mockValidateUrl,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url === 'https://huggingface.co/api/datasets/org/disabled-ds') {
                    const err = new Error('response body 4.0MB exceeds limit');
                    err.code = 'RESPONSE_TOO_LARGE';
                    throw err;
                }
                return jsonResp(200, { gated: false, private: false, disabled: true, tags: [] });
            }
        });
        assert.equal(disabledRes.ok, false);
        assert.equal(disabledRes.error, 'huggingface_repo_disabled');

        // 401 / 403 on fallback fails closed
        const unauthRes = await probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/org/unauth-ds', {
            validateUrlImpl: mockValidateUrl,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url === 'https://huggingface.co/api/datasets/org/unauth-ds') {
                    const err = new Error('response body 4.0MB exceeds limit');
                    err.code = 'RESPONSE_TOO_LARGE';
                    throw err;
                }
                return jsonResp(401, { error: 'Unauthorized' });
            }
        });
        assert.equal(unauthRes.ok, false);
        assert.equal(unauthRes.status, 401);

        // Redirect off huggingface.co fails closed
        const redirectRes = await probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/org/evil-redir', {
            validateUrlImpl: mockValidateUrl,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url === 'https://huggingface.co/api/datasets/org/evil-redir') {
                    const err = new Error('response body 4.0MB exceeds limit');
                    err.code = 'RESPONSE_TOO_LARGE';
                    throw err;
                }
                return jsonResp(302, {}, { location: 'https://evil.example.com/api/datasets/org/evil-redir' });
            }
        });
        assert.equal(redirectRes.ok, false);
        assert.equal(redirectRes.error, 'unexpected_redirect_host');

        // Partial listing (tree/main fails) marks partial/truncated and never fabricates dataset files
        const partialRes = await probeHuggingFaceResourceMetadata('https://huggingface.co/datasets/org/tree-err', {
            validateUrlImpl: mockValidateUrl,
            detectProxyImpl: () => '',
            requestImpl: async url => {
                if (url === 'https://huggingface.co/api/datasets/org/tree-err') {
                    const err = new Error('response body 4.0MB exceeds limit');
                    err.code = 'RESPONSE_TOO_LARGE';
                    throw err;
                }
                if (url.includes('expand[]=')) {
                    return jsonResp(200, { gated: false, private: false, disabled: false, tags: [] });
                }
                return jsonResp(404, { error: 'Not Found' });
            }
        });
        assert.equal(partialRes.ok, true);
        assert.equal(partialRes.hasDatasetFiles, false);
        assert.equal(partialRes.fileListingStatus, 'partial');
        assert.equal(partialRes.treeTruncated, true);
    });
});

describe('Issue 4: multimodal Reader total image payload budget compaction (arxiv:2611.34184)', () => {
    it('re-encodes oversized multi-figure payloads under gateway total byte budget without dropping any figure or mutating sourceSha256', async () => {
        const inputs = [];
        for (let i = 0; i < 9; i += 1) {
            const canvas = createCanvas(1600, 900);
            const ctx = canvas.getContext('2d');
            const imgData = ctx.createImageData(1600, 900);
            for (let p = 0; p < imgData.data.length; p += 4) {
                const v = ((p * 2654435761 + i * 97) >>> 24) & 255;
                imgData.data[p] = v;
                imgData.data[p + 1] = (v * 3 + i * 17) & 255;
                imgData.data[p + 2] = (v * 7 + i * 31) & 255;
                imgData.data[p + 3] = 255;
            }
            ctx.putImageData(imgData, 0, 0);
            const png = canvas.toBuffer('image/png');
            const sourceSha256 = sha(png);
            inputs.push({
                inputId: `figure:${i + 1}:${sourceSha256}`,
                kind: 'figure',
                ordinal: i + 1,
                rawBytes: png,
                assetSha256: sourceSha256,
                url: `https://arxiv.org/html/2611.34184v1/fig${i + 1}.png`
            });
        }
        const preflight = await preflightReaderModelImages(inputs);
        assert.equal(preflight.ready.length, 9);
        const beforeBytes = preflight.ready.reduce((acc, item) => acc + item.modelPayloadBytes, 0);
        assert.ok(beforeBytes > API_READER_MODEL_IMAGE_GATEWAY_TOTAL_BYTES, 'fixture should exceed gateway budget before compaction');

        const compacted = await compactReaderModelImagesForTotalBudget(preflight.ready);
        assert.equal(compacted.length, 9, 'must never drop bound figures');
        const afterBytes = compacted.reduce((acc, item) => acc + item.modelPayloadBytes, 0);
        assert.ok(afterBytes <= API_READER_MODEL_IMAGE_GATEWAY_TOTAL_BYTES, `compacted bytes ${afterBytes} must fit budget`);
        for (let i = 0; i < 9; i += 1) {
            assert.equal(compacted[i].sourceSha256, preflight.ready[i].sourceSha256);
            assert.equal(compacted[i].inputId, preflight.ready[i].inputId);
            const decoded = await loadImage(Buffer.from(compacted[i].base64, 'base64'));
            assert.equal(decoded.width, compacted[i].modelPayloadWidth);
            assert.equal(decoded.height, compacted[i].modelPayloadHeight);
        }
    });

    it('leaves images bit-for-bit untouched when already within total byte budget', async () => {
        const canvas = createCanvas(320, 180);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#336699';
        ctx.fillRect(0, 0, 320, 180);
        const png = canvas.toBuffer('image/png');
        const preflight = await preflightReaderModelImages([{
            inputId: `figure:1:${sha(png)}`,
            kind: 'figure',
            ordinal: 1,
            rawBytes: png,
            assetSha256: sha(png),
            url: 'https://arxiv.org/html/2611.34184v1/small.png'
        }]);
        const compacted = await compactReaderModelImagesForTotalBudget(preflight.ready);
        assert.strictEqual(compacted, preflight.ready);
    });
});

describe('Issue 5: iterative strict JSON duplicate-key scanner prevents V8 RegExp stack overflow (neurips2026-139141)', () => {
    it('handles multi-megabyte base64 JSON payloads without Maximum call stack size exceeded', () => {
        const hugeBase64 = 'A'.repeat(2 * 1024 * 1024);
        const payload = JSON.stringify({
            contract: 'conference-analysis-source',
            figures: [
                { ordinal: 1, base64: hugeBase64, caption: 'escaped \\"quote\\" and \\\\ slash' },
                { ordinal: 2, base64: hugeBase64 }
            ]
        });
        assert.doesNotThrow(() => assertNoDuplicateJsonKeys(payload));
        const parsed = strictJson(Buffer.from(payload, 'utf8'), 'huge-source.json');
        assert.equal(parsed.figures.length, 2);
        assert.equal(parsed.figures[0].base64.length, 2 * 1024 * 1024);
    });

    it('still rejects duplicate JSON keys (including after escaped quotes and nested objects) in both strict-json and conference-analysis-adapter', () => {
        const dupTop = '{"a":1,"a":2}';
        assert.throws(() => strictJson(Buffer.from(dupTop, 'utf8'), 'dup.json'), /重复字段：a/);

        const dupNestedAfterHuge = `{"big":"${'B'.repeat(200000)}\\"still-string\\"","nested":{"x":1,"y":"ok","x":2}}`;
        assert.throws(() => strictJson(Buffer.from(dupNestedAfterHuge, 'utf8'), 'nested.json'), /重复字段：x/);

        // Ensure conference-analysis-adapter readJsonRecord also handles huge files and rejects duplicates
        const fs = require('node:fs');
        const os = require('node:os');
        const path = require('node:path');
        const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'strict-json-huge-'));
        try {
            const okFile = path.join(tmpDir, 'ok.json');
            fs.writeFileSync(okFile, JSON.stringify({ big: 'C'.repeat(2 * 1024 * 1024), ok: true }), { mode: 0o600 });
            const rec = conferenceAdapter.readJsonRecord(okFile);
            assert.equal(rec.value.ok, true);
            assert.equal(rec.value.big.length, 2 * 1024 * 1024);

            const dupFile = path.join(tmpDir, 'dup.json');
            fs.writeFileSync(dupFile, '{"k":1,"k":2}', { mode: 0o600 });
            assert.throws(() => conferenceAdapter.readJsonRecord(dupFile), /duplicate JSON key: k/);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Issue 6: HH:MM:SS clock timestamp guard in findReaderTablePasteDuplication (acmmm2026-3836468)', () => {
    it('accepts genuine clock timestamps (03-20 08:00:00, 00:00:00, 12:30:30, ISO timestamps)', () => {
        for (const clean of [
            '03-20 08:00:00',
            '2026-03-20T08:00:00Z',
            '08:00:00',
            '00:00:00',
            '12:30:30',
            '9:15:15'
        ]) {
            assert.equal(findReaderTablePasteDuplication(clean), null, `expected clean clock timestamp: ${clean}`);
        }
    });

    it('still blocks glued/repeated/malformed clock-like strings', () => {
        for (const bad of [
            '08:00:0008:00:00',
            '08:00:00 08:00:00',
            ':00:00',
            '08:00:00:00',
            '25:00:00',
            '08:60:60',
            '03-21 08:00:00 08:00:00'
        ]) {
            assert.ok(findReaderTablePasteDuplication(bad), `must block glued/malformed timestamp: ${bad}`);
        }
    });
});

