'use strict';
// Offline counterfactual only. Never feed a diagnostic result to the production decision cache.
const { createHash } = require('node:crypto');
const { evaluateDailyFilterPrefilter, evaluateScopeBodyAudioAnchor,
    stripReferencesFromScopeText } = require('./daily-filter-prefilter');
const { buildFilterInputSha256 } = require('./filter-input-contract');

const digest = value => createHash('sha256').update(value).digest('hex');
const rules = [
    ['clinicalScribe', /\b(?:ambient scrib(?:e|es|ing)|clinical notes?|clinical documentation)\b/i,
        /\b(?:transcrib\w*|recordings?|recorded (?:[\d,]+ )?(?:consultations?|conversations?))\b/i, /\b(?:conversation\w*|consultations?|physicians?|patient\w*)\b/i],
    ['turnTaking', /\b(?:speaking rate|speech rate|utterance length|conversational rhythm)\b/i,
        /\b(?:interruption\w*|interrupt\w*|turn[- ]taking|barge[- ]in)\b/i],
    ['asrCorrection', /\b(?:automatic speech recognition|ASR)\b/i, /\b(?:word error rate|WER)\b/i,
        /\b(?:correct\w*|post[- ]?edit\w*|refinement)\b/i],
    ['scoreDecoding', /\b(?:musicxml|optical music recognition|music notation)\b/i, /\b(?:pitch|clefs?|staves|handwritten)\b/i]
];

function signals(text) {
    const found = [];
    for (const [rule, ...patterns] of rules) {
        const hits = patterns.map(pattern => pattern.exec(text));
        if (!hits.every(Boolean)) continue;
        found.push({rule, excerpts:hits.map(m => {
            const start = Math.max(0,m.index-70);
            return {start, text:text.slice(start,m.index+m[0].length+70)};
        })});
    }
    return found;
}

function simulate(paper, decision, fullText) {
    const input = [paper.title,paper.abstract || paper.summary].join(' ');
    const hits = signals(input);
    if (!hits.length || decision.related !== false || decision.retryable || decision.fallback
        || decision.parseSource === 'official_pdf_404_skipped') return null;
    const current = evaluateDailyFilterPrefilter(paper);
    if (current.dailyFilterPrefilterRule === 'withdrawn_paper') return null;
    const evidence = decision.filterScopeEvidence;
    if (decision.inputSha256 !== buildFilterInputSha256(paper,evidence)) throw new Error('筛选输入摘要变化');
    if (fullText != null && (!evidence || digest(fullText) !== evidence.textSha256)) throw new Error('全文不属于该项决定');
    if (evidence && digest(evidence.text) !== evidence.selectedTextSha256) throw new Error('选段已变化');
    const body = fullText == null ? null : stripReferencesFromScopeText(fullText);
    const bodyHits = body === null ? [] : signals(body);
    const inExcerpt = signals(evidence?.text || '');
    const missed = bodyHits.map(x=>x.rule).filter(rule=>!inExcerpt.some(y=>y.rule===rule));
    const bodyPass = body === null ? null : evaluateScopeBodyAudioAnchor(fullText,paper).pass;
    return { hits, bodyHits, missed, bodyPass, inputSha256:decision.inputSha256,
        needsSource: !evidence, newlyProposedForModel: decision.parseSource !== 'conclusion_line' && bodyPass === true && !missed.length,
        action: bodyPass && !missed.length ? 'reviewInput' : 'reviewEvidence' };
}

module.exports = { signals, simulate };
