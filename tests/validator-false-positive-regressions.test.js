'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claims = require('../scripts/lib/reader-resource-claims.js');
const { stableFingerprint } = require('../scripts/lib/public-resource-probe.js');
const editorial = require('../scripts/editorial-quality.js');
const { normalizeReaderProseFormatting } = require('../scripts/lib/reader-prose-normalization.js');
const readerFormat = require('../scripts/lib/reader-record-format.js');
const directPages = require('../scripts/lib/historical-direct-page-staging.js');
const { modelImageSourceBytes } = require('../scripts/lib/deep-image-pipeline.js');
const { findReaderTablePasteDuplication } = require('../scripts/lib/reader-tables.js');
const { findGluedDuplicate } = require('../scripts/table-check.js');
const domSpan = require('../scripts/lib/reader-dom-span-projection.js');
const directContext = require('../scripts/lib/direct-rewrite-analysis-context.js');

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

describe('Issue 1: reader-resource-claims negation, upon-request, and competition rule boundaries', () => {
    const sourceText = 'We evaluate submitted systems on synthetic clinical audio without releasing first-party code or model weights.';
    const identity = makeIdentity(sourceText, []);
    const checkSection = (body, kind = 'limitation') => claims.readerResourceClaimIssues(
        { sections: [{ kind, heading: '边界与复现', body }] },
        identity,
        sourceText
    );
    const checkImplSpec = openSourceArtifacts => claims.readerResourceClaimIssues(
        {
            sections: [{ kind: 'limitation', heading: '边界', body: '当前材料未见公开链接。' }],
            implementationSpecs: { openSourceArtifacts }
        },
        identity,
        sourceText
    );

    it('accepts exact History Batch 1 false-positive excerpts (2612.05183, 2612.07711, 2611.39970)', () => {
        // arxiv:2612.05183 (/sections/5/body and /implementationSpecs)
        assert.deepEqual(
            checkSection('复现前提分为三件不同的事，代码尚未进入公开仓库，可按请求获取，权重若发布只限该角色且延续开放轨道限制并禁用于真人肖像，数据中角色与授权资产及合成语音不可再分发。'),
            []
        );
        assert.deepEqual(
            checkImplSpec('原文说明代码尚未进入公开仓库，可按请求获取，角色与授权引擎资产及合成语音不可再分发，复现需自建自有角色并按附录流程重走渲染与训练。'),
            []
        );

        // arxiv:2612.07711 (/sections/5/body)
        assert.deepEqual(
            checkSection('附录给出 80 维物理字典、518 维包络字典、20 维已选清单与容量预算表，所给材料未见可确认可达的代码仓库、权重或数据链接，原文提及的 Zenodo 制品无可用地址核验，应表述为未公开可运行系统。'),
            []
        );

        // arxiv:2611.39970 (/sections/1/body)
        assert.deepEqual(
            checkSection(
                '所有参赛系统须使用经批准的开放权重模型，满足权重公开可得、检查点固定可复现、附有模型卡或技术报告、正向通过参数量在预算之内四项条件。',
                'method_overview'
            ),
            []
        );
    });

    it('accepts honest negation and upon-request variants without claiming public availability', () => {
        const cleanCases = [
            '代码暂未上传至公开仓库，权重未公开。',
            '代码未托管于公开仓库，复现需自行实现。',
            '代码按请求可获取，暂未开源。',
            '代码仅经合理请求后可获取。',
            'The code is available upon reasonable request.',
            'The code is available on request.',
            '原文未见公开仓库与可下载权重。',
            '本文未公开可下载权重或可访问代码仓库。',
            '原文提及的 Zenodo 制品无可用地址核验，应表述为未公开可用系统。'
        ];
        for (const text of cleanCases) {
            assert.deepEqual(checkSection(text), [], `expected clean: ${text}`);
        }
    });

    it('still fails closed on genuine positive claims, contrasts, double negations, and rule abuse', () => {
        const mustFailCases = [
            // Genuine positive availability claims
            '本文代码已开源。',
            '模型权重公开可得。',
            '论文提供可运行代码仓库，现已可用。',
            'GitHub 仓库已发布，权重可下载。',
            '代码已进入公开仓库。',
            'The code is available on GitHub.',
            'The code is publicly available upon request.',
            // Contrast and conjunction bypass attempts
            '代码尚未进入公开仓库并已开源。',
            '代码尚未进入公开仓库，但权重已公开。',
            '所给材料未见可确认可达的代码仓库，但代码已开源。',
            '所给材料未见可确认可达的代码仓库并已公开。',
            '本文未公开，但权重可下载。',
            '本文未公开代码且权重可下载。',
            // Double negation bypass attempts
            '并非代码尚未进入公开仓库。',
            '并非未见可确认可达的代码仓库。',
            '并非本文未公开可下载权重。',
            '并非仅按请求可获取，代码可获取。',
            // First-party / quoted / retracted abuse of competition-rule pattern
            '本文模型满足权重公开可得等四项条件。',
            '所有参赛系统须使用本文已开源模型，满足权重公开可得等四项条件。',
            '所有参赛系统须使用经批准的开放权重模型，满足权重公开可得等条件，本文权重也已公开。',
            '“所有参赛系统须使用经批准的开放权重模型，满足权重公开可得等条件”这一说法不成立。'
        ];
        for (const text of mustFailCases) {
            const issues = checkSection(text);
            assert.ok(issues.length > 0, `expected failure (fail-closed): ${text}`);
        }
    });

    it('never lets competition-rule exemption bypass an unavailable URL window', () => {
        const url = 'https://huggingface.co/example-org/demo-weights';
        const srcWithUrl = `Our model weights are available at ${url}.`;
        const identityWithUnavail = makeIdentity(srcWithUrl, [{
            type: 'model',
            originalUrl: url,
            sourceQuote: srcWithUrl,
            availability: 'unavailable'
        }]);
        const body = `所有参赛系统须使用经批准的开放权重模型，满足 ${url} 权重公开可得等四项条件。`;
        const issues = claims.readerResourceClaimIssues(
            { sections: [{ kind: 'method_overview', heading: '规则', body }] },
            identityWithUnavail,
            srcWithUrl
        );
        assert.ok(issues.length > 0, 'unavailable URL window must remain fail-closed');
    });
});

describe('Issue 2: quantitative_chinese_numeral allows qualitative modality compounds under structured-pipeline', () => {
    const structuredOpts = { editorialProfile: readerFormat.STRUCTURED_EDITORIAL };

    it('does not flag 单/双/两/二/三/四/多模态 and preserves spacing during prose normalization', () => {
        const prose = 'DepM3 以三模态Mamba 与四模态融合机制对照两模态和二模态基线，同时对比单模态、双模态与多模态架构。';
        assert.deepEqual(editorial.findQuantitativeChineseNumerals(prose, structuredOpts), []);
        const formatted = normalizeReaderProseFormatting(prose, [], structuredOpts);
        assert.equal(
            formatted,
            'DepM3 以三模态 Mamba 与四模态融合机制对照两模态和二模态基线，同时对比单模态、双模态与多模态架构。'
        );
        assert.deepEqual(editorial.findQuantitativeChineseNumerals(formatted, structuredOpts), []);
    });

    it('still flags genuine quantitative Chinese numerals and numeric modality counts', () => {
        const mustFlag = [
            ['推理加速三倍。', '三倍'],
            ['在三个数据集上评测。', '三个数据集'],
            ['重复三次实验取均值。', '三次'],
            ['编码器共五层。', '五层'],
            ['单卡训练十小时。', '十小时'],
            ['融合三个模态特征。', '三个'],
            ['涵盖三种模态输入。', '三种'],
            ['扩展至五模态框架。', '五模态'],
            ['包含十三模态分支。', '十三模态']
        ];
        for (const [text, expectedMatch] of mustFlag) {
            const findings = editorial.findQuantitativeChineseNumerals(text, structuredOpts);
            assert.ok(
                findings.some(item => item.match === expectedMatch),
                `expected "${expectedMatch}" to be flagged in "${text}", got ${JSON.stringify(findings)}`
            );
        }
    });

    it('keeps legacy/cold-replay profiles unchanged for 三模态', () => {
        const legacyFindings = editorial.findQuantitativeChineseNumerals('三模态融合模型');
        assert.deepEqual(legacyFindings.map(item => item.match), ['三模态']);
    });
});

describe('Issue 3: linear base64 validation avoids RangeError stack overflow on >5MB assets (arxiv:2612.15424)', () => {
    it('stageDirectPages accepts a 5.2MB base64 PNG asset without stack overflow and rejects malformed base64', t => {
        const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'base64-stack-test-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const item = {
            paperId: 'arxiv:2612.15424',
            runId: '11111111-1111-4111-8111-111111111111',
            route: { kind: 'arxiv-fresh-fetch', arxivId: '2612.15424' },
            projectionSha256: sha('projection'),
            pages: [{
                pageKey: `page:${sha('one')}`,
                pagePath: 'content/posts/one.md',
                primaryUrl: 'https://example.test/one/',
                cohortDate: '2026-12-14',
                scope: { type: 'daily', key: '2026-12-14' },
                pageContentSha256: sha('old-page'),
                mapping: 'frozen-single-arxiv-identity-hint',
                historicalArxivLink: { arxivId: '2612.15424' }
            }]
        };
        const reader = 'READER_CONTENT';
        const analysis = {
            directPaperId: item.paperId,
            title: 'OmniSyntax',
            analysis: 'CANONICAL',
            apiReaderArticle: reader,
            apiReaderArticleSha256: sha(reader)
        };
        const sourceDescriptor = {
            kind: item.route.kind,
            paperId: item.paperId,
            generation: 1,
            sourceId: item.route.arxivId,
            textSha256: sha('text'),
            structuredArtifactsSha256: sha('artifacts'),
            pdfSha256: sha('pdf'),
            sourceManifestSha256: sha('manifest'),
            sourceBinding: { proof: 'bound' },
            sourceRunIdentitySha256: sha('source run'),
            sourceSnapshotSha256: sha('snapshot')
        };
        const artifact = {
            paperId: item.paperId,
            runId: item.runId,
            route: item.route.kind,
            analysisFileSha256: sha('analysis file'),
            analysisRecordSha256: directPages.stableHash(analysis),
            sourceSnapshotSha256: sourceDescriptor.sourceSnapshotSha256,
            sourceGeneration: 1,
            sourceManifestSha256: sourceDescriptor.sourceManifestSha256,
            sourceTextSha256: sourceDescriptor.textSha256,
            sourcePdfSha256: sourceDescriptor.pdfSha256,
            sourceRunIdentitySha256: sourceDescriptor.sourceRunIdentitySha256
        };
        const abstract = 'Sealed abstract.';
        const metadataSidecar = {
            contract: 'historical-arxiv-publication-metadata-v1',
            paperId: item.paperId,
            manifestSha256: sha('sidecar'),
            atomResponseSha256: sha('atom'),
            metadataRecordSha256: sha('meta'),
            abstractSha256: sha(abstract),
            entryVersion: 1,
            entryUpdatedAt: '2026-01-01T00:00:00.000Z',
            publishedAt: '2025-12-31T00:00:00.000Z',
            observedAt: '2026-01-03T00:00:00.000Z',
            sourceId: item.route.arxivId,
            querySourceId: item.route.arxivId,
            sourceCapturedAt: '2026-01-02T00:00:00.000Z',
            sourceEarliestCapturedAt: '2026-01-02T00:00:00.000Z',
            sourceLatestCapturedAt: '2026-01-02T00:00:00.000Z',
            sourceName: `https://export.arxiv.org/api/query?id_list=${item.route.arxivId}&max_results=1`,
            sourceManifestSha256: sourceDescriptor.sourceManifestSha256,
            sourceSnapshotSha256: sourceDescriptor.sourceSnapshotSha256,
            sourceTextSha256: sourceDescriptor.textSha256,
            generation: 1
        };
        const publicationSource = {
            ...require('../scripts/lib/protocol-codec.js').recordHeader(
                directPages.PUBLICATION_SOURCE_CONTRACT,
                'historical-direct-publication-source'
            ),
            paperId: item.paperId,
            sourceSnapshotSha256: sourceDescriptor.sourceSnapshotSha256,
            sourceTextSha256: sourceDescriptor.textSha256,
            abstract,
            abstractSha256: sha(abstract),
            metadataSidecar
        };

        // Exact byte length of arxiv:2612.15424 Figure 10 (3,918,210 bytes -> 5,224,280 base64 chars)
        const largeBytes = Buffer.alloc(3918210, 0x42);
        const largeBase64 = largeBytes.toString('base64');
        assert.equal(largeBase64.length, 5224280);

        const staged = directPages.stageDirectPages({
            item,
            sourceDescriptor,
            publicationSource,
            artifact,
            analysis,
            directory: path.join(root, 'ok'),
            stagingInputSha256: sha('input'),
            stagingBindingSha256: sha('binding'),
            dependencies: {
                rendererImplementationSha256: () => sha('renderer-v1'),
                assertCompleteAnalysis: () => {},
                renderDirectPage: () => ({
                    markdown: '---\ndate: 2026-12-14\n---\nREADER_CONTENT',
                    assets: [{
                        path: 'static/images/papers/2026-12-14/fig10.png',
                        base64: largeBase64
                    }]
                })
            }
        });
        assert.equal(staged.assets.length, 1);
        assert.equal(staged.assets[0].size, 3918210);

        // Malformed base64 values must still be rejected
        for (const badBase64 of ['AAA', 'AA=A', 'A===', 'AAAA!', '====', 'AAAA==']) {
            assert.throws(() => directPages.stageDirectPages({
                item,
                sourceDescriptor,
                publicationSource,
                artifact,
                analysis,
                directory: path.join(root, `bad-${sha(badBase64).slice(0, 8)}`),
                stagingInputSha256: sha('input'),
                stagingBindingSha256: sha('binding'),
                dependencies: {
                    rendererImplementationSha256: () => sha('renderer-v1'),
                    assertCompleteAnalysis: () => {},
                    renderDirectPage: () => ({
                        markdown: '---\ndate: 2026-12-14\n---\nREADER_CONTENT',
                        assets: [{
                            path: 'static/images/papers/2026-12-14/bad.png',
                            base64: badBase64
                        }]
                    })
                }
            }), error => error.code === 'HISTORICAL_DIRECT_PAGE_STAGING_INTEGRITY');
        }
    });

    it('modelImageSourceBytes accepts >5MB valid base64 without stack overflow and rejects malformed base64', () => {
        const largeBytes = Buffer.alloc(3918210, 0x5a);
        const decoded = modelImageSourceBytes({ base64: largeBytes.toString('base64') });
        assert.equal(decoded.length, 3918210);

        for (const badBase64 of ['', 'AAA', 'A===', 'AA=A', 'AAAA!']) {
            assert.throws(
                () => modelImageSourceBytes({ base64: badBase64 }),
                error => error.code === 'READER_IMAGE_SOURCE_INTEGRITY'
            );
        }
    });
});

describe('Issue 4: 3D/4D multiplicative spatial/voxel dimensions are not glued duplications (neurips2026-139123)', () => {
    it('allows legitimate 3D/4D multiplicative dimension cells', () => {
        const cleanCells = [
            '3.0 × 3.0 × 3.0 mm3',
            '0.8 × 0.8 × 0.8 mm3',
            '3.0×3.0×3.0 mm³',
            '3.0 × 3.0 × 3.0 mm^3',
            '3.0×3.0×3.0',
            '4 × 4 × 4',
            '16 × 16 × 16',
            '224 × 224 × 3',
            '3.0 × 3.0 × 3.0 × 3.0',
            '3.0 x 3.0 x 3.0 mm3',
            'box 3.0 × 3.0 × 3.0 mm3',
            '3.0 × 3.0 × 3.0 mm3 (0.8 × 0.8 × 0.8 mm3)'
        ];
        for (const cell of cleanCells) {
            assert.equal(findReaderTablePasteDuplication(cell), null, `expected clean: ${cell}`);
            assert.equal(findGluedDuplicate(cell), null, `table-check expected clean: ${cell}`);
        }
    });

    it('still flags truncated operators, whole-cell/chain pastes, and genuine glued duplications', () => {
        const mustFlag = [
            '3.0×3.0×',
            '3.0 × 3.0 × mm3',
            '3.0 × 3.0 × 3.0 ×',
            '3.0 × 3.0 × 3.0 mm3 3.0 × 3.0 × 3.0 mm3',
            '3.0×3.0×3.0mm33.0×3.0×3.0mm3',
            'Voxel 3.0 × 3.0 × 3.0 mm3 3.0 × 3.0 × 3.0 mm3',
            'Voxel 3.0 × 3.0 × 3.0 mm3；3.0 × 3.0 × 3.0 mm3',
            '16 × 16 × 16 16 × 16 × 16',
            '16×16×1616×16×16',
            '3.0 × 3.0 × 3.03.0',
            '3.03.0 × 3.0',
            '3.0 ×× 3.0 × 3.0',
            '3.0 × 3.0 × 3.0 mm3mm3',
            '12.3%12.3%',
            '3.0mm3.0mm',
            '10ms10ms',
            '3.0 × 3.0 × 3.0 × 3.0 × 3.0 × 3.0'
        ];
        for (const cell of mustFlag) {
            assert.match(
                String(findReaderTablePasteDuplication(cell) || ''),
                /粘连复写/,
                `expected glued-duplication error: ${cell}`
            );
        }
        assert.equal(findGluedDuplicate('3.03.0 × 3.0'), '3.03.0');
    });
});

describe('Issue 5: reader-dom-span-projection resolves direct-rewrite arxiv-fresh-fetch provenance (2612.05214)', () => {
    function buildDirectSpanFixture() {
        const sourceText = 'HTML table with Vowels colspan label row and measurements.';
        const sourceSha256 = sha(sourceText);
        const headerSha = sha('header-cell');
        const labelSha = sha('vowels-colspan-cell');
        const valSha = sha('data-cell');
        const tableDomSha = sha('source-table-1');
        const table = {
            ordinal: 1,
            recoveryStatus: 'complete',
            sourceDomSha256: tableDomSha,
            matrix: [
                ['Class', 'Precision', 'Recall', 'F1'],
                ['Vowels', 'Vowels', 'Vowels', 'Vowels'],
                ['/a/', '91.2', '90.4', '90.8']
            ],
            cells: [
                { row: 0, column: 0, rowspan: 1, colspan: 1, text: 'Class', sourceDomSha256: headerSha },
                { row: 0, column: 1, rowspan: 1, colspan: 1, text: 'Precision', sourceDomSha256: headerSha },
                { row: 0, column: 2, rowspan: 1, colspan: 1, text: 'Recall', sourceDomSha256: headerSha },
                { row: 0, column: 3, rowspan: 1, colspan: 1, text: 'F1', sourceDomSha256: headerSha },
                { row: 1, column: 0, rowspan: 1, colspan: 4, text: 'Vowels', sourceDomSha256: labelSha },
                { row: 2, column: 0, rowspan: 1, colspan: 1, text: '/a/', sourceDomSha256: valSha },
                { row: 2, column: 1, rowspan: 1, colspan: 1, text: '91.2', sourceDomSha256: valSha },
                { row: 2, column: 2, rowspan: 1, colspan: 1, text: '90.4', sourceDomSha256: valSha },
                { row: 2, column: 3, rowspan: 1, colspan: 1, text: '90.8', sourceDomSha256: valSha }
            ]
        };
        const structuredArtifacts = {
            sourceKind: 'arxiv_html',
            flattenedTextSha256: sourceSha256,
            payloadSha256: sha('artifacts-payload'),
            tables: [table]
        };
        const renderedTable = {
            header: ['Class', 'Precision', 'Recall', 'F1'],
            rows: [
                ['Vowels', '', '', ''],
                ['/a/', '91.2', '90.4', '90.8']
            ]
        };
        const cellBindings = [
            { renderedRow: 0, renderedColumn: 0, sourceRow: 0, sourceColumn: 0, renderedText: 'Class', sourceText: 'Class', sourceDomSha256: headerSha },
            { renderedRow: 0, renderedColumn: 1, sourceRow: 0, sourceColumn: 1, renderedText: 'Precision', sourceText: 'Precision', sourceDomSha256: headerSha },
            { renderedRow: 0, renderedColumn: 2, sourceRow: 0, sourceColumn: 2, renderedText: 'Recall', sourceText: 'Recall', sourceDomSha256: headerSha },
            { renderedRow: 0, renderedColumn: 3, sourceRow: 0, sourceColumn: 3, renderedText: 'F1', sourceText: 'F1', sourceDomSha256: headerSha },
            { renderedRow: 1, renderedColumn: 0, sourceRow: 1, sourceColumn: 0, renderedText: 'Vowels', sourceText: 'Vowels', sourceDomSha256: labelSha },
            { renderedRow: 1, renderedColumn: 1, sourceRow: 1, sourceColumn: 1, renderedText: '', sourceText: 'Vowels', sourceDomSha256: labelSha },
            { renderedRow: 1, renderedColumn: 2, sourceRow: 1, sourceColumn: 2, renderedText: '', sourceText: 'Vowels', sourceDomSha256: labelSha },
            { renderedRow: 1, renderedColumn: 3, sourceRow: 1, sourceColumn: 3, renderedText: '', sourceText: 'Vowels', sourceDomSha256: labelSha },
            { renderedRow: 2, renderedColumn: 0, sourceRow: 2, sourceColumn: 0, renderedText: '/a/', sourceText: '/a/', sourceDomSha256: valSha },
            { renderedRow: 2, renderedColumn: 1, sourceRow: 2, sourceColumn: 1, renderedText: '91.2', sourceText: '91.2', sourceDomSha256: valSha },
            { renderedRow: 2, renderedColumn: 2, sourceRow: 2, sourceColumn: 2, renderedText: '90.4', sourceText: '90.4', sourceDomSha256: valSha },
            { renderedRow: 2, renderedColumn: 3, sourceRow: 2, sourceColumn: 3, renderedText: '90.8', sourceText: '90.8', sourceDomSha256: valSha }
        ];
        const binding = {
            tableIndex: 1,
            sourceType: 'artifact_table',
            sourceTableOrdinal: 1,
            sourceTableDomSha256: tableDomSha,
            cellBindings
        };
        const apiReaderPlan = { tableBindings: [binding], formulaBindings: [] };
        const planSha256 = stableFingerprint(apiReaderPlan);
        const runId = 'acc4cbea-0eef-48da-ae2e-791ada375dbf';
        const sourceSnapshotSha256 = sha('source-snapshot');
        const sourceManifestSha256 = sha('source-manifest');
        const provenance = {
            contract: 'fresh-source-analysis-v1',
            runId,
            sourceSha256,
            structuredArtifactsSha256: structuredArtifacts.payloadSha256,
            sourceSnapshotSha256,
            sourceGeneration: 1,
            sourceManifestSha256,
            sourceOnly: true,
            oldGeneratedTextIncluded: false
        };
        const paper = {
            directPaperId: 'arxiv:2612.05214',
            arxivId: '2612.05214',
            sourceSha256,
            apiReaderPlan,
            apiReaderPlanSha256: planSha256,
            freshRewriteProvenance: structuredClone(provenance),
            analysisManifest: {
                freshRewriteProvenance: structuredClone(provenance),
                sourceAcquisition: {
                    sourceSha256,
                    structuredArtifactsSha256: structuredArtifacts.payloadSha256
                },
                stages: {
                    apiReaderArticle: { planSha256 }
                }
            }
        };
        const sourceDetails = {
            paperId: 'arxiv:2612.05214',
            source: 'html',
            sourceId: '2612.05214',
            text: sourceText,
            structuredArtifacts
        };
        const scopeIdentity = {
            paperId: 'arxiv:2612.05214',
            runId,
            route: 'arxiv-fresh-fetch',
            sourceDetails,
            sourceSha256,
            structuredArtifactsSha256: structuredArtifacts.payloadSha256,
            sourceSnapshotSha256,
            sourceGeneration: 1,
            sourceManifestSha256,
            readerAttemptsDir: path.join(os.tmpdir(), 'direct-span-test-attempts')
        };
        return { paper, binding, renderedTable, blankCell: cellBindings[5], scopeIdentity };
    }

    it('accepts blank colspan continuation cells inside active direct-rewrite arxiv-fresh-fetch scope', () => {
        const { paper, binding, renderedTable, blankCell, scopeIdentity } = buildDirectSpanFixture();
        const ok = directContext.withDirectRewriteAnalysisSource(scopeIdentity, () =>
            domSpan.withSavedPaper(paper, () =>
                domSpan.savedCellMatches(paper, binding, blankCell, '', renderedTable)
            )
        );
        assert.equal(ok, true);
    });

    it('fails closed on provenance mismatch, non-html source, wrong route, cross-paper, or deleted value', () => {
        // 1. Provenance runId mismatch
        {
            const { paper, binding, renderedTable, blankCell, scopeIdentity } = buildDirectSpanFixture();
            paper.freshRewriteProvenance.runId = '11111111-1111-4111-8111-111111111111';
            paper.analysisManifest.freshRewriteProvenance.runId = '11111111-1111-4111-8111-111111111111';
            const ok = directContext.withDirectRewriteAnalysisSource(scopeIdentity, () =>
                domSpan.withSavedPaper(paper, () =>
                    domSpan.savedCellMatches(paper, binding, blankCell, '', renderedTable)
                )
            );
            assert.equal(ok, false);
        }
        // 2. Non-HTML source
        {
            const { paper, binding, renderedTable, blankCell, scopeIdentity } = buildDirectSpanFixture();
            scopeIdentity.sourceDetails.source = 'pdf';
            const ok = directContext.withDirectRewriteAnalysisSource(scopeIdentity, () =>
                domSpan.withSavedPaper(paper, () =>
                    domSpan.savedCellMatches(paper, binding, blankCell, '', renderedTable)
                )
            );
            assert.equal(ok, false);
        }
        // 3. Cross-paper mismatch
        {
            const { paper, binding, renderedTable, blankCell, scopeIdentity } = buildDirectSpanFixture();
            paper.directPaperId = 'arxiv:2612.99999';
            const ok = directContext.withDirectRewriteAnalysisSource(scopeIdentity, () =>
                domSpan.withSavedPaper(paper, () =>
                    domSpan.savedCellMatches(paper, binding, blankCell, '', renderedTable)
                )
            );
            assert.equal(ok, false);
        }
        // 4. Deleted numeric cell must NEVER pass as blank colspan
        {
            const { paper, binding, renderedTable, scopeIdentity } = buildDirectSpanFixture();
            const numCell = binding.cellBindings[9]; // 91.2
            const ok = directContext.withDirectRewriteAnalysisSource(scopeIdentity, () =>
                domSpan.withSavedPaper(paper, () =>
                    domSpan.savedCellMatches(paper, binding, numCell, '', renderedTable)
                )
            );
            assert.equal(ok, false);
        }
        // 5. Provenance differs between paper and analysisManifest
        {
            const { paper, binding, renderedTable, blankCell, scopeIdentity } = buildDirectSpanFixture();
            paper.analysisManifest.freshRewriteProvenance.sourceGeneration = 2;
            const ok = directContext.withDirectRewriteAnalysisSource(scopeIdentity, () =>
                domSpan.withSavedPaper(paper, () =>
                    domSpan.savedCellMatches(paper, binding, blankCell, '', renderedTable)
                )
            );
            assert.equal(ok, false);
        }
    });
});

describe('Batch 1 校验误报精准回归（数学权重、比较单位、架构箭头链）', () => {
    function buildEmptyResourceIdentity(sourceText) {
        const body = {
            contract: 'api-reader-resource-identity-v1',
            resources: [],
            sourceTextSha256: crypto.createHash('sha256').update(sourceText).digest('hex')
        };
        return {
            ...body,
            identitySha256: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')
        };
    }

    it('Area 2.1: 数学/DSP/标量引导权重不误报为开源模型权重，真模型权重发布声明仍严格阻断', () => {
        const claims = require('../scripts/lib/reader-resource-claims.js');
        const sourceText = 'We define a weighted average and compare MSE-optimal guidance weights against published guidance weights.';
        const identity = buildEmptyResourceIdentity(sourceText);

        // Positive cases (real Batch 1 excerpts from 2611.29996 & 2611.34801 + math/DSP weights)
        const safeDraft = {
            readerTitle: '引导权重与加权统计分析',
            oneSentenceThesis: '论文分析不同标量权重对估计误差的影响。',
            sections: [
                {
                    kind: 'method',
                    body: '分子为加权求和，分母为可用权重求和，商经四舍五入取整。'
                        + '\n\n#### 逐噪声的最优权重与已发布权重的反向落差\n'
                        + '下图把每个模型对的均方误差最优权重与已发布权重连成一根竖线，分组覆盖图文生成、自动引导与类别条件等做法，横轴为模型与数据集分组，纵轴为权重数值，虚线为 1。'
                        + '\n\n子图（c）用对数纵轴展示速度空间每隐变量坐标误差，已发布权重在全部 40 步都高于不引导情形，最高达 4 倍。'
                        + '已发布权重远大于 1，则是把预测推离均值以补回缺失的方差。'
                        + '\n\n滤波器可用的最优权重系数由最小二乘求得，注意力权重分布随频带变化。'
                }
            ],
            implementationSpecs: {
                training: '十一套模型均沿用各自发布采样器与默认步数，SD 3.5 Medium 用 Euler 40 步，已发布权重从 1 到 7.5 不等，方差匹配权重由闭式二次方程求解。'
            }
        };
        assert.deepEqual(claims.readerResourceClaimIssues(safeDraft, identity, sourceText), []);

        // Negative cases: genuine model/checkpoint weight availability claims MUST still be blocked
        const mustReject = [
            '本文模型权重已开源。',
            '本文已发布权重。',
            '预训练权重已发布在 HuggingFace。',
            '微调权重当前可用，可直接加载推理。',
            '已发布权重可在 GitHub 下载。',
            '最优权重已开源可下载。',
            '分子为加权求和，分母为可用权重求和，同时本文模型权重已公开。',
            '模型权重从 1 到 7.5 不等且已发布。'
        ];
        for (const text of mustReject) {
            const badDraft = {
                readerTitle: '测试',
                oneSentenceThesis: '测试。',
                sections: [{ kind: 'method', body: text }]
            };
            const issues = claims.readerResourceClaimIssues(badDraft, identity, sourceText);
            assert.ok(issues.length > 0, `真模型权重声明必须被阻断：${text}`);
        }
    });

    it('Area 2.2: comparison_unit_missing 识别 pp 单位、TeX 下标层号与日历月份，仍拦截缺单位比较', () => {
        const { findMissingComparisonUnits } = require('../scripts/editorial-quality.js');
        const opts = { editorialProfile: 'structured-pipeline' };

        // Positive cases (real Batch 1 excerpts from 2611.29871 & 2611.27215)
        const safeSentences = [
            '早期检查点显示，两种标准化在主 EER 上相差 0.15 至 0.18 pp，在 A14 EER 上相差 1.1 至 1.4 pp，说明输入归一方式本身会改变分数。',
            '下表完整给出 XEUS 在 10 种测试条件下的最优层位置与 \\(L{10}\\) 的 EER 以及与最后一层和开发集选择层的配对差距，同时给出域外 A14 攻击的最优层与差距，是判断层漂移的核心证据。',
            '下表给出 \\(L_{10}\\) 的 EER 与最后一层差距。',
            '版本演进显示头部误差在收窄，领先系统错误率从 5 月与 6 月的 1.95% 降至 8 月的 0.53% 与 9 月的 0.44%，10 月 ARCAS 以 0.07% 接棒，相对上一代减少 84%。'
        ];
        for (const sentence of safeSentences) {
            assert.deepEqual(findMissingComparisonUnits(sentence, opts), [], `不应误报 comparison_unit_missing：${sentence}`);
        }

        // Negative cases: truly unitless comparisons MUST still fail
        const mustFail = [
            '早期检查点显示，两种标准化在 A14 EER 上相差 1.1 至 1.4，说明输入归一方式本身会改变分数。',
            '模型在主测试集上的 WER 提升了 1.2。',
            '在 A14 EER 上相差 2.5。',
            '领先系统错误率从 5 月的 1.95% 降至 8 月的 5.3。',
            '模型 EER 从 12.4 降至 8.3。',
            '该方案在主测试集上 1.1 vs 1.4 pp。'
        ];
        for (const sentence of mustFail) {
            const findings = findMissingComparisonUnits(sentence, opts);
            assert.ok(findings.length > 0, `缺单位比较必须被拦截：${sentence}`);
        }
    });

    it('Area 2.3: reader-tables 允许合法 3+ 级架构箭头演进链并仍拦截粘连复写与截断箭头', () => {
        const { findReaderTablePasteDuplication } = require('../scripts/lib/reader-tables.js');

        // Positive cases (real Batch 1 2612.01910 + variants)
        const safeCells = [
            '8→16→16',
            '24→48→64→64→96',
            '64→128→128',
            '16→16→32',
            '8 -> 16 -> 16',
            '64->128->128',
            '8\\rightarrow 16\\rightarrow 16',
            'Channels: 8→16→16'
        ];
        for (const cell of safeCells) {
            assert.equal(findReaderTablePasteDuplication(cell), null, `合法箭头演进链不应误报：${cell}`);
        }

        // Negative cases: whole-cell pastes, truncated arrows, repeated chains, glued numbers MUST fail
        const badCells = [
            '→16→16',
            '16→16→',
            '8→16→16→',
            '8→16→168→16→16',
            '8→16→16 8→16→16',
            '8→16→16, 8→16→16',
            '8→123123',
            '64→128→128/64→128→128'
        ];
        for (const cell of badCells) {
            const err = findReaderTablePasteDuplication(cell);
            assert.ok(err && /粘连复写/.test(err), `非法粘连/截断箭头必须拦截：${cell} -> ${err}`);
        }
    });
});
