'use strict';

process.env.VERIFY_PROJECT_DISABLE_FILE_LOGS = '1';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { loadPrompt } = require('../scripts/utils.js');
const evidence = require('../scripts/lib/prompt-evidence.js');
const history = require('../scripts/lib/prompt-history.js');
const editorial = require('../scripts/editorial-quality.js');
const contract = require('../scripts/lib/reader-contract.js');
const format = require('../scripts/lib/reader-record-format.js');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const PRE_PHASE_D_BLOBS = [
    {
        stage: 'apiReaderArticle',
        relativePath: 'prompts/current/api-reader-article.md',
        blobOid: '707f3c15bf34b757424f817210bbc804871c9a43',
        wholeSha256: '26e2a1ffb193949b2d28a8fe1141e6770a56d5ef7e8cf67e2aec08c7aefb5aee'
    },
    {
        stage: 'apiReaderRepair',
        relativePath: 'prompts/current/api-reader-repair.md',
        blobOid: 'ecc152ea08f427b3c11d36844843eb7b89daa20b',
        wholeSha256: '7919e6ea2a7db3e73dfa25e670b773af5dbe10bbe0c6f78ff766ca990308850d'
    },
    {
        stage: 'coreSummaryRepair',
        relativePath: 'prompts/current/core-summary-repair.md',
        blobOid: '4572e93355bb30c84da9469dd92130e6a64fc363',
        wholeSha256: '79d415cf205fef6e1fc3d7883b2ae6f3480f4b6883e0bf5c10a165ba212b049c'
    },
    {
        stage: 'primaryAnalysis',
        relativePath: 'prompts/current/deep-analysis.md',
        blobOid: 'c2cf98744768afd4e5834b5ffb338f99dee11120',
        wholeSha256: '89657d9331bca46ee8341752016247a50d3dd7bb2e901afdb541996cf553dd93'
    },
    {
        stage: 'scoringAudit',
        relativePath: 'prompts/current/scoring-audit.md',
        blobOid: '0cd1e4052aef4d756dbce4e48659a0a5086fb897',
        wholeSha256: 'fabac26c99d9f579622d99c15904cbf8679b4ebd8a25faa11299cb958545ecfe'
    }
];

function extractPlaceholders(template) {
    return [...new Set([...String(template).matchAll(/\{([a-z][A-Za-z0-9_]*)\}/g)].map(m => m[1]))].sort();
}

describe('Phase D-2: Predecessor Git blob evidence & prompt-current-records alignment', () => {
    it('registers all 5 pre-Phase-D be263ebb Git blobs sorted in git-prompt-evidence-index.json and resolves them cold', () => {
        const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/lib/git-prompt-evidence-index.json'), 'utf8'));
        const keys = Object.keys(index.blobs);
        assert.deepEqual(keys, [...keys].sort(), 'git-prompt-evidence-index blobs must remain strictly sorted');

        const currentRecords = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/lib/prompt-current-records.json'), 'utf8'));

        for (const item of PRE_PHASE_D_BLOBS) {
            assert.equal(currentRecords.stages[item.stage]?.path, item.relativePath);
            const entry = index.blobs[item.wholeSha256];
            assert.ok(entry, `missing blob registration for ${item.relativePath}`);
            assert.equal(entry.blobOid, item.blobOid);
            assert.ok(entry.paths.includes(item.relativePath));

            const gitBytes = execFileSync(
                'git',
                ['--no-lazy-fetch', '--no-replace-objects', 'cat-file', 'blob', item.blobOid],
                { cwd: ROOT }
            );
            assert.equal(sha(gitBytes), item.wholeSha256);

            const templateSha = history.promptTemplateSha256(gitBytes.toString('utf8'));
            assert.deepEqual(
                evidence.readDeclaredPromptEvidenceBytes(item.relativePath, item.wholeSha256),
                gitBytes
            );
            const stageMatch = evidence.declaredStagePromptTemplateEvidence(item.stage, templateSha);
            assert.ok(stageMatch, `stage ${item.stage} pre-edit template SHA must resolve cold`);
            assert.equal(stageMatch.fileSha256, item.wholeSha256);
            assert.deepEqual(stageMatch.bytes, gitBytes);

            const currentBytes = fs.readFileSync(path.join(ROOT, item.relativePath));
            assert.notEqual(sha(currentBytes), item.wholeSha256, `${item.relativePath} should reflect Phase D-2 upgrades`);
        }
    });

    it('loads all 5 upgraded prompts via loadPrompt(), preserves exact placeholders with zero warnings, and keeps KV prefixes intact', () => {
        const cases = [
            {
                file: 'prompts/current/deep-analysis.md',
                vars: {
                    tagPromptText: 'TAGS',
                    hasFullText: 'FULL',
                    title: 'TITLE',
                    authors: 'AUTHORS',
                    categories: 'cs.SD',
                    arxivId: '2612.00001',
                    textForAnalysis: 'BODY'
                }
            },
            {
                file: 'prompts/current/core-summary-repair.md',
                vars: {
                    title: 'TITLE',
                    arxivId: '2612.00001',
                    textForAnalysis: 'BODY',
                    existingSummary: 'SUMMARY',
                    summaryIssue: 'ISSUE'
                }
            },
            {
                file: 'prompts/current/api-reader-article.md',
                vars: {
                    title: 'TITLE',
                    arxivId: '2612.00001',
                    mechanicalContract: 'CONTRACT',
                    sourceEvidence: 'EVIDENCE',
                    validationFeedback: 'FEEDBACK',
                    previousDraft: '无'
                }
            },
            {
                file: 'prompts/current/api-reader-repair.md',
                vars: {
                    title: 'TITLE',
                    arxivId: '2612.00001',
                    mechanicalContract: 'CONTRACT',
                    sourceEvidence: 'EVIDENCE',
                    repairTargets: 'TARGETS',
                    validationFeedback: 'FEEDBACK',
                    operationProtocol: '无'
                }
            },
            {
                file: 'prompts/current/scoring-audit.md',
                vars: {
                    sourceEvidence: 'EVIDENCE',
                    existingAnalysis: 'ANALYSIS',
                    validationFeedback: 'FEEDBACK'
                }
            }
        ];

        for (const item of cases) {
            const warnings = [];
            const origWarn = console.warn;
            console.warn = (...args) => warnings.push(args.join(' '));
            try {
                const rawTemplate = loadPrompt(item.file, {});
                assert.deepEqual(extractPlaceholders(rawTemplate), Object.keys(item.vars).sort(), item.file);
                const rendered = loadPrompt(item.file, item.vars);
                assert.deepEqual(extractPlaceholders(rendered), [], `${item.file} has unresolved placeholder`);
            } finally {
                console.warn = origWarn;
            }
            // Only the empty-vars probe emits warnings; rendered call with full vars must emit zero warnings
            const warningsOnFull = [];
            console.warn = (...args) => warningsOnFull.push(args.join(' '));
            try {
                loadPrompt(item.file, item.vars);
            } finally {
                console.warn = origWarn;
            }
            assert.deepEqual(warningsOnFull, [], `${item.file} emitted loadPrompt warnings`);
        }

        // Size & KV prefix checks
        assert.ok(fs.statSync(path.join(ROOT, 'prompts/current/api-reader-article.md')).size < 17000);
        const articleRaw = fs.readFileSync(path.join(ROOT, 'prompts/current/api-reader-article.md'), 'utf8');
        assert.ok(articleRaw.lastIndexOf('<paper_input>') / articleRaw.length >= 0.90);
    });
});

describe('Phase D-2: Upgraded prompt content invariants across all 5 templates', () => {
    it('deep-analysis.md & core-summary-repair.md enforce thematic 深读导览, 3-5 headline cap, strict 算术出入, and terminology guardrails', () => {
        for (const file of ['prompts/current/deep-analysis.md', 'prompts/current/core-summary-repair.md']) {
            const text = loadPrompt(file, {});
            assert.match(text, /主题式深读线索/, `${file} must instruct thematic reading cues`);
            assert.match(text, /方法概述和架构\/实验结果\/细节详述/, `${file} must forbid internal analysis headings in 深读导览`);
            assert.match(text, /PDF 节号/, `${file} must forbid PDF section numbers in 深读导览`);
            assert.match(text, /3–5 组核心代表数字/, `${file} must cap quantitative highlights to 3-5 headline numbers`);
            assert.match(text, /LRS2/, `${file} must clarify normal negative results are not arithmetic contradictions`);
            assert.match(text, /Oracle \/ 理论上限.*甲骨文分配/, `${file} must guard oracle translation`);
            assert.match(text, /zero-MOS.*零平均意见分/, `${file} must guard MOS/zero-MOS translation`);
            assert.match(text, /point-wise.*逐点.*点 wise/, `${file} must guard point-wise translation`);
        }
    });

    it('api-reader-article.md & api-reader-repair.md enforce 5,800-8,500 target, pixel cliché ban, focusPoints:[], typography, and anti-repetition', () => {
        for (const file of ['prompts/current/api-reader-article.md', 'prompts/current/api-reader-repair.md']) {
            const text = loadPrompt(file, {});
            assert.match(text, /5,800–8,500 中文字/, `${file} must specify 5,800-8,500 target`);
            assert.match(text, /像素显示\/像素中\/像素分\/像素对应/, `${file} must ban pixel cliché openers`);
            assert.match(text, /structured-pipeline.*\[\]/, `${file} must direct focusPoints: [] under structured-pipeline`);
            assert.match(text, /一模型\/另一模型/, `${file} must forbid vague model evasion`);
            assert.match(text, /h_t.*1×10-5/, `${file} must enforce LaTeX math for subscripts/scientific notation`);
            assert.match(text, /\*\* 中文/, `${file} must forbid broken Chinese bold opener`);
            assert.match(text, /全角标点.*，.*。/, `${file} must enforce full-width Chinese punctuation`);
            assert.match(text, /implementationSpecs/, `${file} must avoid repeating implementationSpecs in closing section`);
            assert.match(text, /甲骨文分配/, `${file} must guard oracle mistranslation`);
            assert.match(text, /零平均意见分/, `${file} must guard zero-MOS mistranslation`);
            assert.match(text, /点 wise/, `${file} must guard point-wise mistranslation`);
        }

        // api-reader-article.md schema example itself uses focusPoints: []
        const articleTemplate = loadPrompt('prompts/current/api-reader-article.md', {});
        assert.match(articleTemplate, /"focusPoints": \[\]/);
        assert.doesNotMatch(articleTemplate, /沿箭头看主路径/);
    });

    it('scoring-audit.md reinforces benchmark-number cross-check and bidirectional available first-party open-source calibration without leaking weights', () => {
        const text = loadPrompt('prompts/current/scoring-audit.md', {});
        assert.match(text, /全面领先\/全指标最优\/无短板/);
        assert.match(text, /available/);
        assert.match(text, /code.*model.*dataset/);
        assert.match(text, /0\.0\/10|误给 `0\.0`/);
        // Blind scoring preserved: zero leaked weight percentages
        assert.doesNotMatch(text, /创新 24%|严谨 18%|实验 22%|B_t\s*=\s*0\.\d/);
    });
});

describe('Phase D-2: Editorial quality tightening (scripts/editorial-quality.js) with 100% cold-replay preservation', () => {
    it('detects AI-cliché pixel figure phrasing while avoiding false positives on genuine CV/image-processing pixel prose and protected regions', () => {
        const positives = [
            '像素显示 5 个方框自左向右连接。',
            '像素中绿色方块为音素 P1 至 P6。',
            '像素中左栏为输入特征，右栏为重建频谱。',
            '像素分为四栏，左侧为输入音频。',
            '六面板像素显示灰色为基线，深蓝为本文方法。',
            '该图像素中横轴为训练小时，纵轴为词错误率。',
            '该图左侧像素显示双分支并行结构。',
            '图中像素对应左右两条收敛曲线。',
            '像素对应上方柱状图的三个条件。',
            '像素对应数值与表 1 保持一致。'
        ];
        for (const text of positives) {
            const direct = editorial.findPixelFigureCliches(text);
            assert.ok(direct.length >= 1, `expected pixel cliché catch for: ${text}`);
            assert.equal(text.slice(direct[0].index, direct[0].index + direct[0].match.length), direct[0].match);

            const strictLang = editorial.findReaderLanguageIssues(text, {
                editorialProfile: format.STRUCTURED_EDITORIAL,
                enforceStrictEditorial: true
            });
            assert.ok(strictLang.some(i => i.code === 'reader_workflow_leakage' && i.reason === 'pixel_figure_cliche'), text);

            // Cold-replay default (enforceStrictEditorial omitted/false) MUST NOT fail!
            const coldLang = editorial.findReaderLanguageIssues(text, {
                editorialProfile: format.STRUCTURED_EDITORIAL
            });
            assert.deepEqual(coldLang, [], `cold replay must not flag: ${text}`);
        }

        // Genuine image/video/CV pixel discussion & masked regions -> ZERO false positives!
        const negatives = [
            '编码器直接从 RGB 像素中提取局部纹理特征。',
            '模型在图像像素中嵌入不可见水印并保持感知质量。',
            '输入图像的像素分辨率为 256×256，在像素空间中计算重建损失。',
            '高分辨率特征图的每个像素对应感受野内的局部区域。',
            '图中比较像素分布与特征分布的差异。',
            '图中所有像素分为前景和背景两类。',
            '图中每个像素对应目标掩码的类别。',
            '像素中混入高斯噪声后，重建质量下降。',
            '`像素显示 5 个方框` 位于行内代码内。',
            '> 像素显示左侧面板为基线。',
            '```text\n像素显示 3 条曲线\n```',
            '原文写道：“像素显示两条曲线”。',
            '| 字段 | 内容 |\n| --- | --- |\n| 图注 | 像素显示两栏 |'
        ];
        for (const text of negatives) {
            assert.deepEqual(editorial.findPixelFigureCliches(text), [], `false positive on: ${text}`);
            assert.deepEqual(
                editorial.findReaderLanguageIssues(text, {
                    editorialProfile: format.STRUCTURED_EDITORIAL,
                    enforceStrictEditorial: true
                }),
                [],
                `strict language false positive on: ${text}`
            );
        }
    });

    it('respects clause negation and MOS bounds in nearestClauseMetricOwner while preserving non-percent metric immunity', () => {
        // Negated & out-of-range MOS values MUST still be caught
        for (const bad of [
            '不是 UTMOS 提升到 3.983，而是 WER 提升。',
            '并非 UTMOS 提升到 3.983，而是 CER 提升。',
            '不能把 UTMOS 提升到 3.983，而是 WER 的结果。',
            'UTMOS 并没有提升到 3.983，但 WER 下降。',
            'UTMOS 提升到 5.01，但词错误率变差。',
            'UTMOS 提升到 30.983，但词错误率变差。',
            'DNSMOS 提升到 6.2，但词错误率变差。',
            'UTMOS 提升到 -2.5，但词错误率变差。'
        ]) {
            assert.ok(editorial.findMissingComparisonUnits(bad).length > 0, `must catch: ${bad}`);
        }

        // Valid affirmative non-percent metrics MUST stay zero-FP
        for (const safe of [
            'UTMOS 提升到 3.983，但词错误率变差。',
            'UTMOS 为 5.000，但 WER 下降。',
            '准确率稳定提升，PSNR 从 26.4 提高到 31.2。',
            'PSNR 达到 32.4，随后在所有基准上准确率提升。',
            'CMOS 降至 -1.5，但 WER 改善。'
        ]) {
            assert.deepEqual(editorial.findMissingComparisonUnits(safe), [], `unexpected FP: ${safe}`);
        }
    });

    it('detects broken Chinese bold openers while allowing valid closed **...** bold spans and protected regions', () => {
        const positives = [
            '** 关键结论：** 这段讨论延迟与显存权衡。',
            '这里强调 ** 中文词** 在长句中的作用。',
            '😀 引言。\n\n模型输出 ** 声学特征** 后送入解码器。'
        ];
        for (const text of positives) {
            const findings = editorial.findBrokenChineseBoldOpeners(text);
            assert.equal(findings.length, 1, text);
            assert.equal(text.slice(findings[0].index, findings[0].index + findings[0].match.length), findings[0].match);
        }

        const negatives = [
            '**问题与瓶颈：** 本文研究音频与文本冲突时的仲裁机制。',
            '**GatherMOS-ZS* 的表现** 优于其余基线。',
            '***核心结论*** 如下：方法在低码率下稳定。',
            '* **重点：** 保持全角中文标点。',
            '**A** 与 **B** 以及 **好** 之间形成对照。',
            '> ** 引用块中的破损加粗**',
            '` ** 行内代码中的加粗** `',
            '| 列 | 说明 |\n| --- | --- |\n| 1 | ** 表内破损** |'
        ];
        for (const text of negatives) {
            assert.deepEqual(editorial.findBrokenChineseBoldOpeners(text), [], `false positive on: ${text}`);
        }
    });

    it('detects known audio/ML mistranslations while respecting metalinguistic negation and protected regions', () => {
        for (const text of [
            '实验采用甲骨文分配作为理论上界对照。',
            '该团队在报告中立下零平均意见分契约。',
            '特征映射通过点 wise 卷积完成通道混合。',
            '编码器引入点wise 门控以降低参数量。'
        ]) {
            const direct = editorial.findKnownMistranslations(text);
            assert.equal(direct.length, 1, text);
            assert.equal(text.slice(direct[0].index, direct[0].index + direct[0].match.length), direct[0].match);

            const strictLang = editorial.findReaderLanguageIssues(text, {
                editorialProfile: format.STRUCTURED_EDITORIAL,
                enforceStrictEditorial: true
            });
            assert.ok(strictLang.some(i => i.code === 'reader_awkward_translation' && i.reason === 'known_mistranslation'), text);

            // Cold replay default stays clean
            assert.deepEqual(
                editorial.findReaderLanguageIssues(text, { editorialProfile: format.STRUCTURED_EDITORIAL }),
                [],
                `cold replay must not flag: ${text}`
            );
        }

        for (const safe of [
            '实验采用 Oracle / 理论上限分配作为上界对照。',
            '该报告提出 zero-MOS 评测契约，不再依赖单次 MOS 均值。',
            '模型采用逐点卷积（point-wise convolution）降低计算量。',
            '术语 oracle 不应译为“甲骨文分配”，point-wise 不要写成“点 wise”。',
            '`甲骨文分配` 与 `零平均意见分` 仅在代码片段出现。'
        ]) {
            assert.deepEqual(editorial.findKnownMistranslations(safe), [], `false positive on: ${safe}`);
        }
    });

    it('detects mixed ASCII comma/period inside running Chinese prose while sparing code, math, URLs, citations, tables, ellipses, and outline ordinals', () => {
        const bad = '模型保留音色,将输入文本转为自然语音. 交互式系统随后逐词流式发声, 并压低首包延迟.';
        const findings = editorial.findMixedAsciiChinesePunctuation(bad);
        assert.deepEqual(findings.map(f => f.reason), ['mixed_ascii_comma', 'mixed_ascii_period', 'mixed_ascii_comma']);
        for (const f of findings) {
            assert.equal(bad.slice(f.index, f.index + f.match.length), f.match);
        }

        const safeCases = [
            '正常中文正文使用全角逗号，并以全角句号结尾。',
            '数值保持 0.85 与 1,000 个样本，详见 https://example.com/中,文.路径。',
            '引用形式如 (张三, 李四, 2025) 与 [王五, 2026] 及 (Smith et al., 2025) 不受影响。',
            '一. 方法概述与核心结构',
            '模型在多轮交互中持续演化...随后收敛。',
            '`音色,将输入. 文本` 与 $x, y$ 和 \\(a. b\\) 处于受保护区间。',
            '> 音色,将输入转为语音. 交互式发声。',
            '| 条件 | 说明 |\n| --- | --- |\n| A | 音色,将输入. 文本 |'
        ];
        for (const safe of safeCases) {
            assert.deepEqual(editorial.findMixedAsciiChinesePunctuation(safe), [], `false positive on: ${safe}`);
        }
    });

    it('gates all 4 new checks in validateEditorialQuality behind enforceStrictEditorial: true so cold replay stays 100% compatible', () => {
        const dirtySections = {
            summary: '正常摘要正文。',
            method: [
                '像素显示 3 个模块依次连接。',
                '这里包含 ** 破损加粗** 标记。',
                '文中把指标误译为零平均意见分。',
                '模型保留音色,将文本转为自然语音. 交互延迟较低。'
            ].join('\n\n'),
            innovations: '创新点独立说明。',
            results: '实验结果按固定条件展开。',
            details: '细节如实披露。',
            limits: '局限明确说明。'
        };

        const coldReport = editorial.validateEditorialQuality(dirtySections, {
            editorialProfile: format.STRUCTURED_EDITORIAL
        });
        assert.equal(coldReport.valid, true, `cold replay must stay valid, got: ${JSON.stringify(coldReport.issues)}`);

        const strictReport = editorial.validateEditorialQuality(dirtySections, {
            editorialProfile: format.STRUCTURED_EDITORIAL,
            enforceStrictEditorial: true
        });
        assert.equal(strictReport.valid, false);
        const codes = new Set(strictReport.issues.map(i => i.code));
        assert.ok(codes.has('reader_workflow_leakage'));
        assert.ok(codes.has('reader_awkward_translation'));
        assert.ok(codes.has('broken_chinese_bold'));
        assert.ok(codes.has('mixed_ascii_punctuation'));
    });
});

describe('Phase D-2: Cross-section near-duplication upgrade (Jaccard >= 0.45 blocking for new structured-pipeline)', () => {
    // Construct two distinct sections whose prose paragraphs share Jaccard similarity in [0.45, 0.55)
    const paraA = '声学前端先将连续语音波形切分为固定步长的短时帧，经过多层因果卷积与状态空间块提取局部声学包络，再把压缩后的离散语义令牌与全局说话人条件送入流匹配声码器完成实时低延迟重建，从而在弱网带宽限制下兼顾清晰度与音色一致。';
    const paraB = '声学前端先将连续语音波形切分为固定步长的短时帧，经过多层因果卷积与状态空间块提取局部声学包络，再把压缩后的离散语义令牌送入流匹配声码器重建波形，但在强混响多人场景下仍未覆盖跨语种歌唱与突发噪声。';

    // Severe copy (>0.80 Jaccard)
    const paraSevere = paraA.replace('兼顾清晰度与音色一致', '维持语音清晰度与音色稳定');

    it('exports threshold constants and upgrades Jaccard >= 0.45 to blocking error ONLY under strict structured-pipeline mode', () => {
        assert.equal(contract.SEVERE_CROSS_SECTION_NEAR_DUPLICATE_THRESHOLD, 0.45);
        assert.equal(contract.LEGACY_CROSS_SECTION_NEAR_DUPLICATE_THRESHOLD, 0.55);

        const borderlineArticle = `### 双分支声学编码与实时流匹配架构\n\n${paraA}\n\n### 远场混响边界与未覆盖场景\n\n${paraB}`;
        const sections = [
            { kind: 'method_overview', heading: '双分支声学编码与实时流匹配架构', body: paraA },
            { kind: 'limitation', heading: '远场混响边界与未覆盖场景', body: paraB }
        ];

        // 1. Default / cold replay: threshold stays 0.55 -> borderline [0.45, 0.55) returns []
        assert.deepEqual(contract.findReaderSectionNearDuplicates(borderlineArticle, sections), []);
        assert.deepEqual(
            contract.findReaderSectionNearDuplicates(borderlineArticle, sections, {
                editorialProfile: format.STRUCTURED_EDITORIAL
            }),
            []
        );

        // 2. New structured-pipeline strict mode: caught as blocking error with path & sectionIndex!
        const strictFindings = contract.findReaderSectionNearDuplicates(borderlineArticle, sections, {
            editorialProfile: format.STRUCTURED_EDITORIAL,
            blockSevereCrossSection: true
        });
        assert.equal(strictFindings.length, 1);
        assert.equal(strictFindings[0].code, 'reader_cross_section_near_duplicate');
        assert.equal(strictFindings[0].severity, 'error');
        assert.equal(strictFindings[0].blocking, true);
        assert.equal(strictFindings[0].sectionIndex, 1);
        assert.equal(strictFindings[0].path, '/sections/1/body');
        assert.ok(strictFindings[0].similarity >= 0.45 && strictFindings[0].similarity < 0.55,
            `expected borderline similarity in [0.45, 0.55), got ${strictFindings[0].similarity}`);

        // 3. Legacy / historical profiles NEVER block even if blockSevereCrossSection: true is passed
        for (const legacyProfile of [
            format.COHESIVE_EDITORIAL,
            format.LEGACY_INTEGRATED,
            format.STRUCTURED_V5_EDITORIAL,
            format.COMPACT
        ]) {
            assert.deepEqual(
                contract.findReaderSectionNearDuplicates(borderlineArticle, sections, {
                    editorialProfile: legacyProfile,
                    blockSevereCrossSection: true
                }),
                [],
                `${legacyProfile} must stay at legacy 0.55 threshold`
            );
            const legacySevere = contract.findReaderSectionNearDuplicates(
                `### 架构总览\n\n${paraA}\n\n### 收束总结\n\n${paraSevere}`,
                sections,
                { editorialProfile: legacyProfile, blockSevereCrossSection: true }
            );
            assert.equal(legacySevere.length, 1);
            assert.equal(legacySevere[0].severity, 'warning', `${legacyProfile} must remain non-blocking warning`);
            assert.equal(legacySevere[0].blocking, undefined);
        }

        // 4. findStructuredSectionIssues surfaces blocking cross-section near-duplicate ONLY when opt-in strict flag is enabled
        const coldStruct = editorial.findStructuredSectionIssues(sections);
        assert.deepEqual(coldStruct.issues, []);
        const strictStruct = editorial.findStructuredSectionIssues(sections, {
            editorialProfile: format.STRUCTURED_EDITORIAL,
            blockSevereCrossSection: true
        });
        assert.equal(strictStruct.issues.length, 1);
        assert.equal(strictStruct.issues[0].code, 'reader_cross_section_near_duplicate');
        assert.equal(strictStruct.issues[0].severity, 'error');
        assert.equal(strictStruct.issues[0].path, '/sections/1/body');

        // 5. Completely distinct prose sections and linked Markdown figure blocks pass cleanly even in strict mode
        const linkedImgA = '[![原论文 Figure 1：Architecture overview of our streaming speech codec.](https://raw.githubusercontent.com/org/audio-images/main/emnlp-2026/paper-100/fig1.png)](https://raw.githubusercontent.com/org/audio-images/main/emnlp-2026/paper-100/fig1.png)';
        const linkedImgB = '[![原论文 Figure 2：Architecture details of our streaming speech codec.](https://raw.githubusercontent.com/org/audio-images/main/emnlp-2026/paper-100/fig2.png)](https://raw.githubusercontent.com/org/audio-images/main/emnlp-2026/paper-100/fig2.png)';
        const distinctSections = [
            { kind: 'method_overview', heading: '双分支声学编码与实时流匹配架构', body: `${paraA}\n\n${linkedImgA}` },
            {
                kind: 'result',
                heading: '跨基准对比实验与客观指标分析',
                body: `在公开语音测试集上对比多种编解码基线时，作者固定采样率、总传输码率与测试划分，分别测量识别词错误率、客观听感代理指标及单卡实时率，以核验低码率压缩是否以额外延迟和显存占用为代价换取清晰度提升。\n\n${linkedImgB}`
            }
        ];
        assert.deepEqual(
            editorial.findStructuredSectionIssues(distinctSections, {
                editorialProfile: format.STRUCTURED_EDITORIAL,
                blockSevereCrossSection: true
            }).issues,
            []
        );
    });
});
