'use strict';

/**
 * Deterministic Cross-Stage Consistency Gate:
 * Verifies alignment across:
 *   1. Core Summary (`## 核心摘要`) & Machine Summary (`## 机器摘要`) & Open Source Details (`## 开源详情`)
 *   2. API Reader Article (`apiReaderArticle`) & Plan (`sections`, `implementationSpecs`)
 *
 * Four high-precision, zero-false-positive checks:
 *   - `cross_stage_opensource_contradiction`: open-source code/model/dataset availability contradictions
 *   - `cross_stage_dangling_guide_target`: Core Summary deep-read guide pointing to retired/non-existent sections
 *   - `cross_stage_terminology_drift`: conflicting Chinese translations of the same term across Core Summary & Reader
 *   - `cross_stage_metric_scale_drift`: 100x decimal-vs-percentage contradictions on percentage-convertible metrics
 */

const RETIRED_GUIDE_HEADINGS = [
    { token: '毒舌点评', reason: '已更名为「论文评价」' },
    { token: '实验设置小节', kindRequired: 'experiment_setup', reason: '当前长文未单设 experiment_setup 小节' },
    { token: '背景小节', kindRequired: 'background', reason: '当前长文未单设 background 小节' },
    { token: '相关工作小节', kindRequired: 'related_work', reason: '当前长文未单设 related_work 小节' }
];

// Generic topic labels Core Summary may use to refer to corresponding Reader section kinds
const GENERIC_GUIDE_TOPIC_KINDS = [
    { re: /^(?:问题|问题背景|问题定义|核心问题|问题与瓶颈)$/, kinds: ['problem', 'background'] },
    { re: /^(?:方法|方法概述|方法架构|核心架构|架构设计|方法细节|方法概述和架构|模型架构)$/, kinds: ['method_overview', 'component'] },
    { re: /^(?:训练|训练细节|训练目标|训练与优化)$/, kinds: ['training', 'method_overview', 'component'] },
    { re: /^(?:实验|实验结果|主实验|主实验结果|实验对比|评测结果)$/, kinds: ['result'] },
    { re: /^(?:消融|消融分析|消融实验|失败案例|失效分析)$/, kinds: ['ablation', 'result'] },
    { re: /^(?:局限|局限与问题|局限分析|适用边界|工程选型|复现细节|总结与选型|结论)$/, kinds: ['limitation', 'synthesis', 'reproduction'] }
];

// Strictly percentage-convertible metrics only (0..1 decimal vs 0..100% percentage).
// Non-percentage metrics (FAD, RTF, PESQ, MOS, UTMOS, ViSQOL, SI-SDR, LSD, MCD, CLAP) are intentionally excluded.
const PERCENTAGE_CONVERTIBLE_METRICS = [
    'WER', 'CER', 'PER', 'EER', 'STOI', 'ESTOI', 'F1', 'BLEU', 'PR-AUC', 'AUROC'
];

function extractSectionBody(markdown, heading) {
    const src = String(markdown || '');
    const re = new RegExp(`^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
    const m = re.exec(src);
    if (!m) return '';
    const after = src.slice(m.index + m[0].length);
    const next = after.search(/^##\s+/m);
    return (next >= 0 ? after.slice(0, next) : after).trim();
}

function parseMachineSummaryFlags(analysis) {
    const block = extractSectionBody(analysis, '机器摘要');
    const flags = {};
    for (const line of block.split(/\r?\n/)) {
        const m = /^\s*([a-z_]+)\s*[:：]\s*(.+?)\s*$/.exec(line);
        if (m) flags[m[1]] = m[2];
    }
    return flags;
}

function parseFirstPartyOpenSourceLines(analysis) {
    const block = extractSectionBody(analysis, '开源详情');
    const out = { code: '', model: '', dataset: '', demo: '' };
    for (const line of block.split(/\r?\n/)) {
        const cleaned = line.replace(/^[-*]\s*/, '').trim();
        if (/^代码\s*[:：]/.test(cleaned)) out.code = cleaned;
        else if (/^模型权重\s*[:：]/.test(cleaned)) out.model = cleaned;
        else if (/^数据集\s*[:：]/.test(cleaned)) out.dataset = cleaned;
        else if (/^Demo\s*[:：]/i.test(cleaned)) out.demo = cleaned;
    }
    return out;
}

function splitAtomicClauses(text) {
    return String(text || '')
        .split(/(?:[。！？!?；;，,\n]+|(?:但是|然而|不过|但(?=[\u4e00-\u9fffA-Za-z])))/)
        .map(s => s.trim())
        .filter(Boolean);
}

const THIRD_PARTY_CONTEXT_RE = /(?:基于|使用|采用|复用|依托|依赖|对比|相比|借鉴|引用|第三方|现有|已有|外部|开源基线|开放权重(?:模型|系统|架构|基线|生态|家族|版本|系列|音视频|语音|音频|社区|评测|对比))/;

function hasPositiveResourceClaim(text, resourcePattern) {
    // 发布动词不能跨过“不可声称”匹配后面的资源，也不能吞掉“且”后的独立声明。
    const clauses = splitAtomicClauses(text).flatMap(clause =>
        /不[可得能应]声称/u.test(clause) ? clause.split(/(?=不[可得能应]声称)|且/u) : [clause]);
    const negRe = /(?:未开源|未公开|未发布|未提供|尚未开源|尚未公开|尚未发布|暂未开源|暂未公开|并未开源|并未公开|没有开源|没有公开|不可用|仅承诺|计划未来|待开源|待公开|未提及|未披露|仅提供演示|仅公开演示|无公开|伪代码|注意力权重|损失权重|门控权重|融合权重)/;
    const disclaimerPrefixRe = /(?:并?不(?:能)?证明|不代表|不意味(?:着)?|不[可得能应]声称)[^，,。；;且]{0,16}$/u;
    // Require explicit open-source/public release verbs (never bare "提供...权重/代码" or adjective "开放权重")
    const posRe = new RegExp(`(?:已开源|已公开|已发布|公开了|开源了|提供(?:了)?(?:开源|公开|可下载的?))(?:[^，,]{0,12})(?:${resourcePattern})`, 'g');
    const posRevRe = new RegExp(`(?:${resourcePattern})(?:[^，,]{0,8})(?:已开源|已公开|已发布|可下载|已上线|均已公开|均已开源)`, 'g');
    for (const sent of clauses) {
        if (negRe.test(sent) || THIRD_PARTY_CONTEXT_RE.test(sent)) continue;
        // Guard against "开放权重" adjective ("open-weight")
        if (sent.includes('开放权重')) continue;
        for (const match of sent.matchAll(posRe)) {
            if (!disclaimerPrefixRe.test(sent.slice(0, match.index))) return sent;
        }
        for (const match of sent.matchAll(posRevRe)) {
            // “权重是否可下载尚不能确认”不声明可用。限定在本次匹配，避免遮住相邻的资源声明。
            if (/是否可下载$/u.test(match[0]) && /^(?:尚|还|仍)?(?:不能|无法|未能)确认/u.test(
                sent.slice(match.index + match[0].length))) continue;
            if (!disclaimerPrefixRe.test(sent.slice(0, match.index))) return sent;
        }
    }
    return null;
}

function hasNegativeResourceClaim(text, resourcePattern) {
    const clauses = splitAtomicClauses(text);
    const negRe = new RegExp(`(?:未开源|未公开|未提供|尚未开源|尚未公开|没有公开|无公开|未提及|原文未披露)(?:[^，,]{0,10})(?:${resourcePattern})`);
    const negRevRe = new RegExp(`(?:${resourcePattern})(?:[^，,]{0,10})(?:未开源|未公开|未提供|未提及|原文未披露|尚未发布|不可获取)`);
    for (const sent of clauses) {
        if (/(?:已开源|已公开|已发布|https?:\/\/)/i.test(sent)) continue;
        if (negRe.test(sent) || negRevRe.test(sent)) return sent;
    }
    return null;
}

function checkOpenSourceConsistency(analysis, apiReaderPlan) {
    const issues = [];
    const flags = parseMachineSummaryFlags(analysis);
    const osLines = parseFirstPartyOpenSourceLines(analysis);
    const coreSummary = extractSectionBody(analysis, '核心摘要');
    const specsText = String(apiReaderPlan?.implementationSpecs?.openSourceArtifacts || '').trim();
    if (!specsText && !coreSummary) return issues;

    const specsUrlRe = /https?:\/\/[^\s)）]+/i;
    const checks = [
        {
            key: 'has_code',
            label: '代码',
            osLine: osLines.code,
            pattern: '代码仓库|源码|训练代码|推理代码|开源代码|代码'
        },
        {
            key: 'has_model',
            label: '模型权重',
            osLine: osLines.model,
            pattern: '模型权重|预训练权重|权重文件|检查点权重|权重'
        },
        {
            key: 'has_dataset',
            label: '数据集',
            osLine: osLines.dataset,
            pattern: '自建数据集|评测数据集|基准数据集|完整数据集|语料库'
        }
    ];

    for (const item of checks) {
        const flagVal = String(flags[item.key] || '').trim();
        const osHasUrl = specsUrlRe.test(item.osLine);

        if (flagVal === '否' && !osHasUrl) {
            const specConflict = specsText ? hasPositiveResourceClaim(specsText, item.pattern) : null;
            if (specConflict) {
                issues.push({
                    code: 'cross_stage_opensource_contradiction',
                    stage: 'implementationSpecs.openSourceArtifacts',
                    field: item.key,
                    message: `跨阶段开源状态冲突：机器摘要标明 ${item.key}=否 且开源详情无第一方链接，但 implementationSpecs.openSourceArtifacts 声称已公开${item.label}（「${specConflict.slice(0, 80)}」）`
                });
            }
            const coreConflict = coreSummary ? hasPositiveResourceClaim(coreSummary, item.pattern) : null;
            if (coreConflict) {
                issues.push({
                    code: 'cross_stage_opensource_contradiction',
                    stage: 'coreSummary',
                    field: item.key,
                    message: `跨阶段开源状态冲突：机器摘要标明 ${item.key}=否 且开源详情无第一方链接，但核心摘要声称已公开${item.label}（「${coreConflict.slice(0, 80)}」）`
                });
            }
        } else if (flagVal === '是' && osHasUrl && specsText) {
            // Allow partial releases (e.g., "已开源推理代码（https://...），但未开源训练代码"):
            // only flag when specsText has NO positive release claim for this resource class AND claims it undisclosed.
            const specAlreadyAcknowledgesRelease = Boolean(hasPositiveResourceClaim(specsText, item.pattern));
            if (!specAlreadyAcknowledgesRelease) {
                const specNegConflict = hasNegativeResourceClaim(specsText, item.pattern);
                if (specNegConflict) {
                    issues.push({
                        code: 'cross_stage_opensource_contradiction',
                        stage: 'implementationSpecs.openSourceArtifacts',
                        field: item.key,
                        message: `跨阶段开源状态冲突：机器摘要标明 ${item.key}=是 且开源详情列有第一方链接，但 implementationSpecs.openSourceArtifacts 声称未公开${item.label}（「${specNegConflict.slice(0, 80)}」）`
                    });
                }
            }
        }
    }
    return issues;
}

function checkCoreSummaryGuideTargets(analysis, apiReaderPlan) {
    const issues = [];
    const coreSummary = extractSectionBody(analysis, '核心摘要');
    const sections = Array.isArray(apiReaderPlan?.sections) ? apiReaderPlan.sections : [];
    if (!coreSummary || sections.length === 0) return issues;

    const sectionKinds = new Set(sections.map(s => String(s?.kind || '').trim()));
    const sectionHeadings = sections.map(s => String(s?.heading || '').trim()).filter(Boolean);
    const normalizedHeadings = sectionHeadings.map(h => h.replace(/[？?！!：:，,。.\s]/g, '').toLowerCase());

    const guideSentences = coreSummary
        .split(/[。！？!?\n]+/)
        .map(s => s.trim())
        .filter(s => /(?:深读导览|下方长文|后文|下方|查阅|阅读|详见|参见)/.test(s));

    for (const sent of guideSentences) {
        for (const retired of RETIRED_GUIDE_HEADINGS) {
            if (!sent.includes(retired.token)) continue;
            if (retired.kindRequired && sectionKinds.has(retired.kindRequired)) continue;
            issues.push({
                code: 'cross_stage_dangling_guide_target',
                stage: 'coreSummary',
                target: retired.token,
                message: `核心摘要深读导览指向了不存在或已退役的栏目「${retired.token}」（${retired.reason}）`
            });
        }

        // Require explicit forward-guide verb/pointer before quoted section title (never match "论文在「消融分析」小节报告...")
        const refRe = /(?:查阅|阅读|参见|跳转至|见下方|见后文|见长文|下方长文|后文|详见)(?:下方|后文|长文)?(?:的)?[「《“"']([^」》”"'\n]{4,36})[」》”"']\s*(?:小节|一节|章节)/g;
        let m;
        while ((m = refRe.exec(sent)) !== null) {
            const quoted = m[1].trim();
            const qNorm = quoted.replace(/[？?！!：:，,。.\s]/g, '').toLowerCase();
            if (qNorm.length < 4) continue;
            // Allow standard generic topic names when a matching section kind exists
            const matchesGenericKind = GENERIC_GUIDE_TOPIC_KINDS.some(
                entry => entry.re.test(quoted) && entry.kinds.some(k => sectionKinds.has(k))
            );
            if (matchesGenericKind) continue;
            const matched = normalizedHeadings.some(h => h.includes(qNorm) || qNorm.includes(h));
            if (!matched) {
                issues.push({
                    code: 'cross_stage_dangling_guide_target',
                    stage: 'coreSummary',
                    target: quoted,
                    message: `核心摘要深读导览显式引用了「${quoted}」小节，但长文实际小节标题（${sectionHeadings.slice(0, 6).join(' / ')}）中不存在该标题`
                });
            }
        }
    }
    return issues;
}

const LEGITIMATE_LOG_VALUE_RE = /(?:功率谱|幅度谱|梅尔谱|频谱|能量|基频|音量|声压|分贝|概率|似然|方差|取|的)对数值/;

function hasMistranslatedLogit(text) {
    const src = String(text || '');
    if (!src.includes('对数值')) return false;
    const stripped = src.replace(new RegExp(LEGITIMATE_LOG_VALUE_RE.source, 'g'), '');
    return stripped.includes('对数值');
}

function checkTerminologyDrift(analysis, apiReaderArticle) {
    const issues = [];
    const coreSummary = extractSectionBody(analysis, '核心摘要');
    const reader = String(apiReaderArticle || '');
    if (!coreSummary || !reader) return issues;

    const pairRe = /([\u4e00-\u9fff]{2,4})(精确率|准确率)/g;
    const collectPairs = text => {
        const map = new Map();
        let m;
        while ((m = pairRe.exec(text)) !== null) {
            const prefix = m[1];
            const kind = m[2];
            if (/^(?:平均|整体|总体|最高|最低|提升|提高|降低|保持|达到|获得|以及|或者|与|和|及|的|其|该|在|对|将|把)/.test(prefix)) continue;
            if (!map.has(prefix)) map.set(prefix, new Set());
            map.get(prefix).add(kind);
        }
        return map;
    };
    const corePairs = collectPairs(coreSummary);
    const readerPairs = collectPairs(reader);
    for (const [prefix, coreKinds] of corePairs.entries()) {
        const readerKinds = readerPairs.get(prefix);
        if (!readerKinds) continue;
        if (coreKinds.size === 1 && readerKinds.size === 1) {
            const cKind = [...coreKinds][0];
            const rKind = [...readerKinds][0];
            if (cKind !== rKind) {
                issues.push({
                    code: 'cross_stage_terminology_drift',
                    stage: 'coreSummary_vs_reader',
                    termA: `${prefix}${cKind}`,
                    termB: `${prefix}${rKind}`,
                    message: `跨阶段术语译名冲突：核心摘要使用「${prefix}${cKind}」，而长文解读使用「${prefix}${rKind}」，须对照原文核实是 precision（精确率）还是 accuracy（准确率）并统一`
                });
            }
        }
    }

    const coreBadLogit = hasMistranslatedLogit(coreSummary);
    const readerBadLogit = hasMistranslatedLogit(reader);
    if ((coreBadLogit && reader.includes('对数几率') && !readerBadLogit)
        || (readerBadLogit && coreSummary.includes('对数几率') && !coreBadLogit)) {
        issues.push({
            code: 'cross_stage_terminology_drift',
            stage: 'coreSummary_vs_reader',
            termA: '对数值',
            termB: '对数几率',
            message: '跨阶段术语误译冲突（logit）：一侧使用准确译名「对数几率」，另一侧出现误译「对数值」'
        });
    }

    const simplePairs = [
        { bad: '评论家', good: '价值评估模型', label: 'critic' },
        { bad: '虚拟语音质量客观听众', good: 'ViSQOL', label: 'ViSQOL' }
    ];
    for (const pair of simplePairs) {
        const coreHasBad = coreSummary.includes(pair.bad);
        const readerHasBad = reader.includes(pair.bad);
        const coreHasGood = coreSummary.includes(pair.good);
        const readerHasGood = reader.includes(pair.good);
        if ((coreHasBad && readerHasGood && !readerHasBad) || (readerHasBad && coreHasGood && !coreHasBad)) {
            issues.push({
                code: 'cross_stage_terminology_drift',
                stage: 'coreSummary_vs_reader',
                termA: pair.bad,
                termB: pair.good,
                message: `跨阶段术语误译冲突（${pair.label}）：一侧使用准确译名「${pair.good}」，另一侧出现误译「${pair.bad}」`
            });
        }
    }
    return issues;
}

function extractPercentageMetricNumbers(text) {
    const map = new Map();
    const src = String(text || '').replace(/\u2212/g, '-');
    for (const metric of PERCENTAGE_CONVERTIBLE_METRICS) {
        const esc = metric.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Exclude hyphen-prefixed compound metrics (CS-WER / SA-WER must not collide with bare WER)
        // and properly parse leading-dot decimals (.58 -> 0.58, NOT 58!).
        const re = new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_-])([^。！？!?\n\\d.]{0,18}?)([+-]?(?:\\d+\\.\\d+|\\.\\d+|\\d+))(%?)`, 'gi');
        let m;
        while ((m = re.exec(src)) !== null) {
            const bridge = m[1] || '';
            if (/(?:提升|提高|增加|降低|下降|减少|相差|差距|改善|降幅|增幅)\s*(?:了|约|达|达到)?\s*$/.test(bridge)) continue;
            const val = Number(m[2]);
            if (!Number.isFinite(val) || val === 0) continue;
            if (!map.has(metric)) map.set(metric, []);
            map.get(metric).push({ value: val, hasPercent: m[3] === '%', raw: `${m[2]}${m[3]}` });
        }
    }
    return map;
}

function checkMetricScaleDrift(analysis, apiReaderArticle) {
    const issues = [];
    const coreSummary = extractSectionBody(analysis, '核心摘要');
    const reader = String(apiReaderArticle || '');
    if (!coreSummary || !reader) return issues;

    const coreMetrics = extractPercentageMetricNumbers(coreSummary);
    const readerMetrics = extractPercentageMetricNumbers(reader);

    for (const [metric, cVals] of coreMetrics.entries()) {
        const rVals = readerMetrics.get(metric);
        if (!rVals || rVals.length === 0) continue;
        for (const cv of cVals) {
            if (rVals.some(rv => Math.abs(rv.value - cv.value) <= 1e-6)) continue;
            // Require the small (0..1) value NOT to carry '%' so "WER 0.85%" vs "WER 85.0%" (both %) never false-triggers!
            // Also catch [1, 10)% vs <0.1 bare decimal (e.g. "WER 5.2%" vs "WER 0.052") strictly when the larger value carries '%'.
            const scaledMatch = rVals.find(rv => {
                if (!cv.hasPercent && cv.value > 0 && cv.value < 1 && rv.value >= 10 && rv.value <= 100) {
                    return Math.abs(cv.value * 100 - rv.value) <= 0.05;
                }
                if (!rv.hasPercent && rv.value > 0 && rv.value < 1 && cv.value >= 10 && cv.value <= 100) {
                    return Math.abs(rv.value * 100 - cv.value) <= 0.05;
                }
                if (!cv.hasPercent && cv.value > 0 && cv.value < 0.1 && rv.hasPercent && rv.value >= 1 && rv.value < 10) {
                    return Math.abs(rv.value / 100 - cv.value) <= 0.002;
                }
                if (!rv.hasPercent && rv.value > 0 && rv.value < 0.1 && cv.hasPercent && cv.value >= 1 && cv.value < 10) {
                    return Math.abs(cv.value / 100 - rv.value) <= 0.002;
                }
                return false;
            });
            if (scaledMatch) {
                issues.push({
                    code: 'cross_stage_metric_scale_drift',
                    stage: 'coreSummary_vs_reader',
                    metric,
                    coreRaw: cv.raw,
                    readerRaw: scaledMatch.raw,
                    message: `跨阶段量纲换算冲突（${metric}）：核心摘要记为 ${cv.raw}，而长文解读记为 ${scaledMatch.raw}（小数与百分制相差 100 倍），须按原文精度统一`
                });
                break;
            }
        }
    }
    return issues;
}

function collectScoringAuditNarratives(analysis, scoringAudit = null) {
    const items = [];
    const scoringReasons = extractSectionBody(analysis, '评分理由');
    if (scoringReasons) items.push({ stage: 'scoringReasons', text: scoringReasons });
    if (scoringAudit && typeof scoringAudit === 'object') {
        const pushStrings = (val, label) => {
            if (typeof val === 'string' && val.trim()) {
                items.push({ stage: label, text: val.trim() });
            } else if (Array.isArray(val)) {
                for (const entry of val) pushStrings(entry, label);
            } else if (val && typeof val === 'object') {
                if (typeof val.reason === 'string' && val.reason.trim()) {
                    items.push({ stage: label, text: val.reason.trim() });
                }
                if (typeof val.highlight === 'string' && val.highlight.trim()) {
                    items.push({ stage: label, text: val.highlight.trim() });
                }
                if (typeof val.text === 'string' && val.text.trim()) {
                    items.push({ stage: label, text: val.text.trim() });
                }
            }
        };
        pushStrings(scoringAudit.highlights, 'scoringAudit.highlights');
        pushStrings(scoringAudit.strengths, 'scoringAudit.strengths');
        pushStrings(scoringAudit.reasons, 'scoringAudit.reasons');
        pushStrings(scoringAudit.summary, 'scoringAudit.summary');
        if (scoringAudit.dimensions && typeof scoringAudit.dimensions === 'object') {
            for (const [dim, dimVal] of Object.entries(scoringAudit.dimensions)) {
                pushStrings(dimVal, `scoringAudit.dimensions.${dim}`);
            }
        }
    }
    return items;
}

function checkCrossArtifactExtrema(analysis, apiReaderArticle, scoringAudit = null) {
    const issues = [];
    const reader = String(apiReaderArticle || '');
    if (!reader) return issues;
    const { extractMarkdownTables } = require('../analysis-contract.js');
    const tables = extractMarkdownTables(reader);
    if (tables.length === 0) return issues;

    const { findExtremaIssuesAgainstTables } = require('./table-extrema-verifier.js');
    const sources = [];
    const coreSummary = extractSectionBody(analysis, '核心摘要');
    if (coreSummary) sources.push({ stage: 'coreSummary', text: coreSummary });
    sources.push(...collectScoringAuditNarratives(analysis, scoringAudit));

    const seen = new Set();
    for (const src of sources) {
        const found = findExtremaIssuesAgainstTables(src.text, tables);
        for (const item of found) {
            const key = `${src.stage}:${item.code}:${item.columnHeader || ''}:${item.claimedValue ?? item.claimedLeft ?? ''}:${item.bestValue ?? item.claimedRight ?? ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            issues.push({
                code: 'cross_stage_extrema_contradiction',
                stage: src.stage,
                underlyingCode: item.code,
                tableIndex: item.tableIndex,
                columnHeader: item.columnHeader || '',
                claimedRow: item.claimedRow || '',
                claimedValue: item.claimedValue ?? item.claimedLeft ?? null,
                bestRow: item.bestRow || '',
                bestValue: item.bestValue ?? item.claimedRight ?? null,
                clause: item.clause || '',
                message: `跨产物极值/比较冲突（${src.stage} 对照长文表格）：${item.message}`
            });
        }
    }
    return issues;
}

function checkOpenSourceScoreVsAvailableResources(analysis, scoringAudit = null, apiReaderResources = null) {
    const issues = [];
    const FIRST_PARTY_TYPES = new Set(['code', 'model', 'dataset']);
    const verifiedAvailable = [];

    if (apiReaderResources && Array.isArray(apiReaderResources.resources)) {
        for (const r of apiReaderResources.resources) {
            if (FIRST_PARTY_TYPES.has(r?.type) && r?.availability === 'available' && r?.status === 200) {
                verifiedAvailable.push({ type: r.type, url: r.originalUrl || r.finalUrl || '' });
            }
        }
    }
    if (verifiedAvailable.length === 0 && analysis) {
        const osBlock = extractSectionBody(analysis, '开源详情');
        for (const m of osBlock.matchAll(/\b(code|model|dataset)=available\(HTTP\s*200\)/gi)) {
            verifiedAvailable.push({ type: m[1].toLowerCase(), url: '' });
        }
    }
    if (verifiedAvailable.length === 0) return issues;

    let openSourceScore = null;
    let scoreSource = '';
    if (scoringAudit && typeof scoringAudit === 'object') {
        const candidates = [
            ['scoringAudit.dimensions.openSource.score', scoringAudit?.dimensions?.openSource?.score],
            ['scoringAudit.dimensions.open_source.score', scoringAudit?.dimensions?.open_source?.score],
            ['scoringAudit.scores.open_source', scoringAudit?.scores?.open_source],
            ['scoringAudit.scores.openSource', scoringAudit?.scores?.openSource],
            ['scoringAudit.open_source', scoringAudit?.open_source],
            ['scoringAudit.openSource', scoringAudit?.openSource]
        ];
        for (const [srcLabel, rawVal] of candidates) {
            const num = typeof rawVal === 'number' ? rawVal
                : (typeof rawVal === 'string' && /^\s*\d+(?:\.\d+)?(?:\s*\/\s*(?:10|1\.5))?\s*$/.test(rawVal)
                    ? Number(rawVal.trim().split('/')[0]) : NaN);
            if (Number.isFinite(num)) {
                openSourceScore = num;
                scoreSource = srcLabel;
                break;
            }
        }
    }
    if (openSourceScore === null && analysis) {
        const flags = parseMachineSummaryFlags(analysis);
        const rawFlag = String(flags.open_source || '').trim();
        if (rawFlag) {
            const m = /^(\d+(?:\.\d+)?)(?:\s*\/\s*(?:10|1\.5))?$/.exec(rawFlag);
            if (m) {
                openSourceScore = Number(m[1]);
                scoreSource = 'machineSummary.open_source';
            }
        }
    }
    if (openSourceScore === null && analysis) {
        const scoreBlock = extractSectionBody(analysis, '评分');
        const m = /开源[^\n\d]{0,12}(\d+(?:\.\d+)?)\s*\/\s*(?:10|1\.5)/.exec(scoreBlock);
        if (m) {
            openSourceScore = Number(m[1]);
            scoreSource = 'scoringSection.open_source';
        }
    }

    if (openSourceScore !== null && Math.abs(openSourceScore) <= 1e-9) {
        const summaryList = verifiedAvailable
            .map(item => (item.url ? `${item.type}(${item.url})` : item.type))
            .join('、');
        issues.push({
            code: 'cross_stage_opensource_score_conflict',
            stage: scoreSource,
            openSourceScore,
            verifiedResources: verifiedAvailable,
            message: `开源评分与已验证资源冲突：第一方资源 ${summaryList} 已获 HTTP 200 可用验证，但 ${scoreSource} 仍给出开源分 0.0`
        });
    }
    return issues;
}

function collectEmbeddedFigureOrdinals(apiReaderArticle, apiReaderPlan = null) {
    const ordinals = new Set();
    if (Array.isArray(apiReaderPlan?.figurePlacements)) {
        for (const p of apiReaderPlan.figurePlacements) {
            if (Number.isInteger(p?.figureOrdinal) && p.figureOrdinal > 0) {
                ordinals.add(p.figureOrdinal);
            }
        }
    }
    const article = String(apiReaderArticle || '');
    for (const m of article.matchAll(/\[\[FIGURE_(\d+)\]\]/g)) ordinals.add(Number(m[1]));
    for (const m of article.matchAll(/\*论文图\s*(\d+)\b/g)) ordinals.add(Number(m[1]));
    for (const m of article.matchAll(/!\[[^\]]*?(?:论文图|Figure|Fig\.?)\s*(\d+)/gi)) ordinals.add(Number(m[1]));
    for (const m of article.matchAll(/\(images\/(?:fig|figure)[-_]?0*(\d+)(?:\.[a-z0-9]+)?\)/gi)) ordinals.add(Number(m[1]));
    return ordinals;
}

function checkEmbeddedFigureReferences(analysis, apiReaderArticle, apiReaderPlan = null) {
    const issues = [];
    const coreSummary = extractSectionBody(analysis, '核心摘要');
    if (!coreSummary) return issues;
    const hasReaderContext = Boolean(String(apiReaderArticle || '').trim())
        || Array.isArray(apiReaderPlan?.figurePlacements);
    if (!hasReaderContext) return issues;

    const embeddedOrdinals = collectEmbeddedFigureOrdinals(apiReaderArticle, apiReaderPlan);
    const seen = new Set();
    // Require an explicit embedded/downstream cue so legitimately citing the original paper's
    // Figure 5/6 (when Reader embeds at most 4 figures) never triggers a false positive.
    const figRefRe = /(?:(?:见|详见|参见|结合|配合|对照|参照|如)\s*)?(?:见下文|下文|下方|后文|正文|长文|嵌入的|所附的|下文图|正文图)(?:(?:中|里)?(?:的|嵌入的|所附的|展示的)?)?\s*(?:论文)?(?:图|Figure|Fig\.)?\s*(\d+)(?![.\d])/giu;
    const explicitCueCheckRe = /(?:见下文|下方|后文|正文|长文|嵌入的|所附的|下文图|正文图)/u;
    const figTokenCheckRe = /(?:图|Figure|Fig\.)\s*\d+/iu;
    for (const m of coreSummary.matchAll(figRefRe)) {
        if (!explicitCueCheckRe.test(m[0]) || !figTokenCheckRe.test(m[0])) continue;
        const ordinal = Number(m[1]);
        if (!Number.isInteger(ordinal) || ordinal <= 0 || seen.has(ordinal)) continue;
        if (embeddedOrdinals.has(ordinal)) continue;
        const start = Math.max(0, m.index - 24);
        const end = Math.min(coreSummary.length, m.index + m[0].length + 24);
        const localWindow = coreSummary.slice(start, end);
        // Allow explicit caveats that the figure is only in the original paper and not embedded here.
        if (/(?:未嵌入|未附|未收录|原论文(?:中)?的?图\s*\d+\s*（未|原文图\s*\d+\s*（未)/.test(localWindow)) continue;
        seen.add(ordinal);
        const embeddedList = embeddedOrdinals.size > 0
            ? [...embeddedOrdinals].sort((a, b) => a - b).join('、')
            : '无';
        issues.push({
            code: 'cross_stage_missing_embedded_figure',
            stage: 'coreSummary',
            figureOrdinal: ordinal,
            embeddedOrdinals: [...embeddedOrdinals].sort((a, b) => a - b),
            message: `核心摘要引用了未嵌入长文的插图「图 ${ordinal}」（长文实际嵌入图号：${embeddedList}），请勿在核心摘要中指向正文未展示的图号`
        });
    }
    return issues;
}

function extractHttpsUrlsWithSentences(text) {
    const src = String(text || '');
    const results = [];
    let fence = null;
    const proseLines = [];
    for (const line of src.split('\n')) {
        const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fm) {
            if (!fence) fence = fm[1];
            else if (fm[1][0] === fence[0] && fm[1].length >= fence.length && !line.slice(fm[0].length).trim()) fence = null;
            continue;
        }
        if (!fence) proseLines.push(line);
    }
    const prose = proseLines.join('\n');
    const urlRe = /https:\/\/[^\s<>()\[\]{}"'，。；：！？、（）【】《》“”‘’\u3400-\u9fff]+/giu;
    const sentences = prose.split(/(?<=[。！？!?；;\n])/u).map(s => s.trim()).filter(Boolean);
    for (const sent of sentences) {
        for (const m of sent.matchAll(urlRe)) {
            const url = m[0].replace(/[),.;:!?，。；：！？、）》】」』]+$/u, '');
            if (url.length > 'https://'.length) {
                results.push({ url, sentence: sent });
            }
        }
    }
    return results;
}

function normalizeUrlParts(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
        const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
        const segments = cleanPath.split('/').filter(Boolean);
        return {
            canonical: `https://${host}${cleanPath}`,
            host,
            path: cleanPath,
            lowerPath: cleanPath.toLowerCase(),
            segments
        };
    } catch (_) {
        return null;
    }
}

function editDistanceAtMostOne(a, b) {
    if (a === b) return 0;
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > 1) return 2;
    if (la === lb) {
        let diffs = [];
        for (let i = 0; i < la; i += 1) {
            if (a[i] !== b[i]) diffs.push(i);
            if (diffs.length > 2) return 2;
        }
        if (diffs.length === 1) return 1;
        // Adjacent transposition (e.g. "ab" <-> "ba")
        if (diffs.length === 2 && diffs[1] === diffs[0] + 1
            && a[diffs[0]] === b[diffs[1]] && a[diffs[1]] === b[diffs[0]]) {
            return 1;
        }
        return 2;
    }
    const shorter = la < lb ? a : b;
    const longer = la < lb ? b : a;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < shorter.length && j < longer.length) {
        if (shorter[i] === longer[j]) {
            i += 1;
            j += 1;
        } else {
            edits += 1;
            if (edits > 1) return 2;
            j += 1;
        }
    }
    return 1;
}

function isBenignVersionedUrlPair(pathA, pathB) {
    // Allow deliberate numbered sibling repos like repo-v1 vs repo-v2 or dataset_1 vs dataset_2
    // ONLY when the single differing position is at the very end of the path and both chars are digits
    // (or both are different single letters right after "-part"/"-v" — never mid-word 1<->l like Dexterga14 vs Dextergal4!).
    if (pathA.length !== pathB.length) return false;
    let diffIdx = -1;
    for (let i = 0; i < pathA.length; i += 1) {
        if (pathA[i] !== pathB[i]) {
            if (diffIdx >= 0) return false;
            diffIdx = i;
        }
    }
    if (diffIdx !== pathA.length - 1) return false;
    return /[0-9]/.test(pathA[diffIdx]) && /[0-9]/.test(pathB[diffIdx]);
}

function classifySentenceUrlReachability(sentence, url) {
    const masked = String(sentence || '').split(url).join('[URL]');
    const negativeRe = /(?:当前不可用|当前不可达|无法访问|不可访问|不可用|不可达|暂时无法|未能确认|无法确认|尚无法确认|HTTP\s*[45]\d\d|404|失效|unavailable|temporarily[_ -]unreachable|not\s+accessible|unreachable)/i;
    const positiveRe = /(?:当前可用|当前可达|现已可用|可正常访问|可直接访问|可访问|可达(?!性|状态)|可下载|已开源|已公开|已上线|HTTP\s*200|\bavailable\b|\baccessible\b)/i;
    const negatedPositiveRe = /(?:并非|不是|不(?:能|应|可|得)?(?:声称|写成|表述为)|未(?:能)?确认|无法确认|尚无法确认)[^。！？!?；;，,]{0,24}(?:当前)?(?:可用|可达|可访问|可下载|已开源|已公开)/i;
    const negatedNegativeRe = /(?:并非|不是)(?:不可用|不可达|无法访问|失效)/;

    const hasNeg = negativeRe.test(masked) && !negatedNegativeRe.test(masked);
    if (hasNeg) {
        // If there is a later unqualified positive contrast ("当前不可用，但后来证实当前可达"), report positive.
        const m = negativeRe.exec(masked);
        const tail = masked.slice(m.index + m[0].length);
        if (/(?:但|然而|不过|事实上)[^。！？!?；;]{0,24}(?:当前)?(?:可用|可达|可访问|可下载)/.test(tail)) {
            return 'positive';
        }
        return 'negative';
    }
    if (positiveRe.test(masked) && !negatedPositiveRe.test(masked)) {
        return 'positive';
    }
    return 'neutral';
}

function checkUrlReachabilityAndTypoDrift(analysis, apiReaderArticle, apiReaderPlan = null, apiReaderResources = null) {
    const issues = [];
    const seen = new Set();

    // 1. Build reference URL status map from apiReaderResources and analysis 开源详情.
    const refByCanonical = new Map();
    const recordRef = (url, availability, source) => {
        const parts = normalizeUrlParts(url);
        if (!parts) return;
        const existing = refByCanonical.get(parts.canonical);
        // Verified apiReaderResources takes precedence over parsed markdown text.
        if (!existing || source === 'apiReaderResources') {
            refByCanonical.set(parts.canonical, { url, parts, availability, source });
        }
    };
    if (apiReaderResources && Array.isArray(apiReaderResources.resources)) {
        for (const r of apiReaderResources.resources) {
            if (r?.originalUrl) recordRef(r.originalUrl, r.availability || 'unknown', 'apiReaderResources');
            if (r?.finalUrl && r.finalUrl !== r.originalUrl) {
                recordRef(r.finalUrl, r.availability || 'unknown', 'apiReaderResources');
            }
        }
    }
    const osBlock = extractSectionBody(analysis, '开源详情');
    for (const item of extractHttpsUrlsWithSentences(osBlock)) {
        const polarity = classifySentenceUrlReachability(item.sentence, item.url);
        const inferred = polarity === 'negative' ? 'unavailable'
            : polarity === 'positive' ? 'available' : 'unknown';
        recordRef(item.url, inferred, 'openSourceDetails');
    }

    // 2. Collect target URL occurrences from implementationSpecs and apiReaderArticle.
    const targetOccurrences = [];
    if (apiReaderPlan?.implementationSpecs && typeof apiReaderPlan.implementationSpecs === 'object') {
        for (const [specKey, specVal] of Object.entries(apiReaderPlan.implementationSpecs)) {
            if (typeof specVal !== 'string' || !specVal.trim()) continue;
            for (const item of extractHttpsUrlsWithSentences(specVal)) {
                const parts = normalizeUrlParts(item.url);
                if (parts) {
                    targetOccurrences.push({
                        stage: `implementationSpecs.${specKey}`,
                        url: item.url,
                        parts,
                        sentence: item.sentence,
                        claim: classifySentenceUrlReachability(item.sentence, item.url)
                    });
                }
            }
        }
    }
    for (const item of extractHttpsUrlsWithSentences(apiReaderArticle)) {
        const parts = normalizeUrlParts(item.url);
        if (parts) {
            targetOccurrences.push({
                stage: 'apiReaderArticle',
                url: item.url,
                parts,
                sentence: item.sentence,
                claim: classifySentenceUrlReachability(item.sentence, item.url)
            });
        }
    }

    // 3. Per-URL reachability consistency checks (vs reference list AND specs vs reader prose).
    const claimsByCanonical = new Map();
    for (const occ of targetOccurrences) {
        if (!claimsByCanonical.has(occ.parts.canonical)) claimsByCanonical.set(occ.parts.canonical, []);
        claimsByCanonical.get(occ.parts.canonical).push(occ);

        const ref = refByCanonical.get(occ.parts.canonical);
        if (!ref || occ.claim === 'neutral') continue;
        if ((ref.availability === 'unavailable' || ref.availability === 'temporarily_unreachable') && occ.claim === 'positive') {
            const key = `reach:${occ.stage}:${occ.parts.canonical}:pos_on_unavail`;
            if (!seen.has(key)) {
                seen.add(key);
                issues.push({
                    code: 'cross_stage_url_reachability_contradiction',
                    stage: occ.stage,
                    url: occ.url,
                    expectedAvailability: ref.availability,
                    message: `跨阶段链接可达性冲突：${occ.stage} 将 ${occ.url} 描述为当前可用/可达，但资源核验状态为 ${ref.availability}`
                });
            }
        } else if (ref.availability === 'available' && occ.claim === 'negative') {
            const key = `reach:${occ.stage}:${occ.parts.canonical}:neg_on_avail`;
            if (!seen.has(key)) {
                seen.add(key);
                issues.push({
                    code: 'cross_stage_url_reachability_contradiction',
                    stage: occ.stage,
                    url: occ.url,
                    expectedAvailability: 'available',
                    message: `跨阶段链接可达性冲突：${occ.stage} 将 ${occ.url} 描述为不可用/不可达，但资源核验状态为 available`
                });
            }
        }
    }
    for (const [canonical, occs] of claimsByCanonical.entries()) {
        const pos = occs.find(o => o.claim === 'positive');
        const neg = occs.find(o => o.claim === 'negative');
        if (pos && neg && pos.stage !== neg.stage) {
            const key = `reach:cross:${canonical}`;
            if (!seen.has(key)) {
                seen.add(key);
                issues.push({
                    code: 'cross_stage_url_reachability_contradiction',
                    stage: `${pos.stage}_vs_${neg.stage}`,
                    url: pos.url,
                    message: `跨阶段链接可达性自相矛盾：${pos.stage} 将 ${pos.url} 描述为可达/可用，而 ${neg.stage} 将同一链接描述为不可用/不可达`
                });
            }
        }
    }

    // 4. 1-char URL/repo typo drift checks (e.g. Dexterga14 vs Dextergal4).
    const refEntries = [...refByCanonical.values()];
    for (const occ of targetOccurrences) {
        if (refByCanonical.has(occ.parts.canonical)) continue;
        for (const ref of refEntries) {
            if (ref.parts.host !== occ.parts.host) continue;
            if (ref.parts.segments.length !== occ.parts.segments.length || ref.parts.segments.length === 0) continue;
            if (ref.parts.lowerPath === occ.parts.lowerPath) continue;
            if (editDistanceAtMostOne(ref.parts.lowerPath, occ.parts.lowerPath) === 1
                && !isBenignVersionedUrlPair(ref.parts.lowerPath, occ.parts.lowerPath)) {
                const pairKey = [ref.parts.canonical, occ.parts.canonical].sort().join('<>');
                const key = `typo:${occ.stage}:${pairKey}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    issues.push({
                        code: 'cross_stage_url_typo_drift',
                        stage: occ.stage,
                        urlA: ref.url,
                        urlB: occ.url,
                        message: `跨阶段 URL 单字符拼写漂移：${occ.stage} 中的「${occ.url}」与已核验资源「${ref.url}」仅相差 1 个字符，疑似抄写错误`
                    });
                }
            }
        }
    }
    // Also check drift between implementationSpecs and apiReaderArticle when reference set does not already contain both.
    const specOccs = targetOccurrences.filter(o => o.stage.startsWith('implementationSpecs.'));
    const articleOccs = targetOccurrences.filter(o => o.stage === 'apiReaderArticle');
    for (const s of specOccs) {
        for (const a of articleOccs) {
            if (s.parts.canonical === a.parts.canonical) continue;
            if (refByCanonical.has(s.parts.canonical) && refByCanonical.has(a.parts.canonical)) continue;
            if (s.parts.host !== a.parts.host || s.parts.segments.length !== a.parts.segments.length
                || s.parts.segments.length === 0 || s.parts.lowerPath === a.parts.lowerPath) continue;
            if (editDistanceAtMostOne(s.parts.lowerPath, a.parts.lowerPath) === 1
                && !isBenignVersionedUrlPair(s.parts.lowerPath, a.parts.lowerPath)) {
                const pairKey = [s.parts.canonical, a.parts.canonical].sort().join('<>');
                const key = `typo:spec_vs_article:${pairKey}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    issues.push({
                        code: 'cross_stage_url_typo_drift',
                        stage: `${s.stage}_vs_apiReaderArticle`,
                        urlA: s.url,
                        urlB: a.url,
                        message: `跨阶段 URL 单字符拼写漂移：${s.stage} 中的「${s.url}」与长文正文中的「${a.url}」仅相差 1 个字符，请核对原文统一`
                    });
                }
            }
        }
    }
    return issues;
}

function checkCrossStageConsistency({
    analysis = '',
    apiReaderArticle = '',
    apiReaderPlan = null,
    scoringAudit = null,
    apiReaderResources = null
} = {}) {
    return [
        ...checkOpenSourceConsistency(analysis, apiReaderPlan),
        ...checkCoreSummaryGuideTargets(analysis, apiReaderPlan),
        ...checkTerminologyDrift(analysis, apiReaderArticle),
        ...checkMetricScaleDrift(analysis, apiReaderArticle),
        ...checkCrossArtifactExtrema(analysis, apiReaderArticle, scoringAudit),
        ...checkOpenSourceScoreVsAvailableResources(analysis, scoringAudit, apiReaderResources),
        ...checkEmbeddedFigureReferences(analysis, apiReaderArticle, apiReaderPlan),
        ...checkUrlReachabilityAndTypoDrift(analysis, apiReaderArticle, apiReaderPlan, apiReaderResources)
    ];
}

module.exports = {
    checkCrossStageConsistency,
    checkOpenSourceConsistency,
    checkCoreSummaryGuideTargets,
    checkTerminologyDrift,
    checkMetricScaleDrift,
    checkCrossArtifactExtrema,
    checkOpenSourceScoreVsAvailableResources,
    checkEmbeddedFigureReferences,
    checkUrlReachabilityAndTypoDrift
};
