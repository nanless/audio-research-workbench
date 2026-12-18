'use strict';

const { publicationPolicy: policy } = require('../../config/scoring-rubric.json');
const { publicationFacts } = require('./resource-publication');
const { createHash } = require('node:crypto');
const labels = { code: '代码', model: '模型权重', dataset: '数据集' };
const result = (key, text) => ({score: policy.anchors[key], reason: '[A_OPEN] ' + text});
function review(reason, rows = []) {
    const pending = rows.map(({ fact }) => ({ type:fact.type, status:fact.status,
        lines:fact.attribution?.mentions.map(m=>m.line) ?? [],
        addressSha256:createHash('sha256').update(fact.url).digest('hex') }));
    throw Object.assign(new Error('资源发布证据需要复核：' + reason +
        (pending.length ? '。' + pending.map(p=>p.type + ' ' + p.status + ' L' + p.lines.join(',')).join(' / ') : '')), {
        code: 'PUBLICATION_EVIDENCE_REVIEW', retryable: false, pending
    });
}
// Hugging Face 的公开模型页在仓库私有/受限或不存在时持续返回 401/404，
// 这与代理超时或连接重置不是同一件事。只有同一链接已有逐项记录的
// 稳定不可用 HTTP 结果、且本次仍未取得可用证据时，才允许评分按
// unavailable 继续；未记录的 timeout/连接错误仍保持 temporarily_unreachable
// 并由 preflightPublication 拒绝。Reader 对“已开源/可用”的正向声明仍由
// resourceAvailabilityClaims 依据原始 availability 单独拦截。
const STABLE_UNAVAILABLE_HTTP = new Set([401, 404, 410]);
function matchingResourceProbes(resource, probes) {
    if (!Array.isArray(probes)) return [];
    const urls = new Set([resource?.originalUrl, resource?.finalUrl].filter(Boolean));
    return probes.filter(probe => probe && [
        probe.url, probe.canonicalUrl, probe.originalUrl, probe.finalUrl
    ].some(url => url && urls.has(url)));
}
function persistentUnavailableHuggingFaceModel(resource, probes) {
    if (resource?.type !== 'model' || resource?.availability !== 'temporarily_unreachable') return false;
    let parsed;
    try { parsed = new URL(resource.originalUrl); } catch (_) { return false; }
    if (!['huggingface.co', 'www.huggingface.co'].includes(parsed.hostname.toLowerCase())) return false;
    const matches = matchingResourceProbes(resource, probes);
    return matches.length > 0 && matches.every(probe =>
        probe.ok === false && probe.retryable !== true
        && STABLE_UNAVAILABLE_HTTP.has(Number(probe.status)));
}

// Only called after resource identity verification. Do not use the model's old
// score or rationale as a fallback, including for unknown or conflicting probes.
function preflightPublication(identity, sourceText, probes, paperId) {
    if (!sourceText || !identity ||
        identity.sourceTextSha256 !== createHash('sha256').update(sourceText).digest('hex'))
        return review('没有对应的同版论文原文和资源身份');
    require('./daily-column-release').checkSet(identity, probes);
    const rows = identity.resources.map(resource => {
        const fact = publicationFacts(resource, probes, {
            sourceText, sourceSha256: identity.sourceTextSha256, paperId: paperId || 'source:' + identity.sourceTextSha256
        });
        return {resource, fact};
    });
    const disputed = rows.filter(({fact}) => fact.status === 'review' && fact.files.length);
    if (disputed.length) return review('作者归属或发布时点与文件证据不一致', disputed);
    const incomplete = rows.filter(({fact,resource}) => Object.hasOwn(labels, fact.type)
        && (['unknown','review'].includes(fact.status)
            || (resource.availability === 'temporarily_unreachable'
                && !persistentUnavailableHuggingFaceModel(resource, probes))));
    if (incomplete.length) return review('缺少同址文件证据或暂时不可达', incomplete);
    return rows;
}

function publicationScore(documentType, identity, sourceText, probes, promise, validDocs) {
    const alternatives = Object.hasOwn(policy.requiredAlternatives, documentType)
        && policy.requiredAlternatives[documentType];
    if (!alternatives) return review('文档类型未登记');
    const rows = preflightPublication(identity, sourceText, probes);
    const released = rows.filter(({fact}) => fact.status === 'files-observed');
    if (released.length) {
        const types = new Set(released.map(({fact}) => fact.type));
        const complete = alternatives.find(keys => keys.every(k=>types.has(k)));
        const list = Object.keys(labels).filter(k=>types.has(k)).map(k=>labels[k]).join('、');
        if (!complete) return result('partial', '当时已核实' + list + '可访问且检出对应文件，尚未核实全部核心产物。');
        const documented = released.some(({resource:r}) => complete.includes(r.type) && r.type !== 'model'
            && r.documentationEvidence?.completeness === 'complete'
            && policy.documentation.every(k=>r.documentationEvidence.capabilities?.[k] === true)
            && validDocs(r.documentationEvidence, r.originalUrl));
        return documented
            ? result('complete', '当时已核实' + list + '及对应文件，官方说明覆盖安装、推理和微调。')
            : result('missingDocs', '当时已核实' + list + '及对应文件，尚未核实完整官方使用说明。');
    }
    if (promise) return result('promise', promise.conditional
        ? '作者说明核心材料将在满足原文条件后发布，当前尚未核实材料可用。'
        : '原文明确承诺未来发布核心材料，当前尚未核实可用的核心文件。');
    if (rows.some(({fact}) => fact.status === 'demo'))
        return result('demo', '当时仅核实作者演示地址可访问，未据此认定代码、权重或数据已发布。');
    if (rows.some(({fact}) => Object.hasOwn(labels, fact.type) && fact.status === 'restricted'))
        return result('none', '当时核实到相关仓库为受控访问（需审批或权限），未据此认定代码、权重或数据已公开可用，不排除后续开放。');
    if (rows.some(({fact}) => Object.hasOwn(labels, fact.type) && fact.status === 'unverified-host'))
        return result('none', '当时仅核实外部链接或暂不支持文件级核验的地址可达，未据此认定代码、权重或数据文件已公开，不排除后续核实。');
    return result('none', '当时尚未核实可用的作者核心文件、演示或明确发布承诺，不排除后续发布。');
}
module.exports = { publicationScore, preflightPublication, persistentUnavailableHuggingFaceModel };
