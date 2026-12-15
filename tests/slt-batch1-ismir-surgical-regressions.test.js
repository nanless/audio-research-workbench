'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const claims = require('../scripts/lib/reader-resource-claims.js');
const { stableFingerprint } = require('../scripts/lib/public-resource-probe.js');
const tablesApi = require('../scripts/lib/reader-tables.js');
const visibleEvidence = require('../scripts/lib/reader-visible-evidence.js');
const deep = require('../scripts/deep-analyzer.js');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function makeEmptyIdentity(sourceText) {
    const body = {
        contract: 'api-reader-resource-identity-v1',
        sourceTextSha256: sha(sourceText),
        resources: []
    };
    return { ...body, identitySha256: stableFingerprint(body) };
}

function makeCompleteTable(matrix, headerRows = [0], ordinal = 1, { dropCell = null } = {}) {
    const cells = [];
    for (let r = 0; r < matrix.length; r += 1) {
        for (let c = 0; c < matrix[r].length; c += 1) {
            if (dropCell && dropCell.row === r && dropCell.column === c) continue;
            cells.push({
                row: r,
                column: c,
                rowspan: 1,
                colspan: 1,
                header: headerRows.includes(r),
                text: matrix[r][c],
                sourceDomSha256: sha(`tbl:${ordinal}:${r}:${c}:${matrix[r][c]}`)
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

describe('SLT 2026 + Batch 1 + ISMIR 2026 surgical regressions', () => {
    it('Bug 2 & Item 4: reader-resource-claims accepts scalar weight scale, CFG baseline wording, and benchmark composition counts while blocking real claims', () => {
        const sourceText = 'We compare surrogate weight scales, CFG guidance weights, and benchmark systems.';
        const identity = makeEmptyIdentity(sourceText);
        const check = body => claims.readerResourceClaimIssues(
            { sections: [{ kind: 'method_overview', heading: '实验与方法', body }] },
            identity,
            sourceText
        );

        // Positives: slt2026-522, arxiv:2611.27215, arxiv:2611.34801
        const safeExcerpts = [
            '惩罚项同样只用排序，因此不同动态范围的代理可用同一权重尺度扫描。',
            '2026 年 10 月版本覆盖 28 个系统，包括 16 个厂商的 18 个商用条目与 11 个可下载权重系统，其中 pellav2 兼计两类，这 11 个可下载系统不含两款 ARCAS 。',
            '#### 排名与误差计数\n\n2026 年 10 月 29 日版本共列 28 个系统，含 16 个厂商的 18 个商用条目与 11 个可下载权重系统，其中 Pella Research 的 pellav2 兼具商用与开源两类，这 11 个可下载系统不含两款 ARCAS ，两者只以商用条目参评。',
            'ARCAS 290M 与 ARCAS 90M 的权重与代码尚无法确认，榜单中的可下载权重系统不含这两款。',
            '#### 手工调度与我们调度的对照\n\n下面完整原表对比手工调度在已发布权重与我们常数下的表现，均值 \\(w\\) 为采样步平均，可先看区间、线性与 TV-CFG 三者在两种基权重下的 FID 变化，再看我们调度在精度与对齐列的位置。'
        ];
        for (const text of safeExcerpts) {
            assert.deepEqual(check(text), [], `must pass without false positive: ${text}`);
        }

        // Negatives: genuine first-party weight releases & bypass attempts MUST stay blocked
        const mustBlock = [
            '模型权重尺度已开源。',
            '本文已发布权重尺度。',
            '权重尺度可下载。',
            '我们已发布权重并在 TV-CFG 中比较。',
            '我们现已发布权重。',
            '我们在模型库已发布权重。',
            '本文发布包括 16 个厂商的 18 个商用条目与 11 个可下载权重系统。',
            '2026 年 10 月版本覆盖 28 个系统，包括 16 个厂商的 18 个商用条目与 11 个可下载权重系统，且本文模型权重已开源。',
            '榜单中的可下载权重系统包含本文模型。'
        ];
        for (const text of mustBlock) {
            assert.ok(check(text).length > 0, `must strictly reject genuine release claim: ${text}`);
        }
    });

    it('Item 5: method diagram whose algorithm performs head ablation (2612.07640 fig0_method.svg) is allowed in method_overview while real ablation plots remain blocked', () => {
        const makeArtifacts = (caption, url = 'https://arxiv.org/html/2612.07640v2/fig0_method.svg') => ({
            figures: [{
                ordinal: 1,
                label: 'Figure 1:',
                caption,
                recoveryStatus: 'complete',
                sourceDomSha256: sha(caption),
                images: [{ kind: 'external_url', mediaType: 'image/svg+xml', url }]
            }]
        });
        const placement = { figureOrdinal: 1, targetKind: 'method_overview', marker: '[[FIGURE_1]]' };

        // Positive: 2612.07640 Figure 1 method pipeline using head ablation as part of the algorithm
        const methodCaption = 'Figure 1: Head selection and drift repair. (A) On labeled calibration clips, we encode each noisy clip with head h active and ablated. We rank heads by how much ablation raises the true-class log probability against text prototypes, which bypass the audio pipeline. (B) For the selected top K heads, we fit rank-2 drift directions from paired clean and noisy activations. At inference, we project those directions out when encoding noisy audio.';
        assert.doesNotThrow(
            () => deep.validateStructuredFigurePlacement(placement, 0, makeArtifacts(methodCaption)),
            'method diagram with in-algorithm ablation must not be rejected as misplacement'
        );

        // Negative: genuine ablation study/results/of/on/component/title plots MUST still be rejected in method_overview
        for (const badCaption of [
            'Figure 1: Ablation study of head count K on US8K.',
            'Figure 2: Ablation results across six benchmarks.',
            'Figure 3: Ablation of drift projection rank.',
            'Figure 4: Component ablation on noisy speech.',
            'Figure 5: Ablation on calibration set size.',
            'Figure 6: Ablation: impact of removing rank-2 repair.'
        ]) {
            assert.throws(
                () => deep.validateStructuredFigurePlacement(placement, 0, makeArtifacts(badCaption)),
                err => err.code === 'READER_FIGURE_SEMANTIC_MISPLACEMENT',
                `real ablation plot must be rejected in method_overview: ${badCaption}`
            );
        }
    });

    it('Item 6: injectApiReaderFigures injects real figurePlacements even for READER_TEXT_ONLY_ARXIV_IDS (2612.01745) while preserving 0-figure fallback and fail-closed guards', () => {
        const artifacts = {
            figures: [{
                ordinal: 1,
                recoveryStatus: 'complete',
                sourceDomSha256: sha('fig1-2612.01745'),
                label: 'Figure 1:',
                caption: 'Overview of the Gvoice-Turn framework.',
                images: [{
                    kind: 'external_url',
                    mediaType: 'image/jpeg',
                    url: 'https://arxiv.org/html/2612.01745v1/assets/model.jpg'
                }]
            }]
        };
        // Positive: 2612.01745 with valid non-empty figurePlacements + [[FIGURE_1]] injects Figure 1 cleanly
        const withPlacement = deep.injectApiReaderFigures({
            article: '### 统一流式架构\n\n图前导读。\n\n[[FIGURE_1]]\n\n图后解读。',
            plan: {
                sections: [{ kind: 'method_overview', heading: '统一流式架构' }],
                figurePlacements: [{
                    figureOrdinal: 1,
                    targetKind: 'method_overview',
                    marker: '[[FIGURE_1]]',
                    chineseCaption: '分块流式统一架构示意',
                    focusPoints: ['底部按块输入声波', '顶部双头输出文本与状态']
                }]
            }
        }, artifacts, '2612.01745', { textOnly: deep.isReaderTextOnlyPaper({ arxivId: '2612.01745' }) });
        assert.equal(withPlacement.figures.length, 1);
        assert.equal(withPlacement.figures[0].ordinal, 1);
        assert.doesNotMatch(withPlacement.article, /\[\[FIGURE_\d+\]\]/);
        assert.match(withPlacement.article, /assets\/model\.jpg/);

        // Legacy compatibility: textOnly with empty figurePlacements and no markers still passes with 0 figures
        const legacyZero = deep.injectApiReaderFigures(
            { article: '纯文本正文。', plan: { sections: [], figurePlacements: [] } },
            artifacts, '2612.01745', { textOnly: true }
        );
        assert.deepEqual(legacyZero.figures, []);

        // Negative: textOnly with empty figurePlacements and stray [[FIGURE_1]] still fails closed
        assert.throws(() => deep.injectApiReaderFigures(
            { article: '正文 [[FIGURE_1]]', plan: { sections: [], figurePlacements: [] } },
            artifacts, '2612.01745', { textOnly: true }
        ), /未装配的图片标记/);

        // Negative: textOnly with bogus figureOrdinal 99 still fails closed
        assert.throws(() => deep.injectApiReaderFigures({
            article: '### 方法\n\n[[FIGURE_99]]',
            plan: {
                sections: [{ kind: 'method_overview', heading: '方法' }],
                figurePlacements: [{ figureOrdinal: 99, targetKind: 'method_overview', marker: '[[FIGURE_99]]' }]
            }
        }, artifacts, '2612.01745', { textOnly: true }), /不可用的原图 ordinal|未装配的图片标记/);
    });

    it('Item 7: missing DOM cells (2612.10594) fail selection eligibility upfront, and visible header-merged tables throw structured READER_TABLE_COLUMN_IDENTITY_INVALID', () => {
        // 2612.10594: missing DOM cell at (row=2, col=2) MUST be excluded from selection eligibility upfront
        const cleanTable = makeCompleteTable([
            ['Method', 'RTF', 'Time (s)'],
            ['A', '0.12', '1.4'],
            ['B', '0.15', '1.8']
        ], [0], 10);
        const missingCellTable = makeCompleteTable([
            ['Method', 'CER', 'WER'],
            ['A', '1.2', '3.4'],
            ['B', '1.5', '3.9']
        ], [0], 2, { dropCell: { row: 2, column: 2 } });

        assert.equal(tablesApi.assessReaderTableSelectionEligibility(cleanTable).eligible, true);
        const badSel = tablesApi.assessReaderTableSelectionEligibility(missingCellTable);
        assert.equal(badSel.eligible, false);
        assert.ok(badSel.reasonCodes.includes('source_cell_identity_unavailable'));

        // 2611.41822 T3 / 2612.00675 T2 / 2612.01804 T4: assertVisibleSelections throws structured error with ordinal & alternatives
        const mergedHeaderTable = makeCompleteTable([
            ['Metrics[%] (a) Dahlia (full)', 'XACLE ρ 65.1±0.2', 'XACLE r 67.1±0.8'],
            ['(b) w/o loss', '62.0±0.3', '64.1±0.4']
        ], [0], 3);
        const artifacts = { tables: [cleanTable, mergedHeaderTable] };
        const evidence = visibleEvidence.completeArtifactLines({
            tables: [cleanTable, mergedHeaderTable],
            available: [10],
            figures: [],
            formulas: [],
            budget: 4000,
            describe: table => ({ header: `TABLE_${table.ordinal}`, metadata: '', headerRows: table.headerRows })
        });
        assert.throws(
            () => visibleEvidence.assertVisibleSelections({
                tableBindings: [{ tableIndex: 1, completeTable: { sourceTableOrdinal: 3 } }]
            }, evidence, artifacts),
            err => {
                assert.equal(err.code, 'READER_TABLE_COLUMN_IDENTITY_INVALID');
                assert.match(err.message, /tableBindings\[0\] 疑似数据行进入表头/);
                assert.match(err.message, /sourceTableOrdinal=3/);
                assert.match(err.message, /其他可选择原表序号=\[10\]/);
                assert.equal(err.readerIssues?.[0]?.code, tablesApi.READER_SOURCE_TABLE_ISSUE_CODE);
                assert.equal(err.readerIssues?.[0]?.path, '/tableBindings/0');
                assert.equal(err.readerIssues?.[0]?.sourceTableOrdinal, 3);
                return true;
            }
        );
    });

    it('Item 10: wrapped PDF cross-row hyphenation (ismir2026-223 situa-/tional) is flagged upfront while normal hyphenated cells pass', () => {
        const wrappedTable = makeCompleteTable([
            ['Category', 'Definition', 'Examples'],
            ['Function', 'Contextual use case or situa-', 'background music, workout playlist,'],
            ['', 'tional role of the music', 'lullaby']
        ], [0], 1);
        assert.deepEqual(tablesApi.findWrappedHyphenatedPdfTableRow(wrappedTable.matrix, [0]), { row: 1, column: 1 });
        assert.equal(tablesApi.assessReaderTableSelectionEligibility(wrappedTable).eligible, false);
        assert.ok(tablesApi.assessReaderTableSelectionEligibility(wrappedTable).reasonCodes.includes('source_display_cleanup_required'));
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(wrappedTable).eligible, false);
        assert.ok(tablesApi.assessReaderCompleteTableEligibility(wrappedTable).reasonCodes.includes('source_display_cleanup_required'));

        // Negative (must NOT false-positive): normal hyphenated words or non-continuation rows
        const cleanHyphenTable = makeCompleteTable([
            ['Method', 'Architecture', 'WER (%)'],
            ['Model A', 'end-to-end conformer', '4.2'],
            ['Model B', 'self-supervised encoder', '3.9']
        ], [0], 2);
        assert.equal(tablesApi.findWrappedHyphenatedPdfTableRow(cleanHyphenTable.matrix, [0]), null);
        assert.equal(tablesApi.assessReaderTableSelectionEligibility(cleanHyphenTable).eligible, true);
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(cleanHyphenTable).eligible, true);
    });

    it('ACM MM 2026 (acmmm2026-3836468): sealed PDF cross-row hyphenated table is blocked across eligibility, handwritten artifact_table, and source_quotes while clean tables pass', () => {
        const acmmmTable2Matrix = [
            ['Task', 'Model Prediction', 'Ground Truth', 'Result'],
            ['', 'Case 1: Hey, delete my doctor appointment reminder for tomorrow morning at 8 AM!', '', ''],
            ['SFC', 'delete_reminder(content = "doctor appointment", time = "2025-', 'delete_reminder(content = "doctor appointment", time = "2025-', '✓'],
            ['', '03-20 08:00:00")', '03-20 08:00:00")', ''],
            ['SLU', '"intent": "delete_reminder", "slots": { "content": "doctor appoint-', '"intent": "delete_reminder", "slots": { "content": "doctor appoint-', '✗'],
            ['', 'ment" }', 'ment", "time": "2025-03-20 08:00:00" }', '']
        ];
        const wrappedTable2 = makeCompleteTable(acmmmTable2Matrix, [0], 2);
        // Simulate real sealed source where headerRows may be numeric 1 (inferred top header)
        wrappedTable2.headerRows = 1;
        assert.deepEqual(tablesApi.findWrappedHyphenatedPdfTableRow(wrappedTable2.matrix, [0]), { row: 4, column: 1 });
        assert.equal(tablesApi.assessReaderTableSelectionEligibility(wrappedTable2).eligible, false);
        assert.ok(tablesApi.assessReaderTableSelectionEligibility(wrappedTable2).reasonCodes.includes('source_display_cleanup_required'));
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(wrappedTable2).eligible, false);
        assert.ok(tablesApi.assessReaderCompleteTableEligibility(wrappedTable2).reasonCodes.includes('source_display_cleanup_required'));

        // Orphan first-data-row PDF wrap fragment parity with markdown_hugo_gate.py
        const orphanFirstRowTable = makeCompleteTable([
            ['Method', 'Notes', 'Score'],
            ['', 'ments', ''],
            ['Model A', 'complete', '91.2']
        ], [0], 3);
        assert.deepEqual(tablesApi.findWrappedHyphenatedPdfTableRow(orphanFirstRowTable.matrix, [0]), { row: 1, column: 1 });
        assert.equal(tablesApi.assessReaderTableSelectionEligibility(orphanFirstRowTable).eligible, false);
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(orphanFirstRowTable).eligible, false);

        // Multi-row header [0, 1] whose row 1/2 split into hyphenated fragments must still fail completeTable eligibility
        // because renderReaderCompleteTable renders row 0 as Markdown header and rows 1..N as data rows.
        const multiHeaderWrapped = makeCompleteTable([
            ['Task', 'Prediction', 'Result'],
            ['SLU', 'doctor appoint-', '✗'],
            ['', 'ment" }', '']
        ], [0, 1], 4);
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(multiHeaderWrapped).eligible, false);
        assert.ok(tablesApi.assessReaderCompleteTableEligibility(multiHeaderWrapped).reasonCodes.includes('source_display_cleanup_required'));

        // Negative controls: numeric date wrap (2025- / 03-20), clean single-row JSON, and dense rows pass
        const cleanJsonTable = makeCompleteTable([
            ['Task', 'Model Prediction', 'Ground Truth', 'Result'],
            ['SFC', 'delete_reminder(content = "doctor appointment", time = "2025-', 'delete_reminder(content = "doctor appointment", time = "2025-', '✓'],
            ['', '03-20 08:00:00")', '03-20 08:00:00")', ''],
            ['SLU', '"intent": "delete_reminder", "slots": { "content": "doctor appointment" }', '"intent": "delete_reminder", "slots": { "content": "doctor appointment", "time": "2025-03-20 08:00:00" }', '✗']
        ], [0], 5);
        assert.equal(tablesApi.findWrappedHyphenatedPdfTableRow(cleanJsonTable.matrix, [0]), null);
        assert.equal(tablesApi.assessReaderTableSelectionEligibility(cleanJsonTable).eligible, true);
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(cleanJsonTable).eligible, true);

        const denseNonContinuation = makeCompleteTable([
            ['Task', 'Col A', 'Col B', 'Col C'],
            ['Row 1', 'pre-', 'val1', 'ok'],
            ['Row 2', 'fixed', 'val2', 'ok']
        ], [0], 6);
        assert.equal(tablesApi.findWrappedHyphenatedPdfTableRow(denseNonContinuation.matrix, [0]), null);
        assert.equal(tablesApi.assessReaderCompleteTableEligibility(denseNonContinuation).eligible, true);

        // End-to-end compileCurrent=true gate: handwritten artifact_table on wrapped Table 2 MUST NOT bypass
        const codec = require('../scripts/lib/protocol-codec');
        const sample = require('./reader-signed-draft-fixture').fixture({ noFigures: true });
        const buildCurrentDraft = () => {
            const draft = { ...codec.recordHeader('reader-draft', 'reader-draft'), ...structuredClone(sample.draft) };
            delete draft.version;
            const keepKinds = ['background', 'problem', 'method_overview', 'component', 'training',
                'result', 'ablation', 'limitation', 'synthesis'];
            draft.sections = draft.sections.filter(section => keepKinds.includes(section.kind));
            for (const section of draft.sections) {
                section.body = section.body.replace(/\[\[CONCEPT_BRIDGE_\d+\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
                section.body = section.body.split(/\n\n+/).filter(block => !block.startsWith('| 比较条件')).join('\n\n');
            }
            draft.conceptBridges = draft.conceptBridges.slice(0, 2)
                .map((bridge, index) => ({ ...bridge, marker: `[[CONCEPT_BRIDGE_${index + 1}]]` }));
            draft.sections.find(section => section.kind === 'method_overview').body
                += '\n\n[[CONCEPT_BRIDGE_1]]\n\n[[CONCEPT_BRIDGE_2]]';
            draft.tableBindings = draft.tableBindings.slice(0, 1);
            const pad = '补充说明：这一节在核对时还要确认比较对象是否处于同一数据划分，指标是否按同一方向读取，'
                + '失败案例是否覆盖训练、验证和部署三种场景；只有这些前提一致，后续差异才可以归因到方法本身，'
                + '而不是口径或采样噪声。';
            for (const section of draft.sections) section.body += '\n\n' + pad;
            return draft;
        };

        const toMdTable = matrix => [
            `| ${matrix[0].join(' | ')} |`,
            `| ${matrix[0].map(() => '---').join(' | ')} |`,
            ...matrix.slice(1).map(row => `| ${row.join(' | ')} |`)
        ].join('\n');

        const mdWrapped = toMdTable(acmmmTable2Matrix);
        const handwrittenDraft = buildCurrentDraft();
        const problemIdx = handwrittenDraft.sections.findIndex(s => s.kind === 'problem');
        handwrittenDraft.sections[problemIdx].body += `\n\n${mdWrapped}`;
        handwrittenDraft.tableBindings = [
            {
                tableIndex: 1,
                sourceType: 'artifact_table',
                sourceTableOrdinal: 2,
                cellBindings: acmmmTable2Matrix.flatMap((row, r) => row.map((_cell, c) => ({
                    renderedRow: r, renderedColumn: c, sourceRow: r, sourceColumn: c
                }))),
                sourceQuotes: []
            },
            { ...handwrittenDraft.tableBindings[0], tableIndex: 2 }
        ];
        const artifactsWithTable2 = {
            ...structuredClone(sample.sourceDetails.structuredArtifacts),
            tables: [
                ...(sample.sourceDetails.structuredArtifacts?.tables || []),
                wrappedTable2
            ]
        };
        assert.throws(
            () => deep.parseApiReaderArticleResult(JSON.stringify(handwrittenDraft), {
                compileCurrent: true,
                requiredProfile: 'integrated-article',
                requireSourceBindings: true,
                sourceText: sample.sourceDetails.text,
                structuredArtifacts: artifactsWithTable2,
                availableFigureOrdinals: [],
                allowDeterministicQuoteRepair: true,
                allowDeterministicUnsupportedClaimPruning: true
            }),
            err => {
                assert.equal(err.code, 'READER_SOURCE_TABLE_UNRENDERABLE');
                assert.match(err.message, /source_display_cleanup_required/);
                assert.match(err.message, /sourceTableOrdinal=2/);
                assert.ok(Array.isArray(err.readerIssues) && err.readerIssues.length === 2);
                assert.equal(err.readerIssues[0].path, '/tableBindings/0');
                assert.equal(err.readerIssues[1].path, `/sections/${problemIdx}/body`);
                assert.equal(err.readerIssues[1].bindingPath, '/tableBindings/0');
                return true;
            }
        );

        // source_quotes fallback also MUST NOT sneak a broken cross-row hyphenated table past compileCurrent=true
        const sourceQuotesWrappedDraft = buildCurrentDraft();
        sourceQuotesWrappedDraft.sections[problemIdx].body += `\n\n${mdWrapped}`;
        sourceQuotesWrappedDraft.tableBindings = [
            {
                tableIndex: 1,
                sourceType: 'source_quotes',
                sourceTableOrdinal: null,
                cellBindings: [],
                sourceQuotes: ['Case 1: Hey, delete my doctor appointment reminder for tomorrow morning at 8 AM!']
            },
            { ...sourceQuotesWrappedDraft.tableBindings[0], tableIndex: 2 }
        ];
        assert.throws(
            () => deep.parseApiReaderArticleResult(JSON.stringify(sourceQuotesWrappedDraft), {
                compileCurrent: true,
                requiredProfile: 'integrated-article',
                requireSourceBindings: true,
                sourceText: sample.sourceDetails.text + '\nCase 1: Hey, delete my doctor appointment reminder for tomorrow morning at 8 AM!',
                structuredArtifacts: sample.sourceDetails.structuredArtifacts,
                availableFigureOrdinals: [],
                allowDeterministicQuoteRepair: true,
                allowDeterministicUnsupportedClaimPruning: true
            }),
            err => {
                assert.equal(err.code, 'READER_TABLE_WRAPPED_HYPHEN_FRAGMENT');
                assert.equal(err.readerIssues?.[0]?.path, `/sections/${problemIdx}/body`);
                return true;
            }
        );

        // Negative control: clean draft with clean tables still passes compileCurrent=true
        const cleanDraft = buildCurrentDraft();
        const parsedClean = deep.parseApiReaderArticleResult(JSON.stringify(cleanDraft), {
            compileCurrent: true,
            requiredProfile: 'integrated-article',
            requireSourceBindings: true,
            sourceText: sample.sourceDetails.text,
            structuredArtifacts: sample.sourceDetails.structuredArtifacts,
            availableFigureOrdinals: [],
            allowDeterministicQuoteRepair: true,
            allowDeterministicUnsupportedClaimPruning: true
        });
        assert.ok(parsedClean.article.length > 0);
    });
});
