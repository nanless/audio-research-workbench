'use strict';

const { extractMarkdownTables } = require('../analysis-contract.js');

/**
 * Deterministic audio/ML metric polarity dictionary and table-extrema anti-hallucination verifier.
 *
 * Guarantees:
 * - Explicit column header arrow (`↑` / `↓`) ALWAYS overrides dictionary defaults.
 * - Case-sensitive acronyms (`PER`, `SECS`, `AP`, `SIM`) never collide with English words (`per`, `secs`).
 * - Parenthesized metrics (`1.5 kbps (ViSQOL)`, `Low-Latency (PESQ)`) and reduction modifiers (`WER Reduction`)
 *   resolve accurately; descriptor/operating-point columns (`Params`, `Bitrate`) require an explicit `↓` arrow.
 * - Unit-aware numeric scaling (`ms`/`s`, `Hz`/`kHz`, `K`/`M`/`B`/`G`) prevents false cross-unit contradictions.
 * - Fence-aware line-based `### ` section mapping aligns `sectionIndex` with `draft.sections`.
 * - Exact numeric matching (never substring `.includes`) preserves multi-split/multi-group zero-FP guarantees.
 */

const LOWER_CI_TOKENS = [
    'wer', 'cer', 'mer', 'eer', 'mindcf', 'dcf', 'der', 'jer',
    'lsd', 'mcd', 'fad', 'fvd', 'fid', 'jedi', 'rtf', 'latency', 'ttfa', 'ttft',
    'loss', 'mse', 'mae', 'rmse', 'nll', 'ppl', 'perplexity', 'kl', 'kld',
    'acbd', 'atbd', 'gap', 'error', 'word error rate', 'char error rate',
    '词错误率', '字错误率', '等错误率', '实时率', '延迟', '首包延迟', '失真', '误差'
];
const LOWER_CS_TOKENS = ['PER'];

const HIGHER_CI_TOKENS = [
    'gap closure',
    'si-sdri', 'sdri', 'si-snri', 'snri',
    'pesq', 'stoi', 'estoi', 'utmos', 'dnsmos', 'nisqa', 'wv-mos', 'wvmos',
    'visqol', 'si-sdr', 'si-snr', 'sisdr', 'sisnr', 'sdr', 'snr', 'sar', 'sir',
    'mos', 'smos', 'cmos', 'dmos', 'spksim',
    'bleu', 'rouge', 'meteor', 'cider', 'clap', 'map', 'auc', 'auroc', 'pr-auc', 'auprc',
    'f1', 'acc', 'accuracy', 'precision', 'recall', 'iou', 'miou', 'psnr', 'ssim',
    'throughput', 'fps', 'speedup', 'pass@1', 'win rate', 'uar', 'war',
    '准确率', '精确率', '召回率', '交并比', '信噪比', '可懂度', '清晰度', '相似度', '胜率', '吞吐'
];
const HIGHER_CS_TOKENS = ['SECS', 'SIM', 'AP'];

const LOWER_IS_BETTER_TOKENS = [...LOWER_CI_TOKENS, ...LOWER_CS_TOKENS];
const HIGHER_IS_BETTER_TOKENS = [...HIGHER_CI_TOKENS, ...HIGHER_CS_TOKENS];

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMetricTokenRegex(token, caseSensitive = false) {
    const flags = caseSensitive ? '' : 'i';
    if (/[\u3400-\u9fff]/.test(token)) {
        return new RegExp(escapeRegex(token), flags);
    }
    return new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(token)}(?![A-Za-z0-9_])`, flags);
}

const LOWER_METRIC_PATTERNS = [
    ...LOWER_CI_TOKENS.map(t => ({ token: t, cs: false, re: buildMetricTokenRegex(t, false) })),
    ...LOWER_CS_TOKENS.map(t => ({ token: t, cs: true, re: buildMetricTokenRegex(t, true) }))
];
const HIGHER_METRIC_PATTERNS = [
    ...HIGHER_CI_TOKENS.map(t => ({ token: t, cs: false, re: buildMetricTokenRegex(t, false) })),
    ...HIGHER_CS_TOKENS.map(t => ({ token: t, cs: true, re: buildMetricTokenRegex(t, true) }))
];

const REDUCTION_OR_GAIN_RE = /\b(?:reduction|improvement|imp\.|gain|savings?)\b|降幅|降低幅度|减少量|节省/i;
const DISTANCE_BACKBONE_OVERRIDE_RE = /(?<![A-Za-z0-9_])(?:fad|fvd|fid)(?![A-Za-z0-9_])/i;

const REFERENCE_ROW_RE = /^(?:gt|ground\s*truth|oracle|upper\s*bound|human(?:\s+baseline)?|gold|reference|ref\.?|target|真实标签|人工上限|人类基线|人类上限|真值|上界)(?:\s*\([^)]*\))?$|\boracle(?:@\d+)?\b/i;
const GROUP_COL_HEADER_RE = /^(?:set|split|subset|target|dataset|corpus|task|condition|scenario|domain|language|lang|benchmark|划分|数据集|条件|任务|场景|语种|子集)$/i;
const ENTITY_COL_HEADER_RE = /^(?:model|method|methods|system|approach|variant|config|architecture|backbone|baseline|framework|模型|方法|系统|方案|变体|配置)$/i;
const TRANSPOSED_ROW_HEADER_RE = /^(?:benchmark|benchmarks|dataset|datasets|task|tasks|metric|metrics|eval|基准|评测集|数据集|指标)$/i;

const SUPERLATIVE_CLAIM_RE = /(?:最优(?!基线|路径|传输|解|子|窗|帧|点|权重|阈值|超参)|最佳(?!基线)|最高(?!基线)|最低(?!基线)|排名第一|位列第一|全表第一|第一名|全表最[高优低佳]|(?<![A-Za-z])SOTA(?![A-Za-z])(?!\s*(?:基线|模型|方法|系统|方案|工作)))/i;
const NEGATED_OR_QUALIFIED_RE = new RegExp([
    '(?:并非|不是|未达|未能达到|不再是|算不上|谈不上|并不|未居|次于|低于最优|高于最低)',
    '(?:次优|次佳|第二[高低优佳名]|第三[高低优佳名]|仅次于|接近最优|逼近最优|几乎最[高低优佳])',
    '(?:选最优|取最优|挑最优|best-of-\\d+|oracle@\\d+)',
    '(?:只有|仅为|仅有|仍有|尚有|低至|升到|升至|退化到|恶化到|跌至)',
    '(?:相对|相比)[^，,。；;\n]{0,20}(?:提升|增幅|增益|改善|下降|降幅|减少|差距)(?:最[高大小多])',
    '(?:提升|增幅|增益|改善|下降|降幅|减少|差距|波动|方差|变化)(?:最[高大小多])',
    '在(?:开源|闭源|同规模|同参数|同尺寸|可比|流式|因果|非因果|单码本|双码本|轻量|小模型|小尺寸|大模型|该子集|该组|本组|同组|消融|变体|单特征|无[^，,。；;\n]{1,8}|非[^，,。；;\n]{1,8})[^，,。；;\n]{0,12}(?:中|里|内)',
    '(?:开源|可比|同规模|同参数|流式|因果|单码本|单特征|语音|纯音频|文本|视频|无[^，,。；;\n]{1,6})(?:输入|模型|系统|方法|方案)?中最[高低优佳]',
    '单特征最[高低优佳]'
].join('|'), 'i');

const EXCEPT_CLAUSE_RE = /(?:除|除了)\s*([^，,。；;\n]{1,36}?)\s*(?:外|之外)/gu;
const ROW_CLASS_EXCEPTION_RE = /(?:oracle|ground\s*truth|\bgt\b|人类|人工|真值|上界|闭源|商用|商业|大模型|全参数|全监督|基线|模型|方法|系统|方案)/i;

function extractExceptedScopes(text) {
    const scopes = [];
    for (const m of String(text || '').matchAll(EXCEPT_CLAUSE_RE)) {
        const inner = m[1].trim();
        if (inner) scopes.push(inner);
    }
    return scopes;
}

function columnMatchesException(headerText, exceptionScopes) {
    if (!exceptionScopes.length) return false;
    const hRaw = String(headerText || '').trim();
    const hStripped = hRaw.replace(/[↑↓]/g, '').trim().toLowerCase();
    const { metricTokens, qualifierTokens } = extractHeaderTokens(hRaw);
    for (const exc of exceptionScopes) {
        const excLower = exc.toLowerCase();
        if (hStripped.length >= 2 && (excLower.includes(hStripped) || hStripped.includes(excLower))) {
            return true;
        }
        if (metricTokens.some(({ token, cs }) => buildMetricTokenRegex(token, cs).test(exc))) {
            return true;
        }
        if (qualifierTokens.some(q => q.length >= 2 && buildMetricTokenRegex(q, false).test(exc))) {
            return true;
        }
    }
    return false;
}

function rowOrClassMatchesException(groups, exceptionScopes) {
    if (!exceptionScopes.length) return false;
    for (const exc of exceptionScopes) {
        if (ROW_CLASS_EXCEPTION_RE.test(exc)) return true;
        const excLower = exc.toLowerCase();
        for (const grp of groups || []) {
            for (const item of grp.items || []) {
                const label = String(item.label || '').trim().toLowerCase();
                if (label.length >= 2 && excLower.includes(label)) return true;
            }
        }
    }
    return false;
}

function maskNonComparisonNumbers(text) {
    return String(text || '')
        .replace(/\u2212/g, '-')
        // Collapse "mean ± std" / "mean \pm std" while preserving exact string length and propagating trailing "%".
        .replace(
            /([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+))(\s*(?:±|\\pm)\s*(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+))(\s*%)?/giu,
            (full, mean, _pmPart, pct) => {
                const out = pct ? `${mean}%` : mean;
                return out + ' '.repeat(Math.max(0, full.length - out.length));
            }
        )
        // Collapse parenthesized standard deviation immediately after a numeric mean (e.g. "71.9% (4.9%)").
        .replace(
            /([+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*%?)\s*[（(]\s*(\d+(?:\.\d+)?|\.\d+)\s*%?\s*[）)]/gu,
            (full, mean, stdRaw) => {
                const meanVal = Math.abs(parseFloat(mean));
                const stdVal = parseFloat(stdRaw);
                if (!Number.isFinite(meanVal) || !Number.isFinite(stdVal) || stdVal >= meanVal) return full;
                return mean + ' '.repeat(Math.max(0, full.length - mean.length));
            }
        )
        // Mask conditioning parameter clauses like "在噪声水平 0.5 时" or "在 K 为 100 与 500 时".
        .replace(
            /(?:在|当)\s*(?:[A-Za-z][A-Za-z0-9_]*|[\u4e00-\u9fff]{1,8}(?:水平|阈值|信噪比|比例|比率|条件下?|设置下?))\s*(?:=|为|等于)?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*(?:与|和|至|到|–|—|-)\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)?\s*(?:dB|%|ms|s|Hz|kHz)?\s*(?:时|下|条件)/giu,
            m => ' '.repeat(m.length)
        )
        .replace(/(?<![A-Za-z0-9_])(?:Qwen|Llama|Gemma|Phi|GPT|Claude|Mistral|Whisper|HuBERT|WavLM|Wav2Vec|wav2vec|EnCodec|DAC|SoundStream|BLEU|ROUGE|BERT|T5|ResNet|ViT|CLIP|CLAP|AST|Top|Pass|CIoU|IoU|R)\s*[-_.@]?\s*\d+(?:\.\d+)*/giu, m => ' '.repeat(m.length))
        .replace(/(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9_-]*[-_.@]\d+(?:\.\d+)*[A-Za-z0-9_.-]*/gu, m => ' '.repeat(m.length))
        .replace(/(?:图|表|式|公式|第|章节|阶段|步骤|实验|Table|Tab\.|Fig(?:ure)?\.?|Section|Sec\.|Eq\.)\s*\d+(?:\.\d+)*/giu, m => ' '.repeat(m.length))
        // Protect comma-grouped thousands (e.g. "1,016 个槽") as a single whole token so we never leave orphaned "1,".
        .replace(/(?<![A-Za-z0-9_.,])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:个|项|类|组|层|步|轮|次|张|篇|条|种|套|名|位|人|通道|维度|维|帧|头|样本|词元|句|epochs?|layers?|steps?|heads?|dims?|params?)(?![A-Za-z0-9_])/giu, m => ' '.repeat(m.length));
}

function parseSingleNumericToken(raw) {
    const cleaned = String(raw || '').trim().replace(/\u2212/g, '-').replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/g, '$1');
    const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(%|dB|ms|secs?|s|k?M?G?Hz|k?M?bps|[KMG]i?B)?$/i.exec(cleaned);
    if (!m) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val)) return null;
    const unitRaw = (m[2] || '').toLowerCase();
    const unitInfo = unitRaw ? UNIT_SCALE_MAP[unitRaw] : null;
    return {
        raw: cleaned,
        value: val,
        comparable: unitInfo ? val * unitInfo.scale : val,
        unitKind: unitInfo ? unitInfo.kind : ''
    };
}

function parseNumericTuple(rawList) {
    const parts = String(rawList || '').trim().split(/\s*(?:\/|、|，|,|与|和)\s*/u).filter(Boolean);
    if (parts.length < 2) return null;
    const parsed = parts.map(parseSingleNumericToken);
    if (parsed.some(p => !p)) return null;
    // Propagate trailing % if last element has % and earlier elements are unitless (e.g., "60.0 和 72.1%").
    const lastUnit = parsed.at(-1).unitKind;
    if (lastUnit === 'pct' && parsed.slice(0, -1).every(p => p.unitKind === '')) {
        for (let i = 0; i < parsed.length - 1; i += 1) {
            parsed[i] = { ...parsed[i], unitKind: 'pct' };
        }
    }
    return parsed;
}

const PAIRWISE_HIGHER_OP_SRC = '(?:均高于|全部高于|均超过|略高于|明显高于|显著高于|远高于|高于|超过)';
const PAIRWISE_LOWER_OP_SRC = '(?:均低于|全部低于|略低于|明显低于|显著低于|远低于|低于)';
const PAIRWISE_OP_RE = new RegExp(`(?<![不未并非无])(${PAIRWISE_HIGHER_OP_SRC}|${PAIRWISE_LOWER_OP_SRC})`, 'gu');
const PAIRWISE_NEGATED_PREFIX_RE = /(?:并非|不是|并不|不再|未|并未|没有|无|不(?!但|仅|只)|难以|未能|无法|是否|能否|若|如果)\s*$/u;
const PAIRWISE_DELTA_AFTER_OP_RE = /^\s*(?:了|约|近|大约|多达|至少|超过|不足|不到)\s*[+-]?\d/u;
// “低于 s 为 1.5 的 5.376”中，参数限定实验条件，右值跟在“的”后面。
const RHS_CONDITION_PREFIX_RE = /^\s*[A-Za-z][A-Za-z0-9_]{0,15}\s*(?:=|为|等于)\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*(?=的\s*[+-]?(?:\d|\.\d))/u;
const PAIRWISE_DELTA_UNIT_AFTER_NUM_RE = /^\s*(?:个百分点|pp(?![A-Za-z])|倍|x(?![A-Za-z])|×|次|个|项|类|组|层|步|轮|帧|小时|分钟|h(?![A-Za-z])|min(?![A-Za-z]))/iu;
const NUM_TOKEN_SRC = '[+-]?(?:\\d+(?:,\\d{3})*(?:\\.\\d+)?|\\.\\d+)(?:\\s*(?:%|dB|ms|secs?|s|k?M?G?Hz|k?M?bps|[KMG]i?B)(?![A-Za-z0-9_]))?';
const TUPLE_BODY_SRC = `${NUM_TOKEN_SRC}(?:\\s*(?:\\/|、|，|,|与|和)\\s*${NUM_TOKEN_SRC})+`;
const UNPAREN_TUPLE_BODY_SRC = `${NUM_TOKEN_SRC}(?:\\s*(?:\\/|、|与|和)\\s*${NUM_TOKEN_SRC})+`;
const PLURAL_PAIRWISE_OP_RE = /^(?:均高于|全部高于|均超过|均低于|全部低于)$/;
const RIGHT_GAP_FORBIDDEN_RE = /(?:但|然而|不过|而(?!非)|并|且|同时|接近|达到|高于|低于|超过|优于|劣于|落后|领先|追平|持平|相比|相对|p\s*值|显著)/iu;
const LHS_DELTA_BEFORE_RE = /(?:差距|差值|落差|增量|降幅|增幅|相差|高出|低出)[^，,。；;\n\d]{0,12}$|(?:提升|提高|降低|下降|减少|增加)(?!为|至|到)\s*(?:了|约|近)?\s*$/u;
const CHAINED_CONNECTOR_BEFORE_OP_RE = /(?:^|[\s，,；;])(?:也|亦|同样|还|且|并|同时|以及|甚至|又)(?:仍|仍然|依然|已)?\s*$/u;
const PURE_CONNECTOR_CLAUSE_RE = /^\s*(?:但|不过|然而|且|并|也|亦|同样|仍|仍然|依然|已|均值|全程|论文报告|实测|结果|整体|总体|平均)?\s*$/u;
const MULTI_NUM_TAIL_RE = new RegExp(`^\\s*(?:\\/|、|与|和|经|变为|->|→)\\s*${NUM_TOKEN_SRC}|^\\s*(?:至|到|–|—|-|~|～)[^，,。；;\\n]{0,16}\\d`, 'iu');
const MULTI_NUM_LEAD_RE = new RegExp(`${NUM_TOKEN_SRC}\\s*(?:\\/|、|与|和)\\s*$`, 'iu');

function lastClauseSeparatorIndex(str) {
    const s = String(str || '');
    for (let i = s.length - 1; i >= 0; i -= 1) {
        const ch = s[i];
        if (ch === '，' || ch === '；' || ch === ';' || ch === '：' || ch === ':') return i;
        if (ch === ',') {
            // Do not split on ASCII thousands separator inside numbers like "256,000".
            if (i > 0 && /\d/.test(s[i - 1]) && /^\d{3}(?!\d)/.test(s.slice(i + 1))) continue;
            return i;
        }
    }
    return -1;
}

function findPairwiseComparisonIssues(text, context = {}) {
    const issues = [];
    const seen = new Set();
    const rawSentences = String(text || '').split(/(?<=[。！？!?；;\n])/u).map(s => s.trim()).filter(Boolean);
    for (const sentence of rawSentences) {
        const masked = maskNonComparisonNumbers(sentence);
        const opMatches = [...masked.matchAll(PAIRWISE_OP_RE)];
        if (opMatches.length === 0) continue;

        let lastScalarSubjectNum = null;
        let lastOpEnd = -1;
        let lastRhsEnd = -1;

        for (let opIdxInSent = 0; opIdxInSent < opMatches.length; opIdxInSent += 1) {
            const opMatch = opMatches[opIdxInSent];
            const op = opMatch[1];
            const opIdx = opMatch.index;
            const opEnd = opIdx + op.length;
            const beforeOp = masked.slice(0, opIdx);
            const afterOpRaw = masked.slice(opEnd);
            // Mask inline "除 ... 之外" exception clause on RHS so it does not steal the comparison target.
            const afterOp = afterOpRaw.replace(/除[^，,。；;\n]{1,40}?(?:之?外|以外)/gu, m => ' '.repeat(m.length));
            if (PAIRWISE_NEGATED_PREFIX_RE.test(beforeOp)) {
                lastScalarSubjectNum = null;
                lastOpEnd = opEnd;
                continue;
            }
            if (PAIRWISE_DELTA_AFTER_OP_RE.test(afterOp)) {
                lastOpEnd = opEnd;
                continue;
            }

            const isHigher = new RegExp(`^${PAIRWISE_HIGHER_OP_SRC}$`).test(op);
            const isLower = new RegExp(`^${PAIRWISE_LOWER_OP_SRC}$`).test(op);
            if (!isHigher && !isLower) {
                lastOpEnd = opEnd;
                continue;
            }

            const lastClauseSepIdx = lastClauseSeparatorIndex(beforeOp);
            const immediateBefore = beforeOp.slice(lastClauseSepIdx + 1);
            const prevChunkBefore = lastClauseSepIdx >= 0 ? beforeOp.slice(0, lastClauseSepIdx) : '';
            const prevClauseStart = lastClauseSeparatorIndex(prevChunkBefore) + 1;
            const prevClause = lastClauseSepIdx >= 0 ? prevChunkBefore.slice(prevClauseStart) : '';

            // Detect whether this operator is a chained comparison continuing the previous operator's subject
            // (ONLY when the previous operator itself lives in the immediately preceding or current clause,
            // never when a new metric/value clause intervened between the two operators!).
            const hasPrevOp = opIdxInSent > 0 && lastOpEnd >= 0;
            const prevOpInSameOrPrevClause = hasPrevOp && (lastOpEnd >= prevClauseStart);
            // “，另一项为 0.229 亦低于…”已给出新的左值，不沿用上一次比较的主语。
            const hasNewClauseValue = lastClauseSepIdx >= lastOpEnd && /\d/u.test(immediateBefore);
            const isChainedOp = prevOpInSameOrPrevClause && !hasNewClauseValue && (
                CHAINED_CONNECTOR_BEFORE_OP_RE.test(immediateBefore)
                || PURE_CONNECTOR_CLAUSE_RE.test(immediateBefore)
            );

            // 1. Equal-length parallel numeric vector comparison (parenthesized OR unparenthesized):
            //    e.g. "A（60.0 / 72.1）均高于 B（60.7 / 70.5）"
            //    or "美学分数 3.29 / 4.85 / 3.19 / 5.75 略低于 Xcodec 的 3.58 / 5.06 / 4.72 / 6.01"
            //    or "64.2% 与 39.3% 明显高于端到端完整模型的 47.1% 与 28.5%"
            if (!isChainedOp) {
                const leftTupleMatches = [
                    ...[...beforeOp.matchAll(new RegExp(`[（(]\\s*(${TUPLE_BODY_SRC})\\s*[）)]`, 'giu'))],
                    ...[...beforeOp.matchAll(new RegExp(`(?:分别为|依次为|依次达到|分别达到|分别是|取得|达到|得到|分数|得分|准确率|召回率|为|是|的)\\s*(${UNPAREN_TUPLE_BODY_SRC})`, 'giu'))]
                ].sort((a, b) => a.index - b.index);
                const rightTupleMatches = [
                    ...[...afterOp.matchAll(new RegExp(`[（(]\\s*(${TUPLE_BODY_SRC})\\s*[）)]`, 'giu'))],
                    ...[...afterOp.matchAll(new RegExp(`(?:分别为|依次为|依次达到|分别达到|分别是|的|为|是|=)\\s*(${UNPAREN_TUPLE_BODY_SRC})`, 'giu'))]
                ].sort((a, b) => a.index - b.index);

                const leftTupleHit = leftTupleMatches.at(-1);
                const rightTupleHit = rightTupleMatches[0];
                const leftTuplePrefix = leftTupleHit ? beforeOp.slice(Math.max(0, leftTupleHit.index - 24), leftTupleHit.index) : '';
                const leftTupleIsBaselineClause = /(?:接近|对比|相比|低于|高于|超过|优于|落后|领先)[^，,。；;\n]{0,16}$/u.test(leftTuplePrefix);
                const rightGapToTuple = rightTupleHit ? afterOp.slice(0, rightTupleHit.index) : '';
                if (leftTupleHit && rightTupleHit
                    && !leftTupleIsBaselineClause
                    && (opIdx - (leftTupleHit.index + leftTupleHit[0].length)) <= 24
                    && rightTupleHit.index <= 40
                    && !/[，,。；;\n]/.test(rightGapToTuple)
                    && !RIGHT_GAP_FORBIDDEN_RE.test(rightGapToTuple)) {
                    const vecA = parseNumericTuple(leftTupleHit[1]);
                    const vecB = parseNumericTuple(rightTupleHit[1]);
                    if (vecA && vecB) {
                        if (vecA.length === vecB.length
                            && vecA.every((a, i) => a.unitKind === vecB[i].unitKind)) {
                            const violatedIdx = vecA.findIndex((a, i) => (
                                isHigher ? a.comparable < vecB[i].comparable - 1e-9 : a.comparable > vecB[i].comparable + 1e-9
                            ));
                            if (violatedIdx >= 0) {
                                const a = vecA[violatedIdx];
                                const b = vecB[violatedIdx];
                                const key = `pw-vec:${context.tableIndex || 0}:${op}:${a.raw}:${b.raw}`;
                                if (!seen.has(key)) {
                                    seen.add(key);
                                    issues.push({
                                        code: 'table_pairwise_comparison_contradiction',
                                        tableIndex: context.tableIndex || null,
                                        sectionIndex: context.sectionIndex ?? null,
                                        sectionHeading: context.sectionHeading || '',
                                        ...(context.inSectionHeading ? { inSectionHeading: true } : {}),
                                        columnHeader: context.columnHeader || '',
                                        operator: op,
                                        claimedLeft: a.raw,
                                        claimedRight: b.raw,
                                        vectorIndex: violatedIdx,
                                        clause: sentence,
                                        message: `成对向量比较断言与数值方向矛盾：正文使用「${op}」，但第 ${violatedIdx + 1} 项数值 ${a.raw} ${isHigher ? '小于' : '大于'}对照值 ${b.raw}（原句：「${sentence.slice(0, 100)}」）`
                                    });
                                }
                            }
                        }
                        lastScalarSubjectNum = null;
                        lastOpEnd = opEnd;
                        continue;
                    }
                }
            }

            // Plural operators ("均高于"/"均低于"/"全部高于"/"全部低于"/"均超过") without matched parallel
            // vectors belong to multi-subject/universal table verification, never scalar pairwise S2.
            if (PLURAL_PAIRWISE_OP_RE.test(op)) {
                lastScalarSubjectNum = null;
                lastOpEnd = opEnd;
                continue;
            }

            // 2. Scalar pairwise comparison (strict zero-FP on deltas, counts, multi-metric tuples & chained ops):
            let leftNum = null;
            let rightNum = null;

            const matchSafeRightScalar = () => {
                // 原句用于识别条件，取值仍用已排除数量、图号等非比较数字的等长文本。
                const prefix = RHS_CONDITION_PREFIX_RE.exec(sentence.slice(opEnd));
                const scalarTail = prefix ? ' '.repeat(prefix[0].length) + afterOp.slice(prefix[0].length) : afterOp;
                const rm = new RegExp(
                    `^([^，,。；;\\n\\d]{0,36}?(?:的|为|是|=|得分|结果|数值|表现|水平|指标|[（(])\\s*)(${NUM_TOKEN_SRC})(?![A-Za-z0-9_.])`,
                    'iu'
                ).exec(scalarTail);
                if (!rm) return null;
                const gapText = rm[1];
                if (RIGHT_GAP_FORBIDDEN_RE.test(gapText)) return null;
                const afterRight = afterOp.slice(rm.index + rm[0].length);
                if (PAIRWISE_DELTA_UNIT_AFTER_NUM_RE.test(afterRight)) return null;
                if (/^\s*时/u.test(afterRight)) return null;
                if (MULTI_NUM_TAIL_RE.test(afterRight)) return null;
                const parsedNum = parseSingleNumericToken(rm[2]);
                return parsedNum ? { num: parsedNum, endInSentence: opEnd + rm.index + rm[0].length } : null;
            };

            let matchedRhsEnd = -1;
            if (isChainedOp) {
                // Only reuse the primary subject's scalar LHS if no dataset/metric switch occurred after previous RHS.
                const betweenPrevRhsAndCur = lastRhsEnd >= 0 && lastRhsEnd <= opIdx
                    ? masked.slice(lastRhsEnd, opIdx)
                    : immediateBefore;
                const cleanChainConnector = /^[\s，,]*(?:也|亦|同样|还|且|并|同时|以及|甚至|又|仍|仍然|依然|已|略|明显|显著|远|大幅)*[\s，,]*$/u.test(betweenPrevRhsAndCur);
                if (cleanChainConnector && lastScalarSubjectNum) {
                    const chainedRight = matchSafeRightScalar();
                    if (chainedRight) {
                        leftNum = lastScalarSubjectNum;
                        rightNum = chainedRight.num;
                        matchedRhsEnd = chainedRight.endInSentence;
                    }
                }
            } else {
                // Case S1: both parenthesized, e.g. "Ours（60.0%）略高于 Baseline（60.7%）"
                const leftParenAll = [...immediateBefore.matchAll(new RegExp(`[（(]\\s*(${NUM_TOKEN_SRC})\\s*[）)]`, 'giu'))];
                const leftParen = leftParenAll.at(-1);
                const rightParen = new RegExp(`^([^，,。；;\\n\\d]{0,36}?)[（(]\\s*(${NUM_TOKEN_SRC})\\s*[）)]`, 'iu').exec(afterOp);
                if (leftParen && rightParen
                    && !RIGHT_GAP_FORBIDDEN_RE.test(rightParen[1])
                    && (immediateBefore.length - (leftParen.index + leftParen[0].length)) <= 24) {
                    const afterRight = afterOp.slice(rightParen.index + rightParen[0].length);
                    if (!PAIRWISE_DELTA_UNIT_AFTER_NUM_RE.test(afterRight) && !MULTI_NUM_TAIL_RE.test(afterRight)) {
                        leftNum = parseSingleNumericToken(leftParen[1]);
                        rightNum = parseSingleNumericToken(rightParen[2]);
                        matchedRhsEnd = opEnd + rightParen.index + rightParen[0].length;
                    }
                }

                // Case S2: clause-local LHS scalar + safe RHS scalar
                //   e.g. "Ours 的 F1 为 60.0，略高于 Baseline 的 60.7" / "延迟 120 ms 低于基线的 85 ms"
                if (!leftNum || !rightNum) {
                    const extractCandidateLeft = clauseStr => {
                        const matches = [...clauseStr.matchAll(new RegExp(`(?<![A-Za-z0-9_.,-])(${NUM_TOKEN_SRC})(?![A-Za-z0-9_.])`, 'giu'))]
                            .filter(m => {
                                const afterM = clauseStr.slice(m.index + m[0].length);
                                if (PAIRWISE_DELTA_UNIT_AFTER_NUM_RE.test(afterM)) return false;
                                if (/^\s*时/u.test(afterM)) return false;
                                const beforeM = clauseStr.slice(0, m.index);
                                if (LHS_DELTA_BEFORE_RE.test(beforeM)) return false;
                                return true;
                            });
                        if (matches.length === 0) return null;
                        const last = matches.at(-1);
                        const beforeLast = clauseStr.slice(0, last.index);
                        // Skip if LHS itself is a multi-number parallel tuple (e.g. "64.2% 与 39.3%").
                        if (MULTI_NUM_LEAD_RE.test(beforeLast)) return null;
                        const gap = clauseStr.length - (last.index + last[0].length);
                        if (gap > 24) return null;
                        return parseSingleNumericToken(last[1]);
                    };

                    let candidateLeft = extractCandidateLeft(immediateBefore);
                    // Only cross ONE comma backward if immediateBefore introduces no new subject/metric/subset
                    // and prevClause is NOT itself the RHS of a prior comparison or a conditioning clause.
                    if (!candidateLeft && PURE_CONNECTOR_CLAUSE_RE.test(immediateBefore)
                        && prevClause && !prevOpInSameOrPrevClause
                        && !/^\s*(?:在|当)[^，,。；;\n]{0,24}(?:时|下)\s*$/u.test(prevClause)) {
                        candidateLeft = extractCandidateLeft(prevClause);
                    }
                    const candidateRight = candidateLeft ? matchSafeRightScalar() : null;
                    if (candidateLeft && candidateRight) {
                        leftNum = candidateLeft;
                        rightNum = candidateRight.num;
                        matchedRhsEnd = candidateRight.endInSentence;
                    }
                }

                // Case S3: direct "<numA> 略高于/高于/低于 <numB>" (strictly adjacent, never bare "超过" threshold)
                if ((!leftNum || !rightNum) && !/超过/.test(op)) {
                    const directLeft = new RegExp(`(?<![A-Za-z0-9_.,-])(${NUM_TOKEN_SRC})\\s*$`, 'iu').exec(immediateBefore);
                    const directRight = new RegExp(`^\\s*(${NUM_TOKEN_SRC})(?![A-Za-z0-9_.])`, 'iu').exec(afterOp);
                    if (directLeft && directRight) {
                        const afterRight = afterOp.slice(directRight[0].length);
                        const beforeLeft = immediateBefore.slice(0, directLeft.index);
                        if (!PAIRWISE_DELTA_UNIT_AFTER_NUM_RE.test(afterRight)
                            && !MULTI_NUM_TAIL_RE.test(afterRight)
                            && !MULTI_NUM_LEAD_RE.test(beforeLeft)
                            && !LHS_DELTA_BEFORE_RE.test(beforeLeft)) {
                            leftNum = parseSingleNumericToken(directLeft[1]);
                            rightNum = parseSingleNumericToken(directRight[1]);
                            matchedRhsEnd = opEnd + directRight[0].length;
                        }
                    }
                }

                if (leftNum && rightNum) {
                    lastScalarSubjectNum = leftNum;
                } else {
                    lastScalarSubjectNum = null;
                }
            }

            lastOpEnd = opEnd;
            lastRhsEnd = matchedRhsEnd;
            if (!leftNum || !rightNum) continue;
            if (leftNum.unitKind !== rightNum.unitKind) continue;
            const contradicted = isHigher
                ? leftNum.comparable < rightNum.comparable - 1e-9
                : leftNum.comparable > rightNum.comparable + 1e-9;
            if (!contradicted) continue;

            const key = `pw:${context.tableIndex || 0}:${op}:${leftNum.raw}:${rightNum.raw}`;
            if (!seen.has(key)) {
                seen.add(key);
                issues.push({
                    code: 'table_pairwise_comparison_contradiction',
                    tableIndex: context.tableIndex || null,
                    sectionIndex: context.sectionIndex ?? null,
                    sectionHeading: context.sectionHeading || '',
                    ...(context.inSectionHeading ? { inSectionHeading: true } : {}),
                    columnHeader: context.columnHeader || '',
                    operator: op,
                    claimedLeft: leftNum.raw,
                    claimedRight: rightNum.raw,
                    clause: sentence,
                    message: `成对比较断言与数值方向矛盾：正文将 ${leftNum.raw} 描述为「${op}」${rightNum.raw}，但实际 ${leftNum.raw} ${isHigher ? '<' : '>'} ${rightNum.raw}（原句：「${sentence.slice(0, 100)}」）`
                });
            }
        }
    }
    return issues;
}

const UNIVERSAL_SUPERIORITY_RE = new RegExp([
    '(?:所有|全部|各项|其余(?:所有|全部)?)(?:评测|核心|主要)?(?:指标|列|维度|基准|数据集|子集|任务)(?:上|中)?(?:均|都)?(?:最优|最佳|第一|排名第一|位列第一|领先|胜出|优于|高于|低于|SOTA)',
    '(?:全表|全面)(?:所有|全部|各|多项|多维)(?:指标|列|维度|基准)?(?:均|都)?(?:最优|最佳|第一|领先|胜出|优于)',
    '(?:均|全部|全面)(?:优于|高于|低于|超过|领先)(?:所有|全部)?(?:基线|对照|现有|已有|其他|各)',
    '在\\s*(?:这|该|全部|所有)?\\s*(?:\\d+|[两二三四五六七八九十])\\s*(?:项|个)\\s*(?:核心|主要|评测)?(?:指标|维度|列|基准|数据集)(?:上|中)?(?:均|都)?(?:最优|最佳|第一|排名第一|位列第一|领先|优于|高于|低于)'
].join('|'), 'i');
const UNIVERSAL_NEGATION_RE = /(?:并非|不是|未达|未能|不再|并不|并非全部|不是所有|并非所有|未在所有|难以在所有|无法在所有)/;
const SELF_ROW_LABEL_RE = /^(?:ours?|proposed|this\s+(?:work|paper|method|model)|本文(?:方法|模型)?|所提(?:方法|模型)|本方法)\b/i;

function parseClaimedMetricCount(sentence) {
    const m = /(?:\b|这|该|全部|所有)\s*(\d+|[两二三四五六七八九十])\s*(?:项|个)\s*(?:核心|主要|评测)?(?:指标|维度|列|基准|数据集)/.exec(sentence);
    if (!m) return null;
    const cnMap = { 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    return cnMap[m[1]] || Number(m[1]) || null;
}

function findUniversalColumnSuperiorityIssues(sentence, table, parsed, context = {}) {
    const issues = [];
    if (!parsed || parsed.transposed) return issues;
    if (!UNIVERSAL_SUPERIORITY_RE.test(sentence)) return issues;
    if (UNIVERSAL_NEGATION_RE.test(sentence)) return issues;
    // Skip qualified scope like "在开源模型中" / "次优" / "提升幅度最高"
    if (NEGATED_OR_QUALIFIED_RE.test(sentence)) return issues;

    const exceptionScopes = extractExceptedScopes(sentence);
    const header = table.header || [];
    const allVerifiableCols = [];
    for (let c = parsed.firstMetricColIdx; c < header.length; c += 1) {
        const hText = String(header[c] || '').trim();
        const polarity = inferMetricPolarity(hText);
        if (!polarity) continue;
        allVerifiableCols.push({ colIndex: c, header: hText, polarity });
    }
    if (allVerifiableCols.length < 2) return issues;

    const claimedMetricCount = parseClaimedMetricCount(sentence);
    if (claimedMetricCount && allVerifiableCols.length < claimedMetricCount) {
        return issues;
    }

    const activeCols = allVerifiableCols.filter(col => !columnMatchesException(col.header, exceptionScopes));
    if (activeCols.length === 0) return issues;

    // Determine whether universal claim is polarity-aware ("最优/领先/排名第一/均优于/超过") or raw numerical ("均高于/均低于").
    const isPolarityOptimal = /(?:最优|最佳|第一|排名第一|位列第一|领先|胜出|优于|超过|SOTA)/i.test(sentence);
    const isNumericHigher = !isPolarityOptimal && /(?:均|全部|全面)高于/.test(sentence);
    const isNumericLower = !isPolarityOptimal && /(?:均|全部|全面)低于/.test(sentence);
    if (!isPolarityOptimal && !isNumericHigher && !isNumericLower) return issues;

    // Locate subject row & optional specific baseline row inside groups.
    const sentenceLower = sentence.toLowerCase();
    const mentionsSelf = /(?:本文|本方法|所提方法|我们的方法|\bours\b|\bproposed\b)/i.test(sentence);
    const compMatch = /(?:均|全部|全面)?(?:优于|高于|低于|超过|领先)/.exec(sentence);
    const beforeCompLower = compMatch ? sentence.slice(0, compMatch.index).toLowerCase() : sentenceLower;
    const afterCompLower = compMatch ? sentence.slice(compMatch.index + compMatch[0].length).toLowerCase() : '';
    // If "均高于各基线不足 10% 的水平" compares against an explicit numeric threshold rather than
    // claiming column-wide superiority over all table metrics, leave it to numeric verification.
    if (!isPolarityOptimal && /^\s*(?:所有|全部)?(?:各|其余)?(?:基线|对照|现有|已有|其他)?[^，,。；;\n]{0,12}(?:不足|不到|约|近)?\s*\d+(?:\.\d+)?\s*%/u.test(afterCompLower)) {
        return issues;
    }

    // Never invert ↓ columns into wanting higher numbers when checking "均高于" (and vice versa for "均低于" on mixed tables).
    const polarityMatchedCols = isPolarityOptimal
        ? activeCols
        : isNumericHigher
            ? activeCols.filter(col => col.polarity === 'up')
            : (activeCols.some(col => col.polarity === 'down')
                ? activeCols.filter(col => col.polarity === 'down')
                : activeCols);
    if (polarityMatchedCols.length === 0) return issues;

    let anyGroupChecked = false;
    let anyGroupSatisfied = false;
    let firstViolation = null;

    for (const grp of parsed.groups) {
        const nonRefItems = grp.items.filter(item => !item.isReference);
        if (nonRefItems.length < 2) continue;

        const matchIn = textLower => nonRefItems
            .filter(item => item.label.length >= 2 && textLower.includes(item.label.toLowerCase()))
            .sort((a, b) => b.label.length - a.label.length);

        let subjectCandidates = matchIn(beforeCompLower);
        if (subjectCandidates.length === 0 && mentionsSelf) {
            subjectCandidates = nonRefItems.filter(item => SELF_ROW_LABEL_RE.test(item.label));
        }
        if (subjectCandidates.length !== 1) continue;
        const subject = subjectCandidates[0];

        const explicitBaselineCandidates = afterCompLower
            ? matchIn(afterCompLower).filter(item => item.rowIndex !== subject.rowIndex)
            : [];
        const competingRows = explicitBaselineCandidates.length === 1
            ? explicitBaselineCandidates
            : nonRefItems.filter(item => item.rowIndex !== subject.rowIndex
                && !exceptionScopes.some(exc => exc.toLowerCase().includes(item.label.toLowerCase())));
        if (competingRows.length === 0) continue;

        anyGroupChecked = true;
        let groupViolation = null;
        let verifiedColsInGroup = 0;

        for (const col of polarityMatchedCols) {
            const subjNum = parseTableNumericCellDetailed(subject.row[col.colIndex]);
            if (!subjNum) continue;
            const compEntries = competingRows
                .map(item => {
                    const num = parseTableNumericCellDetailed(item.row[col.colIndex]);
                    return num && num.unitKind === subjNum.unitKind ? { ...item, ...num } : null;
                })
                .filter(Boolean);
            if (compEntries.length === 0) continue;
            verifiedColsInGroup += 1;

            const wantHigher = isPolarityOptimal ? col.polarity === 'up' : isNumericHigher;
            const bestComp = compEntries.reduce((best, cur) => (
                wantHigher
                    ? (cur.comparable > best.comparable ? cur : best)
                    : (cur.comparable < best.comparable ? cur : best)
            ));
            const beaten = wantHigher
                ? bestComp.comparable > subjNum.comparable + 1e-9
                : bestComp.comparable < subjNum.comparable - 1e-9;
            if (beaten && !groupViolation) {
                groupViolation = {
                    col,
                    wantHigher,
                    subject,
                    subjVal: subjNum.raw,
                    bestComp,
                    bestVal: bestComp.raw
                };
            }
        }

        if (verifiedColsInGroup === 0) continue;
        if (!groupViolation) {
            anyGroupSatisfied = true;
            break;
        }
        if (!firstViolation) firstViolation = groupViolation;
    }

    if (anyGroupChecked && !anyGroupSatisfied && firstViolation) {
        const v = firstViolation;
        const dirLabel = v.col.polarity === 'up' ? '越高越好（↑）' : '越低越好（↓）';
        issues.push({
            code: 'table_universal_superiority_contradiction',
            tableIndex: context.tableIndex || null,
            sectionIndex: context.sectionIndex ?? null,
            sectionHeading: context.sectionHeading || '',
            ...(context.inSectionHeading ? { inSectionHeading: true } : {}),
            columnHeader: v.col.header,
            polarity: v.col.polarity,
            claimedRow: v.subject.label,
            claimedValue: v.subjVal,
            bestRow: v.bestComp.label,
            bestValue: v.bestVal,
            clause: sentence,
            message: `第 ${context.tableIndex || '?'} 张表全列领先/最优断言与表内数据矛盾：正文宣称「${v.subject.label}」在全部非豁免指标上领先/最优，但列「${v.col.header}」（${dirLabel}）中「${v.subject.label}」为 ${v.subjVal}，落后于「${v.bestComp.label}」的 ${v.bestVal}`
        });
    }
    return issues;
}

function evalTokenPolarity(candidate) {
    if (!candidate) return null;
    if (/\bgap\s+closure\b/i.test(candidate)) return 'up';
    if (DISTANCE_BACKBONE_OVERRIDE_RE.test(candidate)) return 'down';
    let hitLower = false;
    let hitHigher = false;
    for (const { re } of LOWER_METRIC_PATTERNS) {
        if (re.test(candidate)) { hitLower = true; break; }
    }
    for (const { re } of HIGHER_METRIC_PATTERNS) {
        if (re.test(candidate)) { hitHigher = true; break; }
    }
    if (hitLower && !hitHigher) return 'down';
    if (hitHigher && !hitLower) return 'up';
    return null;
}

function inferMetricPolarity(headerText) {
    const text = String(headerText || '').trim();
    if (!text) return null;
    const hasUp = text.includes('↑');
    const hasDown = text.includes('↓');
    if (hasUp && !hasDown) return 'up';
    if (hasDown && !hasUp) return 'down';
    if (hasUp && hasDown) return null;

    if (/\bgap\s+closure\b/i.test(text)) return 'up';

    const parenContents = [...text.matchAll(/\(([^()]*)\)/g)].map(m => m[1].trim()).filter(Boolean);
    const withoutParens = text.replace(/\([^()]*\)/g, ' ').replace(/\s+/g, ' ').trim();

    if (DISTANCE_BACKBONE_OVERRIDE_RE.test(withoutParens)) {
        return REDUCTION_OR_GAIN_RE.test(text) ? 'up' : 'down';
    }

    const outerPol = evalTokenPolarity(withoutParens);
    const innerPols = parenContents.map(p => evalTokenPolarity(p)).filter(Boolean);
    const uniqueInner = [...new Set(innerPols)];
    const innerPol = uniqueInner.length === 1 ? uniqueInner[0] : null;

    let resolved = null;
    if (innerPol && !outerPol) {
        resolved = innerPol;
    } else if (outerPol && !innerPol) {
        resolved = outerPol;
    } else if (outerPol && innerPol) {
        if (outerPol === innerPol) {
            resolved = outerPol;
        } else {
            const outerIsCondition = /\b(?:low[-\s]?latency|packet\s+loss|loss\s+concealment|error\s+correction|no[-\s]?loss)\b/i.test(withoutParens);
            resolved = outerIsCondition ? innerPol : null;
        }
    } else {
        resolved = evalTokenPolarity(text);
    }

    if (resolved === 'down' && REDUCTION_OR_GAIN_RE.test(text)) {
        return 'up';
    }
    return resolved;
}

const UNIT_SCALE_MAP = {
    ms: { kind: 'time', scale: 1e-3 },
    s: { kind: 'time', scale: 1 },
    sec: { kind: 'time', scale: 1 },
    secs: { kind: 'time', scale: 1 },
    hz: { kind: 'freq', scale: 1 },
    khz: { kind: 'freq', scale: 1e3 },
    mhz: { kind: 'freq', scale: 1e6 },
    ghz: { kind: 'freq', scale: 1e9 },
    bps: { kind: 'bitrate', scale: 1 },
    kbps: { kind: 'bitrate', scale: 1e3 },
    mbps: { kind: 'bitrate', scale: 1e6 },
    kb: { kind: 'bytes', scale: 1e3 },
    mb: { kind: 'bytes', scale: 1e6 },
    gb: { kind: 'bytes', scale: 1e9 },
    kib: { kind: 'bytes', scale: 1024 },
    mib: { kind: 'bytes', scale: 1024 ** 2 },
    gib: { kind: 'bytes', scale: 1024 ** 3 },
    k: { kind: 'count', scale: 1e3 },
    m: { kind: 'count', scale: 1e6 },
    b: { kind: 'count', scale: 1e9 },
    g: { kind: 'count', scale: 1e9 },
    '%': { kind: 'pct', scale: 1 },
    db: { kind: 'db', scale: 1 }
};

function stripCellFormattingAndFootnotes(rawCell) {
    let text = String(rawCell || '').trim();
    if (!text) return '';
    let prev = null;
    while (text !== prev) {
        prev = text;
        text = text.replace(/<sup\b[^>]*>\s*[†‡§¶∗*]+\s*<\/sup>/gi, '').trim();
        text = text.replace(/<\/?(?:u|b|i|em|strong)>/gi, '').trim();
        text = text.replace(/\s*[†‡§¶∗]+$/g, '').trim();
        text = text.replace(/\s+\*+$/g, '').trim();
        text = text.replace(/^(\*\*\*|\*\*|\*|__|_)([\s\S]+?)\1(?:\*+)?$/, '$2').trim();
        if (!/^\*/.test(text)) {
            text = text.replace(/\*+$/g, '').trim();
        }
    }
    return text;
}

function parseTableNumericCellDetailed(rawCell) {
    let text = stripCellFormattingAndFootnotes(rawCell);
    if (!text) return null;
    text = text.replace(/\s*(?:±|\+\/-)\s*[+\-\u2212]?\d[\d.,]*(?:e[+-]?\d+)?%?\s*$/i, '').trim();
    text = text.replace(/\s*\(\s*[+\-\u2212]?\d[\d.,]*(?:e[+-]?\d+)?%?\s*\)\s*$/i, '').trim();
    text = stripCellFormattingAndFootnotes(text);
    if (!text) return null;
    if (/[\/|]/.test(text)) return null;
    if (/^\d+(?:\.\d+)?\s*[–—-]\s*\d+(?:\.\d+)?/.test(text)) return null;
    text = text.replace(/\u2212/g, '-').replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/g, '$1');
    const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(%|dB|ms|secs?|s|k?M?G?Hz|k?M?bps|[KMG]i?B|[KMBG])?$/i.exec(text);
    if (!m) return null;
    const rawVal = Number(m[1]);
    if (!Number.isFinite(rawVal)) return null;
    const unitRaw = (m[2] || '').toLowerCase();
    const unitInfo = unitRaw ? UNIT_SCALE_MAP[unitRaw] : null;
    return {
        raw: rawVal,
        comparable: unitInfo ? rawVal * unitInfo.scale : rawVal,
        unitKind: unitInfo ? unitInfo.kind : ''
    };
}

function parseTableNumericCell(rawCell) {
    const detailed = parseTableNumericCellDetailed(rawCell);
    return detailed ? detailed.raw : null;
}

function cleanRowLabel(raw) {
    return stripCellFormattingAndFootnotes(raw).replace(/\s+/g, ' ').trim();
}

function isReferenceOrOracleRow(label) {
    return REFERENCE_ROW_RE.test(cleanRowLabel(label));
}

function isSectionDividerRow(row) {
    const nonEmpty = row.map(c => String(c || '').trim()).filter(Boolean);
    if (nonEmpty.length !== 1) return false;
    return parseTableNumericCell(nonEmpty[0]) === null;
}

function extractHeaderTokens(headerText) {
    const raw = String(headerText || '').trim();
    if (!raw) return { metricTokens: [], qualifierTokens: [] };
    const metricTokens = [];
    for (const { token, cs, re } of [...LOWER_METRIC_PATTERNS, ...HIGHER_METRIC_PATTERNS]) {
        if (re.test(raw)) metricTokens.push({ token, cs });
    }
    const cleanWords = raw
        .replace(/[↑↓()\[\],:;]/g, ' ')
        .split(/\s+/)
        .map(w => w.trim())
        .filter(w => w.length >= 2 && !/^(?:dB|ms|Hz|kHz|kbps|%|metrics?|quality|score|scores|avg|average|mean|all|total)$/i.test(w));
    const metricSet = new Set(metricTokens.map(t => t.token.toLowerCase()));
    const qualifierTokens = cleanWords.filter(w => !metricSet.has(w.toLowerCase()));
    return { metricTokens, qualifierTokens };
}

function extractClauseNumbers(clause) {
    const normalized = String(clause || '').replace(/\u2212/g, '-');
    const results = [];
    const re = /(?<![A-Za-z0-9_.-])([+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(?:(?:\s*(%|dB|ms|secs?|s|k?M?G?Hz|k?M?bps|[KMG]i?B|[KMBG]))(?![A-Za-z0-9_])|(?![A-Za-z0-9_]))/gi;
    let m;
    while ((m = re.exec(normalized)) !== null) {
        const rawVal = Number(m[1].replace(/,/g, ''));
        if (!Number.isFinite(rawVal)) continue;
        const unitRaw = (m[2] || '').toLowerCase();
        const unitInfo = unitRaw ? UNIT_SCALE_MAP[unitRaw] : null;
        results.push({
            raw: m[1],
            value: rawVal,
            comparable: unitInfo ? rawVal * unitInfo.scale : rawVal,
            unitKind: unitInfo ? unitInfo.kind : '',
            index: m.index
        });
    }
    return results;
}

function clauseNumberMatchesEntry(cn, entry) {
    if (cn.unitKind && entry.unitKind) {
        if (cn.unitKind !== entry.unitKind) return false;
        return Math.abs(cn.comparable - entry.comparable) <= 1e-9;
    }
    return Math.abs(cn.value - entry.raw) <= 1e-9;
}

function buildComparableGroups(table) {
    const header = table.header || [];
    const rows = table.rows || [];
    if (header.length < 2 || rows.length < 2) return null;

    const col0Header = cleanRowLabel(header[0]);
    const otherColsPolarity = header.slice(1).map(h => inferMetricPolarity(h));
    if (TRANSPOSED_ROW_HEADER_RE.test(col0Header) && otherColsPolarity.every(p => p === null)) {
        return { transposed: true, groups: [] };
    }

    const hasGroupCol = header.length >= 3
        && GROUP_COL_HEADER_RE.test(col0Header)
        && ENTITY_COL_HEADER_RE.test(cleanRowLabel(header[1]));
    const labelColIdx = hasGroupCol ? 1 : 0;
    const firstMetricColIdx = hasGroupCol ? 2 : 1;

    const groups = new Map();
    let currentSection = '__default__';
    let lastGroupVal = '';

    for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        const row = rows[rIdx];
        if (!Array.isArray(row) || row.length !== header.length) continue;
        if (isSectionDividerRow(row)) {
            currentSection = cleanRowLabel(row.find(c => String(c || '').trim()) || `sec_${rIdx}`);
            lastGroupVal = '';
            continue;
        }
        let groupKey = currentSection;
        if (hasGroupCol) {
            const gVal = cleanRowLabel(row[0]);
            if (gVal) lastGroupVal = gVal;
            groupKey = `${currentSection}::${lastGroupVal || '__ungrouped__'}`;
        }
        const label = cleanRowLabel(row[labelColIdx]);
        if (!groups.has(groupKey)) groups.set(groupKey, []);
        groups.get(groupKey).push({ rowIndex: rIdx, label, row, isReference: isReferenceOrOracleRow(label) });
    }

    return {
        transposed: false,
        labelColIdx,
        firstMetricColIdx,
        groups: [...groups.entries()].map(([key, items]) => ({ key, items }))
    };
}

function matchReferencedColumns(clause, table, firstMetricColIdx) {
    const header = table.header || [];
    const candidates = [];
    for (let c = firstMetricColIdx; c < header.length; c += 1) {
        const hText = String(header[c] || '').trim();
        const polarity = inferMetricPolarity(hText);
        if (!polarity) continue;
        const { metricTokens, qualifierTokens } = extractHeaderTokens(hText);
        const matchedMetric = metricTokens.some(({ token, cs }) => buildMetricTokenRegex(token, cs).test(clause));
        const strippedHeader = hText.replace(/[↑↓]/g, '').trim().toLowerCase();
        const exactHeaderMatch = strippedHeader.length >= 2 && clause.toLowerCase().includes(strippedHeader);
        if (!matchedMetric && !exactHeaderMatch) continue;
        const matchedQualifiers = qualifierTokens.filter(q => buildMetricTokenRegex(q, false).test(clause)).length;
        candidates.push({ colIndex: c, header: hText, polarity, matchedQualifiers, totalQualifiers: qualifierTokens.length });
    }
    if (candidates.length <= 1) return candidates;
    const maxQual = Math.max(...candidates.map(item => item.matchedQualifiers));
    if (maxQual > 0) {
        return candidates.filter(item => item.matchedQualifiers === maxQual);
    }
    return candidates;
}

function buildFenceAwareSectionBounds(lines, sections = null) {
    const bounds = [];
    let fence = null;
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const line = lines[lineIdx];
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fenceMatch) {
            if (!fence) {
                if (!(fenceMatch[1][0] === '`' && line.slice(fenceMatch[0].length).includes('`'))) {
                    fence = fenceMatch[1];
                    continue;
                }
            } else {
                if (fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length
                    && line.slice(fenceMatch[0].length).trim() === '') fence = null;
                continue;
            }
        }
        if (fence) continue;
        const hm = /^###\s+(.+)$/.exec(line);
        if (hm) {
            if (bounds.length > 0) bounds[bounds.length - 1].endLine = lineIdx - 1;
            const heading = hm[1].trim();
            let resolvedIndex = bounds.length;
            if (Array.isArray(sections) && sections.length > 0) {
                const exactIdx = sections.findIndex((s, idx) => (
                    idx >= resolvedIndex && String(s?.heading || '').trim() === heading
                ));
                if (exactIdx >= 0) resolvedIndex = exactIdx;
                else if (resolvedIndex >= sections.length) resolvedIndex = null;
            }
            bounds.push({
                index: resolvedIndex,
                heading,
                startLine: lineIdx,
                endLine: lines.length - 1
            });
        }
    }
    return bounds;
}

function extractAdjacentParagraphsByLines(lines, startLine, endLine, secStartLine, secEndLine) {
    const adjacent = [];
    // 包含所属 ### 小节标题与紧邻表前的 #### 四级标题，拦截标题内“十二项基准最优”等与表内数据矛盾的极值断言
    if (secStartLine >= 0 && secStartLine < lines.length && /^#{3,4}\s+\S/.test(lines[secStartLine].trim())) {
        const trimmed = lines[secStartLine].trim();
        adjacent.push({
            text: trimmed.replace(/^#{3,4}\s+/, ''),
            inSectionHeading: /^###\s+\S/.test(trimmed)
        });
    }
    let i = startLine - 1;
    while (i >= secStartLine && !lines[i].trim()) i -= 1;
    if (i >= secStartLine && !lines[i].trim().startsWith('|') && !lines[i].trim().startsWith('#')) {
        const paraLines = [];
        while (i >= secStartLine && lines[i].trim() && !lines[i].trim().startsWith('|') && !lines[i].trim().startsWith('#')) {
            paraLines.unshift(lines[i].trim());
            i -= 1;
        }
        if (paraLines.length > 0) adjacent.push({ text: paraLines.join(' '), inSectionHeading: false });
        while (i >= secStartLine && !lines[i].trim()) i -= 1;
    }
    if (i > secStartLine && /^####\s+\S/.test(lines[i].trim())) {
        adjacent.push({ text: lines[i].trim().replace(/^####\s+/, ''), inSectionHeading: false });
    }
    let j = endLine + 1;
    while (j <= secEndLine && !lines[j].trim()) j += 1;
    if (j <= secEndLine && !lines[j].trim().startsWith('|') && !lines[j].trim().startsWith('#')) {
        const paraLines = [];
        while (j <= secEndLine && lines[j].trim() && !lines[j].trim().startsWith('|') && !lines[j].trim().startsWith('#')) {
            paraLines.push(lines[j].trim());
            j += 1;
        }
        if (paraLines.length > 0) adjacent.push({ text: paraLines.join(' '), inSectionHeading: false });
    }
    return adjacent;
}

const COMPARATIVE_BASELINE_CUE_RE = /(?:对|对比|相比|相较于?|较|高于|低于|优于|领先|超越|反超|胜过|比)\s*[^，,。；;\n]{0,48}$/;

function isComparativeBaselineNumber(clause, numIndex) {
    const rawWindow = clause.slice(Math.max(0, numIndex - 64), numIndex);
    const lastBreak = Math.max(
        rawWindow.lastIndexOf('，'),
        rawWindow.lastIndexOf(','),
        rawWindow.lastIndexOf('。'),
        rawWindow.lastIndexOf('；'),
        rawWindow.lastIndexOf(';'),
        rawWindow.lastIndexOf('\n')
    );
    const beforeNum = lastBreak >= 0 ? rawWindow.slice(lastBreak + 1) : rawWindow;
    return COMPARATIVE_BASELINE_CUE_RE.test(beforeNum);
}

function splitAtomicClauses(para) {
    return String(para || '')
        .split(/(?:[。！？!?；;，,\n]+|(?:但是|然而|不过|尽管|虽然|但(?=[\u4e00-\u9fffA-Za-z])))/)
        .map(s => s.trim())
        .filter(Boolean);
}

function findTableExtremaIssues(article, sections = null, options = {}) {
    const text = String(article || '');
    const changes = [];
    if (options.verifyComparisons) {
        for (const [sectionIndex, part] of text.split(/^###\s+/m).entries()) {
            for (const message of require('./comparison-evidence').changeIssues(part)) {
                changes.push({ code: 'table_extrema_contradiction', sectionIndex: sectionIndex ? sectionIndex - 1 : null, message });
            }
        }
    }
    const tables = extractMarkdownTables(text);
    if (tables.length === 0) return changes;

    const lines = text.split(/\r?\n/);
    const sectionBounds = buildFenceAwareSectionBounds(lines, sections);
    const locateSection = lineIdx => {
        const found = sectionBounds.find(b => lineIdx >= b.startLine && lineIdx <= b.endLine);
        if (found) return found;
        return {
            index: Array.isArray(sections) && sections.length === 1 ? 0 : null,
            heading: '',
            startLine: 0,
            endLine: lines.length - 1
        };
    };

    const issues = changes;
    const seenKeys = new Set();

    for (let tIdx = 0; tIdx < tables.length; tIdx += 1) {
        const table = tables[tIdx];
        const parsed = buildComparableGroups(table);
        const startLine = Number.isInteger(table.startLine) ? table.startLine : 0;
        const endLine = Number.isInteger(table.endLine) ? table.endLine : startLine;
        const sec = locateSection(startLine);
        const adjacentParagraphs = extractAdjacentParagraphsByLines(
            lines, startLine, endLine, sec.startLine, sec.endLine
        );

        if (options.verifyComparisons) {
            const comparison = require('./comparison-evidence');
            const adjacent = adjacentParagraphs.map(entry => entry.text).join('\n');
            for (const message of [...comparison.editShareIssues(adjacent, table, options.onComparisonReview), ...comparison.columnIssues(adjacent, [table])]) {
                if (seenKeys.has(message)) continue;
                seenKeys.add(message);
                issues.push({ code: 'table_extrema_contradiction', sectionIndex: sec.index,
                    tableIndex: tIdx + 1, message });
            }
        }
        if (!parsed) continue;
        if (parsed.transposed) {
            const header = table.header || [];
            const rows = table.rows || [];
            for (const paraEntry of adjacentParagraphs) {
                for (const clause of splitAtomicClauses(paraEntry.text)) {
                    if (!SUPERLATIVE_CLAIM_RE.test(clause)) continue;
                    if (NEGATED_OR_QUALIFIED_RE.test(clause)) continue;
                    const clauseNums = extractClauseNumbers(clause);
                    if (clauseNums.length === 0) continue;
                    const saysHighest = /最高/.test(clause);
                    const saysLowest = /最低/.test(clause);
                    const saysOptimal = /(?:最优|最佳|(?<![A-Za-z])SOTA(?![A-Za-z])|排名第一|位列第一|全表第一|第一名)/i.test(clause);

                    for (const row of rows) {
                        if (!Array.isArray(row) || row.length !== header.length || isSectionDividerRow(row)) continue;
                        const rowLabel = cleanRowLabel(row[0]);
                        if (rowLabel.length < 3 || !buildMetricTokenRegex(rowLabel).test(clause)) continue;
                        const rowPol = inferMetricPolarity(rowLabel);
                        let targetDir = rowPol;
                        if (!targetDir) {
                            if (saysHighest && !saysLowest) targetDir = 'up';
                            else if (saysLowest && !saysHighest) targetDir = 'down';
                            else continue;
                        } else if (!saysOptimal) {
                            if (saysHighest && targetDir !== 'up') continue;
                            if (saysLowest && targetDir !== 'down') continue;
                        }

                        const entries = [];
                        for (let c = 1; c < header.length; c += 1) {
                            const colLabel = cleanRowLabel(header[c]);
                            if (isReferenceOrOracleRow(colLabel)) continue;
                            const numInfo = parseTableNumericCellDetailed(row[c]);
                            if (numInfo !== null) entries.push({ colIndex: c, label: colLabel, ...numInfo });
                        }
                        if (entries.length < 2) continue;
                        const unitKinds = new Set(entries.map(e => e.unitKind));
                        if (unitKinds.size > 1) continue;

                        const bestEntry = entries.reduce((best, cur) => (
                            targetDir === 'up'
                                ? (cur.comparable > best.comparable ? cur : best)
                                : (cur.comparable < best.comparable ? cur : best)
                        ));
                        if (clauseNums.some(cn => clauseNumberMatchesEntry(cn, bestEntry))) continue;

                        const labelMatched = entries.filter(
                            e => e.label.length >= 2 && clause.toLowerCase().includes(e.label.toLowerCase())
                        );
                        const candidateEntries = labelMatched.length > 0 ? labelMatched : entries;
                        for (const cn of clauseNums) {
                            if (isComparativeBaselineNumber(clause, cn.index)) continue;
                            const hit = candidateEntries.find(e => clauseNumberMatchesEntry(cn, e));
                            if (!hit) continue;
                            const strictlyBeaten = targetDir === 'up'
                                ? (bestEntry.comparable > hit.comparable + 1e-9)
                                : (bestEntry.comparable < hit.comparable - 1e-9);
                            if (!strictlyBeaten) break;
                            const key = `tex:${tIdx}:${rowLabel}:${hit.raw}:${bestEntry.raw}`;
                            if (!seenKeys.has(key)) {
                                seenKeys.add(key);
                                const dirLabel = targetDir === 'up' ? '越高越好（↑）' : '越低越好（↓）';
                                issues.push({
                                    code: 'table_extrema_contradiction',
                                    tableIndex: tIdx + 1,
                                    sectionIndex: sec.index,
                                    sectionHeading: sec.heading,
                                    ...(paraEntry.inSectionHeading ? { inSectionHeading: true } : {}),
                                    columnHeader: rowLabel,
                                    polarity: targetDir,
                                    claimedValue: hit.raw,
                                    claimedRow: hit.label,
                                    bestValue: bestEntry.raw,
                                    bestRow: bestEntry.label,
                                    clause,
                                    message: `第 ${tIdx + 1} 张转置表极值断言与表内数据矛盾：正文将「${hit.label}」在行「${rowLabel}」（${dirLabel}）的数值 ${hit.raw} 称作极值/最优，但同行「${bestEntry.label}」已取得更优值 ${bestEntry.raw}`
                                });
                            }
                            break;
                        }
                    }
                }
            }
            continue;
        }

        for (const paraEntry of adjacentParagraphs) {
            const paraSentences = String(paraEntry.text || '')
                .split(/(?<=[。！？!?；;\n])/u)
                .map(s => s.trim())
                .filter(Boolean);
            for (const pwIssue of findPairwiseComparisonIssues(paraEntry.text, {
                tableIndex: tIdx + 1,
                sectionIndex: sec.index,
                sectionHeading: sec.heading,
                inSectionHeading: paraEntry.inSectionHeading
            })) {
                const key = `pw:${tIdx}:${pwIssue.operator}:${pwIssue.claimedLeft}:${pwIssue.claimedRight}`;
                if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    issues.push(pwIssue);
                }
            }
            for (const sent of paraSentences) {
                for (const uniIssue of findUniversalColumnSuperiorityIssues(sent, table, parsed, {
                    tableIndex: tIdx + 1,
                    sectionIndex: sec.index,
                    sectionHeading: sec.heading,
                    inSectionHeading: paraEntry.inSectionHeading
                })) {
                    const key = `uni:${tIdx}:${uniIssue.columnHeader}:${uniIssue.claimedRow}:${uniIssue.claimedValue}:${uniIssue.bestValue}`;
                    if (!seenKeys.has(key)) {
                        seenKeys.add(key);
                        issues.push(uniIssue);
                    }
                }
            }
            for (const sent of paraSentences) {
                const sentenceExceptions = extractExceptedScopes(sent);
                const sentenceRowClassExcluded = rowOrClassMatchesException(parsed.groups, sentenceExceptions);
                for (const clause of splitAtomicClauses(sent)) {
                    if (!SUPERLATIVE_CLAIM_RE.test(clause)) continue;
                    if (NEGATED_OR_QUALIFIED_RE.test(clause)) continue;
                    if (sentenceRowClassExcluded) continue;

                    const rawMatchedCols = matchReferencedColumns(clause, table, parsed.firstMetricColIdx);
                    const matchedCols = sentenceExceptions.length > 0
                        ? rawMatchedCols.filter(col => !columnMatchesException(col.header, sentenceExceptions))
                        : rawMatchedCols;
                    if (matchedCols.length === 0) continue;

                    const saysOptimal = /(?:最优|最佳|(?<![A-Za-z])SOTA(?![A-Za-z])|排名第一|位列第一|全表第一|第一名)/i.test(clause);
                    const saysHighest = /最高/.test(clause);
                    const saysLowest = /最低/.test(clause);

                    if (saysOptimal && (saysHighest !== saysLowest) && matchedCols.length === 1) {
                        const col = matchedCols[0];
                        const inverted = (col.polarity === 'down' && saysHighest) || (col.polarity === 'up' && saysLowest);
                        if (inverted) {
                            const key = `inv:${tIdx}:${col.colIndex}:${clause.slice(0, 40)}`;
                            if (!seenKeys.has(key)) {
                                seenKeys.add(key);
                                issues.push({
                                    code: 'metric_polarity_inverted',
                                    tableIndex: tIdx + 1,
                                    sectionIndex: sec.index,
                                    sectionHeading: sec.heading,
                                    ...(paraEntry.inSectionHeading ? { inSectionHeading: true } : {}),
                                    columnHeader: col.header,
                                    polarity: col.polarity,
                                    clause,
                                    message: `第 ${tIdx + 1} 张表邻近评述存在指标方向矛盾：列「${col.header}」为${col.polarity === 'down' ? '越低越好（↓）' : '越高越好（↑）'}，但正文将其「${saysHighest ? '最高' : '最低'}」描述为最优（原句：「${clause.slice(0, 80)}」）`
                                });
                            }
                            continue;
                        }
                    }

                    const clauseNums = extractClauseNumbers(clause);
                    if (clauseNums.length === 0) continue;

                    const colViolations = [];
                    let matchedAnyValue = false;

                    for (const col of matchedCols) {
                        const hasUnconditionalRank = /(?:排名第一|位列第一|全表第一|第一名|全表最[高优低佳]|(?<![A-Za-z])SOTA(?![A-Za-z]))/i.test(clause);
                        if (!hasUnconditionalRank) {
                            if (/\b(?:best|opt(?:imal)?)\b|最佳|最优/i.test(col.header) && !/(?:最高|最低)/.test(clause)) continue;
                            if (/\b(?:max|peak)\b|最高/i.test(col.header) && !/(?:最优|最佳|最低)/.test(clause)) continue;
                            if (/\bmin(?:dcf)?\b|最低/i.test(col.header) && !/(?:最优|最佳|最高)/.test(clause)) continue;
                        }

                        const targetDir = col.polarity;
                        if (!saysOptimal) {
                            if (saysHighest && !saysLowest && targetDir !== 'up') continue;
                            if (saysLowest && !saysHighest && targetDir !== 'down') continue;
                        }

                        let foundInThisCol = false;
                        let colHasUnbeatenMatch = false;
                        let sampleViolation = null;

                        for (const grp of parsed.groups) {
                            const entries = grp.items
                                .map(item => {
                                    const numInfo = parseTableNumericCellDetailed(item.row[col.colIndex]);
                                    return numInfo ? { ...item, ...numInfo } : null;
                                })
                                .filter(Boolean);
                            const modelEntries = entries.filter(item => !item.isReference);
                            if (modelEntries.length < 2) continue;

                            const unitKinds = new Set(modelEntries.map(e => e.unitKind));
                            if (unitKinds.size > 1) continue;

                            const bestEntry = modelEntries.reduce((best, cur) => (
                                targetDir === 'up'
                                    ? (cur.comparable > best.comparable ? cur : best)
                                    : (cur.comparable < best.comparable ? cur : best)
                            ));

                            if (clauseNums.some(cn => clauseNumberMatchesEntry(cn, bestEntry))) {
                                foundInThisCol = true;
                                colHasUnbeatenMatch = true;
                                continue;
                            }

                            const labelMatchedEntries = modelEntries.filter(
                                e => e.label.length >= 2 && clause.toLowerCase().includes(e.label.toLowerCase())
                            );
                            const candidateEntries = labelMatchedEntries.length > 0 ? labelMatchedEntries : modelEntries;

                            for (const cn of clauseNums) {
                                if (isComparativeBaselineNumber(clause, cn.index)) continue;
                                const hit = candidateEntries.find(e => clauseNumberMatchesEntry(cn, e));
                                if (!hit) continue;
                                foundInThisCol = true;
                                matchedAnyValue = true;
                                const strictlyBeaten = targetDir === 'up'
                                    ? (bestEntry.comparable > hit.comparable + 1e-9)
                                    : (bestEntry.comparable < hit.comparable - 1e-9);
                                if (!strictlyBeaten) {
                                    colHasUnbeatenMatch = true;
                                } else if (!sampleViolation) {
                                    sampleViolation = {
                                        col,
                                        targetDir,
                                        claimedValue: hit.raw,
                                        claimedRow: hit.label,
                                        bestValue: bestEntry.raw,
                                        bestRow: bestEntry.label
                                    };
                                }
                            }
                        }

                        if (foundInThisCol && !colHasUnbeatenMatch && sampleViolation) {
                            colViolations.push(sampleViolation);
                        } else if (foundInThisCol && colHasUnbeatenMatch) {
                            colViolations.length = 0;
                            matchedAnyValue = false;
                            break;
                        }
                    }

                    if (matchedAnyValue && colViolations.length > 0) {
                        const v = colViolations[0];
                        const key = `ext:${tIdx}:${v.col.colIndex}:${v.claimedValue}:${v.bestValue}`;
                        if (!seenKeys.has(key)) {
                            seenKeys.add(key);
                            const dirLabel = v.targetDir === 'up' ? '越高越好（↑）' : '越低越好（↓）';
                            issues.push({
                                code: 'table_extrema_contradiction',
                                tableIndex: tIdx + 1,
                                sectionIndex: sec.index,
                                sectionHeading: sec.heading,
                                ...(paraEntry.inSectionHeading ? { inSectionHeading: true } : {}),
                                columnHeader: v.col.header,
                                polarity: v.targetDir,
                                claimedValue: v.claimedValue,
                                claimedRow: v.claimedRow,
                                bestValue: v.bestValue,
                                bestRow: v.bestRow,
                                clause,
                                message: `第 ${tIdx + 1} 张表极值断言与表内数据矛盾：正文将「${v.claimedRow || v.claimedValue}」在列「${v.col.header}」（${dirLabel}）的数值 ${v.claimedValue} 称作极值/最优，但同表同组「${v.bestRow}」已取得更优值 ${v.bestValue}`
                            });
                        }
                    }
                }
            }
        }
    }

    return issues;
}

function findExtremaIssuesAgainstTables(narrativeText, tables, options = {}) {
    const text = String(narrativeText || '').trim();
    const list = Array.isArray(tables) ? tables : [];
    if (!text || list.length === 0) return [];
    const issues = [];
    const seen = new Set();

    // 1. Direct pairwise scalar/vector contradictions in narrativeText.
    for (const pw of findPairwiseComparisonIssues(text, { tableIndex: null })) {
        const key = `xpw:${pw.operator}:${pw.claimedLeft}:${pw.claimedRight}`;
        if (!seen.has(key)) {
            seen.add(key);
            issues.push(pw);
        }
    }

    const parsedTables = list.map((table, idx) => ({
        table,
        tableIndex: idx + 1,
        parsed: buildComparableGroups(table)
    })).filter(entry => entry.parsed && !entry.parsed.transposed);

    const sentences = text.split(/(?<=[。！？!?；;\n])/u).map(s => s.trim()).filter(Boolean);

    // 2. Universal-column superiority claims cross-checked against bound tables.
    //    Only flag when at least one bound table checks the subject & fails AND no bound table satisfies it!
    for (const sent of sentences) {
        if (!UNIVERSAL_SUPERIORITY_RE.test(sent) || UNIVERSAL_NEGATION_RE.test(sent)
            || NEGATED_OR_QUALIFIED_RE.test(sent)) continue;
        const perTableViolations = [];
        let satisfiedElsewhere = false;
        const explicitTableNum = /(?:表|Table|Tab\.)\s*(\d+)/i.exec(sent);
        for (const entry of parsedTables) {
            const vList = findUniversalColumnSuperiorityIssues(sent, entry.table, entry.parsed, {
                tableIndex: entry.tableIndex
            });
            if (vList.length > 0) {
                perTableViolations.push({ entry, issues: vList });
            } else {
                // Check if this table actually had the subject row and satisfied all active columns.
                const claimedCount = parseClaimedMetricCount(sent);
                const excScopes = extractExceptedScopes(sent);
                const verifiableCols = (entry.table.header || []).slice(entry.parsed.firstMetricColIdx)
                    .filter(h => inferMetricPolarity(h) !== null && !columnMatchesException(h, excScopes));
                const sentLower = sent.toLowerCase();
                const mentionsSelf = /(?:本文|本方法|所提方法|我们的方法|\bours\b|\bproposed\b)/i.test(sent);
                const hasSubject = entry.parsed.groups.some(g => g.items.some(item => !item.isReference
                    && ((item.label.length >= 2 && sentLower.includes(item.label.toLowerCase()))
                        || (mentionsSelf && SELF_ROW_LABEL_RE.test(item.label)))));
                if (hasSubject && verifiableCols.length >= Math.max(2, claimedCount || 2)) {
                    satisfiedElsewhere = true;
                }
            }
        }
        if (perTableViolations.length > 0 && (!satisfiedElsewhere || explicitTableNum)) {
            const chosen = perTableViolations[0].issues[0];
            const key = `xuni:${chosen.columnHeader}:${chosen.claimedRow}:${chosen.claimedValue}:${chosen.bestValue}`;
            if (!seen.has(key)) {
                seen.add(key);
                issues.push(chosen);
            }
        }
    }

    // 3. Single-metric superlative contradictions against bound tables (zero-FP across multi-table articles).
    for (const sent of sentences) {
        const tableViolations = [];
        for (const entry of parsedTables) {
            const synthetic = `### 跨阶段核验\n\n${sent}\n\n${entry.table.markdown}`;
            const found = findTableExtremaIssues(synthetic)
                .filter(i => i.code === 'table_extrema_contradiction' || i.code === 'metric_polarity_inverted');
            if (found.length > 0) {
                tableViolations.push(...found.map(item => ({ ...item, tableIndex: entry.tableIndex })));
            }
        }
        for (const item of tableViolations) {
            // Confirm no other table makes (columnHeader, claimedValue) an unbeaten best.
            if (item.code === 'table_extrema_contradiction' && item.claimedValue !== undefined) {
                const unbeatenElsewhere = parsedTables.some(entry => {
                    if (entry.tableIndex === item.tableIndex) return false;
                    const cols = matchReferencedColumns(item.clause || sent, entry.table, entry.parsed.firstMetricColIdx);
                    return cols.some(col => entry.parsed.groups.some(grp => {
                        const modelEntries = grp.items
                            .filter(r => !r.isReference)
                            .map(r => parseTableNumericCellDetailed(r.row[col.colIndex]))
                            .filter(Boolean);
                        if (modelEntries.length < 2) return false;
                        const best = modelEntries.reduce((b, cur) => (
                            col.polarity === 'up'
                                ? (cur.comparable > b.comparable ? cur : b)
                                : (cur.comparable < b.comparable ? cur : b)
                        ));
                        return Math.abs(best.raw - item.claimedValue) <= 1e-9;
                    }));
                });
                if (unbeatenElsewhere) continue;
            }
            const key = `xext:${item.code}:${item.columnHeader}:${item.claimedValue}:${item.bestValue}`;
            if (!seen.has(key)) {
                seen.add(key);
                issues.push(item);
            }
        }
    }
    return issues;
}

module.exports = {
    LOWER_IS_BETTER_TOKENS,
    HIGHER_IS_BETTER_TOKENS,
    inferMetricPolarity,
    parseTableNumericCell,
    parseTableNumericCellDetailed,
    extractExceptedScopes,
    findPairwiseComparisonIssues,
    findUniversalColumnSuperiorityIssues,
    findExtremaIssuesAgainstTables,
    findTableExtremaIssues
};
