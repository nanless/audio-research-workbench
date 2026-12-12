'use strict';

const protocols = require('./protocol-codec.js');
const TAG_STAGE_RECORD_CONTRACT = protocols.contract('paper-tag-stage-record');
function tagStageRecordDeclaration() { return protocols.recordHeader(TAG_STAGE_RECORD_CONTRACT,TAG_STAGE_RECORD_CONTRACT); }
// Reprojecting a saved selection cannot supply evidence from a new analysis.
function surfaceOnlyTagStageDeclaration() {
    return protocols.historicalHeader(TAG_STAGE_RECORD_CONTRACT, 'separate-tag-surface',
        '6f3d9e7ee32f8c19fcc29bf791a83048a9248f87ce1a2e666188d8214735a15a');
}
function isTagStageRecordDeclaration(value) {
    if (typeof value === 'string') return value !== TAG_STAGE_RECORD_CONTRACT && protocols.isContract(value,TAG_STAGE_RECORD_CONTRACT);
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Array.isArray(value)) return false;
    if (!Object.hasOwn(value,'schemaFingerprint') || !protocols.hasValidHeader(value,TAG_STAGE_RECORD_CONTRACT)) return false;
    const expected=protocols.recordHeader(value.contract,TAG_STAGE_RECORD_CONTRACT,value.schemaFingerprint);
    return Object.keys(value).length === Object.keys(expected).length
        && Object.keys(expected).every(key => value[key] === expected[key]);
}
const LEGACY_TAG_STAGE_BINDING_FIELDS = Object.freeze([
    'registryVersion', 'registrySha256', 'projectionContract', 'projectionSha256',
    'selectionContract', 'inputAnalysisSha256', 'outputAnalysisSha256',
    'inputProtectedProjectionSha256', 'outputProtectedProjectionSha256',
    'taxonomySurfaceSha256', 'primaryTaskId', 'primaryMethodId', 'conceptIds'
]);
const TAG_STAGE_BINDING_FIELDS = Object.freeze(LEGACY_TAG_STAGE_BINDING_FIELDS.map(
    field => field === 'taxonomySurfaceSha256' ? 'tagSectionAndPrimaryTagsSha256' : field
));
const EVIDENCE_TAG_STAGE_BINDING_FIELDS = Object.freeze([...TAG_STAGE_BINDING_FIELDS, 'contributionEvidence']);
const own = (value, key) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, key);

const ownValue = (value, key) => own(value, key) ? value[key] : undefined;

// 此函数只识别保存格式，并返回原阶段和检查点的引用。
// 失败阶段可以尚未包含完整的格式声明、内容哈希或正文检查点。
function readTagStageRecord(manifest, checkpoints) {
    const stages = ownValue(manifest, 'stages');
    const contracts = ownValue(manifest, 'contracts');
    let legacy = own(stages, 'taxonomySeal') || own(contracts, 'taxonomy')
        || own(checkpoints, 'taxonomySeal');
    let current = own(stages, 'tagSelection') || own(contracts, 'tagSelectionRecord')
        || own(checkpoints, 'tagSelection');
    for (const stage of [ownValue(stages, 'taxonomySeal'), ownValue(stages, 'tagSelection')]) {
        legacy ||= own(stage, 'taxonomySurfaceSha256');
        current ||= own(stage, 'tagSectionAndPrimaryTagsSha256');
    }
    if (legacy && current) throw new Error('标签阶段记录不能混用新旧格式。');
    if (own(contracts, 'tagSelectionRecord')
        && !isTagStageRecordDeclaration(contracts.tagSelectionRecord)) {
        throw new Error('标签阶段记录的格式版本无效。');
    }
    const stageKey = current ? 'tagSelection' : 'taxonomySeal';
    const stage = ownValue(stages, stageKey);
    const withEvidence = protocols.isCurrentHeader(ownValue(contracts, 'tagSelectionRecord'), TAG_STAGE_RECORD_CONTRACT);
    if (own(stage, 'contributionEvidence') && !withEvidence) {
        throw new Error('旧标签阶段不能附带未绑定的贡献证据。');
    }
    if (withEvidence && ['complete', 'not_needed'].includes(stage?.status)) {
        const evidence = ownValue(stage, 'contributionEvidence');
        if (typeof evidence?.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.sourceSha256)
            || !Array.isArray(evidence.findings)) throw new Error('标签阶段的贡献证据缺失或无效。');
    }
    return {
        format: current ? 'current' : legacy ? 'legacy' : null,
        stage,
        stageKey,
        checkpointKey: stageKey,
        contractKey: current ? 'tagSelectionRecord' : 'taxonomy',
        hashKey: current ? 'tagSectionAndPrimaryTagsSha256' : 'taxonomySurfaceSha256',
        bindingFields: withEvidence ? EVIDENCE_TAG_STAGE_BINDING_FIELDS
            : current ? TAG_STAGE_BINDING_FIELDS : LEGACY_TAG_STAGE_BINDING_FIELDS,
        checkpoint: ownValue(checkpoints, stageKey)
    };
}

module.exports = { tagStageRecordDeclaration, surfaceOnlyTagStageDeclaration, isTagStageRecordDeclaration, TAG_STAGE_RECORD_CONTRACT, LEGACY_TAG_STAGE_BINDING_FIELDS,
    TAG_STAGE_BINDING_FIELDS, readTagStageRecord };
