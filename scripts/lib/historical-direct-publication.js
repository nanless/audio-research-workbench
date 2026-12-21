'use strict';

// 本地历史重写发布时，任何检查失败都停止后续发布步骤，不复用日更的 schema-v3 凭证：
// 两者的生成来源、保留任务页面以及图片任务排除或豁免规则不同，完成条件也不同。

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const YAML = require('yaml');
const publicationFiles = require('./publication-file-primitives.js');
const planApi = require('./historical-direct-rewrite-plan.js');
const runnerApi = require('./historical-direct-rewrite-runner.js');
const aggregateApi = require('./historical-direct-aggregate.js');
const directPageStagingApi = require('./historical-direct-page-staging.js');
const freshArxivSourceApi = require('./fresh-arxiv-rewrite-source.js');
const protocols = require('./protocol-codec');
const corrections = require('./historical-correction-guard');
const conferencePageMappingsApi = require('./historical-conference-page-projections.js');
const { hasPageTagMetadata, PAGE_TAG_FIELDS, LEGACY_PAGE_TAG_FIELDS } = require('./page-tag-metadata.js');
const { buildChildProcessEnv, VCS_CHILD_ENV_KEYS } = require('../env-loader.js');
const { relocatePathWithinRoot } = require('./repo-rename-path.js');

const PLAN_CONTRACT = 'historical-direct-publication-plan';
const GENERATION_CONTRACT = 'historical-direct-publication-generation';
const GENERATION_INTENT_CONTRACT = 'historical-direct-publication-generation-intent';
const REVIEW_CONTRACT = 'historical-direct-publication-review';
const ACTIVATION_INTENT_CONTRACT = 'historical-direct-publication-activation-intent';
const ACTIVATION_CONTRACT = 'historical-direct-publication-activation';
const COMMIT_CONTRACT = 'historical-direct-publication-commit';
const PUBLICATION_CONTRACT = 'historical-direct-publication-remote';
const VISUAL_DISPOSITION_CONTRACT = 'historical-direct-visual-disposition';
const STATUS_CONTRACT = 'historical-direct-publication-status';
const SEMANTIC_REVIEW = 'historical-direct-semantic-review';
const SEMANTIC_PROTOCOL = SEMANTIC_REVIEW + '-protocol';
const SEMANTIC_REQUEST = SEMANTIC_REVIEW + '-request';
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SHA_RE = /^[a-f0-9]{64}$/;
const GIT_OID_RE = /^[a-f0-9]{40,64}$/;
const SAFE_ARTIFACT_RE = /^(?:content\/posts\/[A-Za-z0-9._/-]+\.md|static\/(?:images|data)\/papers\/[A-Za-z0-9._/-]+)$/;
const CLIENT_WORKBENCH_ARTIFACT_RE = /^static\/client\/papers\/\d{4}-\d{2}-\d{2}\/(?:conference-[a-f0-9]{24}|\d{4}-\d{4,5}(?:v[1-9]\d*)?)\/(?:citation\.(?:bib|json|ris)|rethink-context\.json)(?![\s\S])/u;
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;
const PRIOR_PREPRINT_PAPER_ID = require('./historical-icml-alternate-pdf-source').AUTHORIZED_PRIOR_PREPRINT_PAPER_ID;
const HISTORICAL_VERSION_NOTICE_MARKER = '来源版本说明（当前稿不可用）';
const STANDING_NO_VISUALS_POLICY_CREATED_AT = '2026-11-02T00:00:00.000Z';
const STANDING_NO_VISUALS_POLICY_REASON = '依据用户 2026-11-02 持续授权政策（以后均不再生图），本历史发布事务自动豁免论文长图与汇总封面生成；论文原图获取、核验、展示与审查照常执行。';
const DEFAULT_HISTORY_REVIEW_CONCURRENCY = 16;
const MAX_HISTORY_REVIEW_CONCURRENCY = 32;
const SHARED_REVIEW_CHECKPOINTS_DIRNAME = 'historical-direct-review-checkpoints';
const CACHE_PROOFS_CONTRACT = `${SEMANTIC_REVIEW}-cache-proofs`;
const BASELINE_REBASE_CONTRACT = 'historical-direct-publication-baseline-rebase';
const GIT_BLOBS_BATCH_CHUNK_SIZE = 500;
const MAX_BLOG_LOCK_TIMEOUT_MS = 3_600_000;
const PUBLICATION_FIGURE_DISPLAY_MODES = new Set([
    'source-pdf-full-page',
    'source-pdf-figure-crop',
    'source-pdf-attested-source-page-only'
]);

class HistoricalDirectPublicationError extends Error {
    constructor(message) {
        super(`历史直接发布已拒绝：${message}`);
        this.name = 'HistoricalDirectPublicationError';
        this.code = 'HISTORICAL_DIRECT_PUBLICATION_INTEGRITY';
    }
}
const fail = message => { throw new HistoricalDirectPublicationError(message); };
const clone = value => structuredClone(value);
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}
const stableHash = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const prettyBytes = value => Buffer.from(`${JSON.stringify(canonical(value), null, 2)}\n`, 'utf8');
const seal = (body, field) => ({ ...body, [field]: stableHash(body) });
function exact(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).sort().join('\0') !== fields.slice().sort().join('\0')) fail(`${label} 的对象类型或字段集合无效`);
}
const currentHeader = family => protocols.recordHeader(family, family);
function savedHeader(value, family) {
    if (!protocols.hasValidHeader(value, family)) fail(`未登记或不完整的发布格式：${family}`);
    return protocols.recordHeader(value.contract, family, value.schemaFingerprint);
}
function preparedHeaders(filename, intentFamily, resultFamily, originalVariant, originalParent) {
    if (!fs.existsSync(filename)) {
        return { intentHeader: currentHeader(intentFamily), resultHeader: currentHeader(resultFamily) };
    }
    const saved = strictJsonFile(filename, '原事务准备记录').value;
    const intentHeader = savedHeader(saved, intentFamily);
    if (protocols.isCurrentHeader(saved, intentFamily)) {
        return { intentHeader, resultHeader: currentHeader(resultFamily) };
    }
    if (saved.schemaFingerprint !== undefined || !originalParent) fail('保存的准备记录没有可用的原凭证重放规则');
    return { intentHeader, resultHeader: protocols.historicalHeader(resultFamily, originalVariant, null) };
}
function reviewMode(receipt) {
    if (receipt.schemaFingerprint !== undefined) {
        return protocols.declaredSchema(receipt.contract, REVIEW_CONTRACT, receipt.schemaFingerprint).reviewMode;
    }
    return protocols.historicalHeader('historical-direct-publication-review-mode', 'semantic-multimodal', null).reviewMode;
}

function iso(value) {
    return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}
function safeRelative(value, label = '发布路径') {
    if (typeof value !== 'string' || !value || path.isAbsolute(value) || value.includes('\\')
        || path.posix.normalize(value) !== value || value.split('/').some(part => !part || part === '.' || part === '..')
        || (!SAFE_ARTIFACT_RE.test(value) && !CLIENT_WORKBENCH_ARTIFACT_RE.test(value))) fail(`${label} 的路径不安全：${value}`);
    return value;
}
function safeRoot(value, label, create = false) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) fail(`${label} 必须是绝对路径`);
    const absolute = path.resolve(value); let cursor = path.parse(absolute).root;
    for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        let stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
        if (!stat && create) { fs.mkdirSync(cursor, { mode: 0o700 }); stat = fs.lstatSync(cursor); }
        if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) fail(`${label} 的目录缺失、不是目录或含符号链接，路径不安全：${cursor}`);
    }
    return absolute;
}
function inside(root, relative, label) {
    const base = safeRoot(root, `${label}根目录`); const target = path.resolve(base, ...String(relative).split('/'));
    if (!target.startsWith(`${base}${path.sep}`)) fail(`${label} 超出指定根目录`);
    return target;
}
function readRegular(filename, maximum = MAX_ARTIFACT_BYTES) {
    try { return publicationFiles.readRegular(filename, maximum); }
    catch (error) { fail(error.message); }
}
function strictJsonFile(filename, label) {
    const loaded = readRegular(filename, 128 * 1024 * 1024); let value;
    try { value = require('./strict-json').strictJson(loaded.bytes, label); }
    catch { fail(`${label} 必须是有效的 UTF-8 JSON`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} 必须是对象，且不能是数组`);
    return { value, fileSha256: loaded.sha256, bytes: loaded.bytes };
}
function writeExact(filename, bytes) {
    try { return publicationFiles.writeExact(filename, bytes); }
    catch (error) { fail(error.message); }
}
function publicationDirectory(outputRoot, publicationId, create = false) {
    if (!UUID_RE.test(String(publicationId || ''))) fail('publicationId 必须是 UUID');
    const root = safeRoot(outputRoot, '发布输出根目录', create);
    const directory = path.join(root, publicationId);
    return safeRoot(directory, '发布任务目录', create);
}
function artifactSourcePath(record, roots) {
    if (record.source.kind === 'direct-page-staging') {
        return inside(roots.stagingRoot, path.posix.join(record.source.directory, record.source.stagedPath), '直接重写页面来源');
    }
    if (record.source.kind === 'direct-page-asset') {
        return inside(roots.stagingRoot, path.posix.join(record.source.directory, 'assets', record.source.path), '直接重写资源来源');
    }
    if (record.source.kind === 'direct-aggregate-page') {
        return inside(roots.aggregateRoot, path.posix.join(record.source.runId, record.source.stagedPath), '直接重写汇总页面来源');
    }
    fail(`不支持的文件来源 kind：${record.source?.kind}`);
}

function normalizeVisualDisposition(value, plan) {
    if (!protocols.hasValidHeader(value, VISUAL_DISPOSITION_CONTRACT)) fail('图片任务处理记录的格式、字段或 SHA 已变化');
    const header = protocols.recordHeader(value.contract, VISUAL_DISPOSITION_CONTRACT, value.schemaFingerprint);
    const common = [...Object.keys(header), 'planSha256', 'scope', 'mode', 'reason', 'requestedBy', 'createdAt', 'dispositionSha256'];
    exact(value, common, '图片任务处理记录'); const body = clone(value); delete body.dispositionSha256;
    if (value.planSha256 !== plan.planSha256
        || !['full-history-publication', 'selected-sample-publication'].includes(value.scope)
        || !['excluded', 'waived'].includes(value.mode)
        || typeof value.reason !== 'string' || value.reason.trim().length < 10 || !iso(value.createdAt)
        || value.dispositionSha256 !== stableHash(body)) fail('图片任务处理记录的格式、字段或 SHA 已变化');
    if (value.mode === 'waived' && value.requestedBy !== 'user') fail('省略图片任务必须由用户明确提出');
    if (value.mode === 'excluded' && value.requestedBy !== 'system-contract') fail('不生成图片必须明确记录这是系统规则所排除的范围');
    return clone(value);
}
function buildVisualDisposition({ plan, mode, reason, scope = 'full-history-publication',
    requestedBy = mode === 'waived' ? 'user' : 'system-contract', createdAt = new Date().toISOString() } = {}) {
    const body = { ...protocols.recordHeader(VISUAL_DISPOSITION_CONTRACT, VISUAL_DISPOSITION_CONTRACT), planSha256: plan.planSha256,
        scope, mode, reason: String(reason || '').trim(), requestedBy, createdAt };
    return normalizeVisualDisposition(seal(body, 'dispositionSha256'), plan);
}

function aggregateKey(value) { return `${value.scope}:${value.key}`; }
// 原私有包仍从原路径冷核。只有旧计划、已生成的完整文件集合、原汇总记录与页面
// 全部一致，才可将其识别为另一代。这里不授予任何新稿资格或发布权限。
function archivedDailyAggregates({ publicationRoot, aggregateRoot, plan, execution }) {
    const archived = new Map();
    if (!publicationRoot || !execution?.registrySha256 || !fs.existsSync(publicationRoot)
        || !plan.queue?.length || !plan.queue.every(item => item.route.kind === 'arxiv-fresh-fetch')) return archived;
    const root = safeRoot(publicationRoot, '历史直接发布目录');
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!UUID_RE.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
        const dir = path.join(root, entry.name);
        if (!fs.existsSync(path.join(dir, 'generation', 'manifest.json'))) continue;
        const saved = loadPlan({ outputRoot: root, publicationId: entry.name });
        const authority = saved.plan.authorityProof;
        if (authority.plan?.planSha256 !== plan.planSha256 || authority.supplement
            || saved.plan.publicationScope !== 'selected-sample' || !authority.aggregates?.length
            || authority.registry?.registrySha256 === execution.registrySha256) continue;
        if (saved.plan.roots.aggregateRoot !== aggregateRoot
            || !SHA_RE.test(authority.registry?.registrySha256 || '') || !SHA_RE.test(authority.registry?.fileSha256 || '')
            || stableHash(authority.aggregates) !== authority.aggregateSetSha256
            || stableHash(authority.selectedPaperIds) !== stableHash(saved.plan.selectedPaperIds)) {
            fail('旧日汇总的原发布依据与登记表不一致');
        }
        // 重新核对原 generation 的计划文件 SHA、完整清单及对应 bundle 的每个实际文件。
        const generation = loadGeneration(saved);
        if (sha256(prettyBytes(generation.manifest)) !== generation.fileSha256) fail('旧发布生成清单的原始文件字节已变化');
        const selected = new Set(saved.plan.selectedPaperIds);
        const byId = new Map(plan.queue.map(item => [item.paperId, item]));
        if (selected.size !== saved.plan.selectedPaperIds.length || [...selected].some(id => !byId.has(id))
            || stableHash(authority.stages) !== authority.stageSetSha256
            || stableHash(authority.artifacts) !== authority.artifactSetSha256) fail('旧发布成员或文件集合不完整');
        const seen = new Set();
        for (const proof of authority.aggregates) {
            if (proof.scope !== 'daily' || !/^\d{4}-\d{2}-\d{2}$/.test(proof.key)
                || !UUID_RE.test(proof.runId) || seen.has(proof.key)) fail('旧日汇总引用无效或重复');
            seen.add(proof.key);
            const expectedPath = 'content/posts/' + proof.key + '.md';
            const page = saved.plan.files.find(f => f.path === expectedPath);
            const runRoot = inside(aggregateRoot, proof.runId, '旧日汇总运行目录');
            const filename = inside(runRoot, 'daily-' + proof.key + '.json', '原汇总记录');
            const loaded = strictJsonFile(filename, '原汇总记录');
            const value = loaded.value;
            require('./workflow-record-format').recordHeaderFor(value, 'historical-direct-aggregate');
            const body = clone(value);
            delete body.manifestSha256;
            const source = value.source;
            const expectedPages = plan.projectedPages.filter(p => p.scope.type === 'daily' && p.scope.key === proof.key);
            const expectedIds = [...new Set(expectedPages.map(p => p.paperId))].sort();
            const expectedProducer = { kind: 'direct-aggregate', scope: proof.scope,
                key: proof.key, runId: proof.runId, manifestSha256: proof.manifestSha256 };
            if (value.scope !== proof.scope || value.key !== proof.key || value.status !== 'complete'
                || source?.supplement || source?.planSha256 !== plan.planSha256
                || source.planFileSha256 !== authority.plan.fileSha256
                || source.registrySha256 !== authority.registry.registrySha256
                || source.registryFileSha256 !== authority.registry.fileSha256
                || source.aggregateProjectionSha256 !== authority.projection?.projectionSha256
                || source.aggregateProjectionFileSha256 !== authority.projection?.fileSha256
                || !expectedIds.length || expectedIds.some(id => !selected.has(id))
                || stableHash(value.members.map(member => member.paperId).sort()) !== stableHash(expectedIds)
                || value.members.some(member => member.runId !== byId.get(member.paperId)?.runId)
                || stableHash(value.members.flatMap(member => member.pageKeys).sort())
                    !== stableHash(expectedPages.map(p => p.pageKey).sort())
                || stableHash(value.members) !== value.memberSetSha256
                || loaded.fileSha256 !== proof.fileSha256 || stableHash(body) !== proof.manifestSha256
                || value.manifestSha256 !== proof.manifestSha256 || value.outputPage?.path !== expectedPath
                || value.outputPage.stagedPath !== 'pages/' + expectedPath
                || value.outputPage.contentSha256 !== proof.pageSha256 || value.markdownSha256 !== proof.pageSha256
                || sha256(Buffer.from(value.markdown, 'utf8')) !== proof.pageSha256
                || page?.source?.kind !== 'direct-aggregate-page' || page.source.runId !== proof.runId
                || page.source.stagedPath !== value.outputPage.stagedPath || page.sha256 !== proof.pageSha256
                || stableHash(page.producers) !== stableHash([expectedProducer])
                || readRegular(inside(runRoot, value.outputPage.stagedPath, '原汇总页')).sha256 !== proof.pageSha256) {
                fail('旧日汇总引用与原计划、发布清单或页面字节不一致：' + proof.key);
            }
            archived.set(filename, proof.fileSha256);
        }
    }
    return archived;
}

function scanDirectAggregates(aggregateRoot, plan, supplement = null, archived = new Map(), currentRegistrySha256 = null) {
    const root = safeRoot(aggregateRoot, '直接重写汇总根目录'); const found = new Map();
    const currentRegistry = SHA_RE.test(String(currentRegistrySha256 || '')) ? currentRegistrySha256 : null;
    for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
        if (dirent.isSymbolicLink() || !dirent.isDirectory() || !UUID_RE.test(dirent.name)) continue;
        const runRoot = safeRoot(path.join(root, dirent.name), '直接重写汇总运行目录');
        for (const entry of fs.readdirSync(runRoot, { withFileTypes: true })) {
            const accepted = supplement ? /^joined-daily-\d{4}-\d{2}-\d{2}\.json$/ : /^(?:daily|conference|conference-task)-[a-z0-9-]+\.json$/;
            if (entry.isSymbolicLink() || !entry.isFile() || !accepted.test(entry.name)) continue;
            const loaded = strictJsonFile(path.join(runRoot, entry.name), '直接重写汇总记录'); const value = loaded.value;
            if (!require('./protocol-codec').isContract(value.contract, 'historical-direct-aggregate') || value.status !== 'complete'
                || value.source?.planSha256 !== plan.planSha256) continue;
            if ((value.source?.supplement?.admissionSha256 || null) !== (supplement?.admissionSha256 || null)
                || (supplement && (value.scope !== 'daily' || entry.name !== 'joined-daily-' + value.key + '.json'))) {
                fail('汇总凭证不属于当前原计划和增补准入');
            }
            require('./workflow-record-format').recordHeaderFor(value, 'historical-direct-aggregate');
            const body = clone(value); delete body.manifestSha256;
            if (!SHA_RE.test(String(value.manifestSha256 || '')) || stableHash(body) !== value.manifestSha256) fail('直接重写汇总记录的自身 SHA 已变化');
            if (archived.has(path.join(runRoot, entry.name))) {
                if (archived.get(path.join(runRoot, entry.name)) !== loaded.fileSha256) fail('旧日汇总在扫描期间发生变化');
                continue;
            }
            // 重暂存会生成新的登记表并重算受影响汇总；更早登记表代次的完整汇总记录
            // 只作为历史证据保留，不能参与当前批次的候选选择。缺少有效登记表 SHA
            // 或属于当前代次的记录仍须通过下面的同 key 冲突检查。
            if (currentRegistry && SHA_RE.test(String(value.source?.registrySha256 || ''))
                && value.source.registrySha256 !== currentRegistry) continue;
            const key = aggregateKey(value); const current = found.get(key);
            if (current && current.value.manifestSha256 !== value.manifestSha256) fail(`同一汇总范围存在 SHA 不同的记录：${key}`);
            found.set(key, { value, fileSha256: loaded.fileSha256, runId: dirent.name });
        }
    }
    return found;
}
function absorbArtifact(byPath, record) {
    safeRelative(record.path); if (!SHA_RE.test(record.sha256)) fail(`文件 SHA 无效：${record.path}`);
    const current = byPath.get(record.path);
    if (current) {
        if (current.sha256 !== record.sha256) fail(`多个生成来源为同一文件记录了不同的 SHA：${record.path}`);
        current.producers.push(...record.producers); return;
    }
    byPath.set(record.path, record);
}
function historicalSourceVersionProof(item, active, manifest) {
    const sourceVersion = active?.source?.sourceVersion;
    const disclosure = manifest?.sourceDisclosure;
    const family = freshArxivSourceApi.HISTORICAL_VERSION_CONTRACT;
    const manifestVersion = protocols.registeredHeaders(family).some(header => header.contract === disclosure?.contract)
        ? disclosure : null;
    if (manifestVersion && !protocols.hasValidHeader(manifestVersion, family)) {
        fail(`${item.paperId} 的暂存历史版本说明格式或原结构指纹无效`);
    }
    if (!sourceVersion) {
        if (manifestVersion) fail(`${item.paperId} 的暂存历史版本说明缺少登记表中的来源证明`);
        return null;
    }
    if (item.route?.kind !== 'arxiv-fresh-fetch') fail(`${item.paperId} 的非 arXiv 登记来源含历史版本证明`);
    let normalized;
    try {
        normalized = freshArxivSourceApi.normalizeHistoricalVersionIdentity(sourceVersion, item.route.arxivId);
    } catch (error) {
        fail(`${item.paperId} 的登记表历史版本证明无效：${error.message}`);
    }
    if (!manifestVersion || stableHash(manifestVersion) !== stableHash(normalized)
        || active.source.sourceId !== normalized.selectedSourceId
        || !SHA_RE.test(String(active.source.sourceManifestSha256 || ''))
        || normalized.identitySha256 !== sourceVersion.identitySha256) {
        fail(`${item.paperId} 的登记表与暂存页面的历史版本证明已变化`);
    }
    return { sourceVersion: clone(normalized), sourceVersionIdentitySha256: normalized.identitySha256,
        sourceManifestSha256: active.source.sourceManifestSha256 };
}
function buildStandingWaiveVisualDisposition({ plan, scope = 'full-history-publication' } = {}) {
    return buildVisualDisposition({
        plan,
        mode: 'waived',
        scope,
        requestedBy: 'user',
        reason: STANDING_NO_VISUALS_POLICY_REASON,
        createdAt: STANDING_NO_VISUALS_POLICY_CREATED_AT
    });
}

function extractPublicationSourceMetadataProof(publicationSource) {
    if (!publicationSource || typeof publicationSource !== 'object' || Array.isArray(publicationSource)) return null;
    const isLegacyV1 = publicationSource.contract === 'historical-direct-publication-source-v1'
        && publicationSource.version === 1
        && publicationSource.schemaFingerprint === undefined;
    const isRegistered = protocols.hasValidHeader(publicationSource, 'historical-direct-publication-source');
    if (!isLegacyV1 && !isRegistered) return null;
    if (typeof publicationSource.paperId !== 'string' || !publicationSource.paperId.trim()
        || !SHA_RE.test(String(publicationSource.sourceSnapshotSha256 || ''))
        || !SHA_RE.test(String(publicationSource.sourceTextSha256 || ''))
        || !SHA_RE.test(String(publicationSource.abstractSha256 || ''))) {
        return null;
    }
    if (typeof publicationSource.abstract === 'string' && publicationSource.abstract.length > 0) {
        if (sha256(Buffer.from(publicationSource.abstract, 'utf8')) !== publicationSource.abstractSha256) {
            return null;
        }
    }
    const proof = {
        contract: publicationSource.contract,
        ...(publicationSource.schemaFingerprint !== undefined ? { schemaFingerprint: publicationSource.schemaFingerprint } : {}),
        ...(publicationSource.version !== undefined ? { version: publicationSource.version } : {}),
        paperId: publicationSource.paperId,
        sourceSnapshotSha256: publicationSource.sourceSnapshotSha256,
        sourceTextSha256: publicationSource.sourceTextSha256,
        abstractSha256: publicationSource.abstractSha256
    };
    const sidecar = publicationSource.metadataSidecar;
    if (sidecar && typeof sidecar === 'object' && !Array.isArray(sidecar)
        && SHA_RE.test(String(sidecar.manifestSha256 || ''))
        && SHA_RE.test(String(sidecar.atomResponseSha256 || ''))
        && SHA_RE.test(String(sidecar.metadataRecordSha256 || ''))) {
        proof.metadataSidecar = {
            ...(typeof sidecar.contract === 'string' ? { contract: sidecar.contract } : {}),
            ...(typeof sidecar.schemaFingerprint === 'string' ? { schemaFingerprint: sidecar.schemaFingerprint } : {}),
            ...(Number.isInteger(sidecar.version) ? { version: sidecar.version } : {}),
            manifestSha256: sidecar.manifestSha256,
            atomResponseSha256: sidecar.atomResponseSha256,
            metadataRecordSha256: sidecar.metadataRecordSha256,
            abstractSha256: sidecar.abstractSha256 || publicationSource.abstractSha256,
            ...(SHA_RE.test(String(sidecar.sourceManifestSha256 || '')) ? { sourceManifestSha256: sidecar.sourceManifestSha256 } : {}),
            ...(typeof sidecar.sourceId === 'string' && sidecar.sourceId ? { sourceId: sidecar.sourceId } : {}),
            ...(typeof sidecar.querySourceId === 'string' && sidecar.querySourceId ? { querySourceId: sidecar.querySourceId } : {}),
            ...(Number.isSafeInteger(sidecar.entryVersion) && sidecar.entryVersion >= 1 ? { entryVersion: sidecar.entryVersion } : {}),
            ...(typeof sidecar.publishedAt === 'string' && sidecar.publishedAt ? { publishedAt: sidecar.publishedAt } : {}),
            ...(typeof sidecar.entryUpdatedAt === 'string' && sidecar.entryUpdatedAt ? { entryUpdatedAt: sidecar.entryUpdatedAt } : {}),
            ...(typeof sidecar.observedAt === 'string' && sidecar.observedAt ? { observedAt: sidecar.observedAt } : {}),
            ...(Number.isSafeInteger(sidecar.generation) ? { generation: sidecar.generation } : {})
        };
    }
    if (Array.isArray(publicationSource.authors) && publicationSource.authors.length > 0
        && publicationSource.authors.every(a => typeof a === 'string' && a.trim())) {
        proof.authors = publicationSource.authors.map(a => a.trim());
    }
    for (const field of ['comment', 'journalRef', 'doi', 'venueBadge']) {
        const val = typeof publicationSource[field] === 'string' ? publicationSource[field].trim()
            : (typeof sidecar?.[field] === 'string' ? sidecar[field].trim() : '');
        if (val) proof[field] = val;
    }
    return proof;
}

function expectedPublicationFigureSourceNote(displayMode, pdfPage, figNum) {
    if (displayMode === 'source-pdf-attested-source-page-only') {
        return `原论文 PDF 第 ${pdfPage} 页，本文讨论 Figure ${figNum}（完整原页；图注未完整抽取，以原页为准）`;
    }
    if (displayMode === 'source-pdf-full-page') {
        return `原论文 PDF 第 ${pdfPage} 页，本文讨论 Figure ${figNum}（完整原页）`;
    }
    if (displayMode === 'source-pdf-figure-crop') {
        return `原论文 PDF 第 ${pdfPage} 页 Figure ${figNum}（出版显示裁切）`;
    }
    return null;
}

function validateConferenceFigureContextItem(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (typeof item.paperId !== 'string' || !item.paperId.startsWith('conference:')) return null;
    if (!SHA_RE.test(String(item.imageSha256 || ''))) return null;
    const target = item.reviewTarget;
    if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
    const displayMode = target.displayMode;
    if (!PUBLICATION_FIGURE_DISPLAY_MODES.has(displayMode)) return null;
    const pdfPage = target.pdfPage;
    const figNum = target.targetPrintedFigureNumber;
    if (!Number.isSafeInteger(pdfPage) || pdfPage < 1 || !Number.isSafeInteger(figNum) || figNum < 1) return null;
    if (!SHA_RE.test(String(target.originalPdfSha256 || ''))) return null;
    const limited = displayMode === 'source-pdf-attested-source-page-only';
    const normalizedTarget = {
        displayMode,
        pdfPage,
        targetPrintedFigureNumber: figNum,
        originalPdfSha256: target.originalPdfSha256,
        completeTargetCaption: null
    };
    if (limited) {
        if (target.completeTargetCaption !== null && target.completeTargetCaption !== undefined) return null;
        if (!['unavailable', 'partial'].includes(target.captionExtractionStatus)) return null;
        normalizedTarget.captionExtractionStatus = target.captionExtractionStatus;
    } else {
        if (typeof target.completeTargetCaption !== 'string' || !target.completeTargetCaption.trim()
            || target.completeTargetCaption.length > 16000) return null;
        normalizedTarget.completeTargetCaption = target.completeTargetCaption.trim();
    }
    const sourceNote = expectedPublicationFigureSourceNote(displayMode, pdfPage, figNum);
    if (!sourceNote) return null;
    if (typeof item.sourceNote === 'string' && item.sourceNote && item.sourceNote !== sourceNote) return null;
    return {
        paperId: item.paperId,
        imageSha256: item.imageSha256,
        sourceNote,
        reviewTarget: normalizedTarget
    };
}

function extractMarkdownImageUrls(markdown) {
    if (typeof markdown !== 'string' || !markdown) return new Set();
    const urls = new Set();
    for (const match of markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g)) {
        const url = match[1].trim();
        if (url) urls.add(url);
    }
    return urls;
}

function matchAssetShaForImageUrl(url, assets) {
    if (typeof url !== 'string' || !url || !Array.isArray(assets) || !assets.length) return null;
    let pathname = url;
    try {
        if (/^https?:\/\//i.test(url)) pathname = new URL(url).pathname;
    } catch (_) {}
    const cleanPath = decodeURIComponent(pathname.split('?')[0].split('#')[0]).replace(/^\/+/, '');
    for (const asset of assets) {
        if (!asset || typeof asset.path !== 'string' || !SHA_RE.test(String(asset.sha256 || ''))) continue;
        const staticRel = asset.path.replace(/^static\//, '');
        if (cleanPath === asset.path || cleanPath === staticRel || cleanPath.endsWith(`/${staticRel}`)) {
            return asset.sha256;
        }
    }
    return null;
}

function buildConferencePublicationFigureContexts({ paperId, markdown = null, figures = null,
    assets = null, originalPdfSha256 = null, explicitContexts = null } = {}) {
    const presentUrls = markdown ? extractMarkdownImageUrls(markdown) : null;
    const out = {};
    if (explicitContexts && typeof explicitContexts === 'object' && !Array.isArray(explicitContexts)) {
        for (const [url, item] of Object.entries(explicitContexts)) {
            if (!url || (presentUrls && presentUrls.size > 0 && !presentUrls.has(url))) continue;
            const validated = validateConferenceFigureContextItem(item);
            if (validated) out[url] = validated;
        }
    }
    if (typeof paperId !== 'string' || !paperId.startsWith('conference:') || !Array.isArray(figures) || !figures.length) {
        return Object.keys(out).length ? out : null;
    }
    for (const fig of figures) {
        if (!fig || typeof fig !== 'object' || Array.isArray(fig)) continue;
        const url = typeof fig.url === 'string' && fig.url.trim() ? fig.url.trim()
            : (typeof fig.newUrl === 'string' && fig.newUrl.trim() ? fig.newUrl.trim() : '');
        if (!url || Object.hasOwn(out, url)) continue;
        if (presentUrls && !presentUrls.has(url)) continue;
        const pdfSha = [fig.originalPdfSha256, fig.reviewTarget?.originalPdfSha256, fig.pdfSha256, originalPdfSha256]
            .find(v => typeof v === 'string' && SHA_RE.test(v)) || null;
        if (!pdfSha) continue;
        const imageSha = [fig.imageSha256, fig.sha256, matchAssetShaForImageUrl(url, assets)]
            .find(v => typeof v === 'string' && SHA_RE.test(v)) || null;
        if (!imageSha) continue;
        const rawPage = fig.reviewTarget?.pdfPage ?? fig.pdfPage ?? fig.sourcePage ?? fig.pageNumber ?? fig.sourceRef?.page ?? fig.page;
        const pdfPage = Number.isSafeInteger(rawPage) && rawPage >= 1 ? rawPage : null;
        if (!pdfPage) continue;
        let figNum = fig.reviewTarget?.targetPrintedFigureNumber ?? fig.targetPrintedFigureNumber
            ?? fig.figureNumber ?? fig.printedFigureNumber ?? null;
        if (!Number.isSafeInteger(figNum) || figNum < 1) {
            const labelMatch = String(fig.label || '').match(/figure\s*(\d+)/i);
            figNum = labelMatch ? Number.parseInt(labelMatch[1], 10) : (Number.isSafeInteger(fig.ordinal) && fig.ordinal >= 1 ? fig.ordinal : null);
        }
        if (!Number.isSafeInteger(figNum) || figNum < 1) continue;
        const rawCaption = typeof fig.reviewTarget?.completeTargetCaption === 'string'
            ? fig.reviewTarget.completeTargetCaption.trim()
            : (typeof fig.completeTargetCaption === 'string' ? fig.completeTargetCaption.trim()
                : (typeof fig.caption === 'string' ? fig.caption.trim() : ''));
        const hasCompleteCaption = Boolean(rawCaption) && rawCaption.length <= 16000;
        let displayMode = fig.reviewTarget?.displayMode || fig.displayMode || null;
        if (!PUBLICATION_FIGURE_DISPLAY_MODES.has(displayMode)) {
            if (fig.kind === 'pdf_crop' || fig.pdfCropContract || fig.cropContract) {
                displayMode = hasCompleteCaption ? 'source-pdf-figure-crop' : 'source-pdf-attested-source-page-only';
            } else {
                displayMode = hasCompleteCaption ? 'source-pdf-full-page' : 'source-pdf-attested-source-page-only';
            }
        }
        if (displayMode !== 'source-pdf-attested-source-page-only' && !hasCompleteCaption) {
            displayMode = 'source-pdf-attested-source-page-only';
        }
        const reviewTarget = displayMode === 'source-pdf-attested-source-page-only'
            ? {
                displayMode,
                pdfPage,
                targetPrintedFigureNumber: figNum,
                originalPdfSha256: pdfSha,
                completeTargetCaption: null,
                captionExtractionStatus: fig.captionExtractionStatus === 'partial'
                    || fig.reviewTarget?.captionExtractionStatus === 'partial'
                    ? 'partial' : 'unavailable'
            }
            : {
                displayMode,
                pdfPage,
                targetPrintedFigureNumber: figNum,
                originalPdfSha256: pdfSha,
                completeTargetCaption: rawCaption
            };
        const candidate = validateConferenceFigureContextItem({
            paperId,
            imageSha256: imageSha,
            sourceNote: expectedPublicationFigureSourceNote(displayMode, pdfPage, figNum),
            reviewTarget
        });
        if (candidate) out[url] = candidate;
    }
    return Object.keys(out).length ? out : null;
}

function sanitizePaperFiguresForReview(figures) {
    if (!Array.isArray(figures) || !figures.length) return null;
    const sanitized = [];
    for (const fig of figures) {
        if (!fig || typeof fig !== 'object' || Array.isArray(fig)) continue;
        const entry = {};
        if (Number.isSafeInteger(fig.ordinal)) entry.ordinal = fig.ordinal;
        for (const field of ['label', 'url', 'kind', 'pdfCropContract', 'inlineSvgRenderContract', 'cropContract']) {
            if (typeof fig[field] === 'string' && fig[field].trim()) entry[field] = fig[field].trim();
        }
        const pdfPage = fig.pdfPage ?? fig.sourcePage ?? fig.pageNumber;
        if (Number.isSafeInteger(pdfPage) && pdfPage >= 1) entry.pdfPage = pdfPage;
        if (Object.keys(entry).length > 0) sanitized.push(entry);
    }
    return sanitized.length ? sanitized : null;
}

function buildSanitizedReviewPaper({ item = null, paperId = null, manifest = null, analysis = null,
    publicationSource = null, markdown = null } = {}) {
    const resolvedPaperId = (typeof paperId === 'string' && paperId.trim())
        ? paperId.trim()
        : (typeof item?.paperId === 'string' && item.paperId.trim() ? item.paperId.trim() : null);
    if (!resolvedPaperId || resolvedPaperId.startsWith('index:')) return null;
    const isConference = resolvedPaperId.startsWith('conference:') || item?.route?.kind === 'conference-local-pdf';
    const isArxiv = resolvedPaperId.startsWith('arxiv:') || item?.route?.kind === 'arxiv-fresh-fetch';
    const paper = {
        paperId: resolvedPaperId,
        directPaperId: resolvedPaperId,
        sourceKind: isConference ? 'conference' : (isArxiv ? 'arxiv' : 'historical')
    };
    if (typeof item?.route?.kind === 'string' && item.route.kind) paper.route = item.route.kind;
    if (isArxiv) {
        const arxivId = (typeof item?.route?.arxivId === 'string' && item.route.arxivId.trim())
            ? item.route.arxivId.trim()
            : (resolvedPaperId.startsWith('arxiv:') ? resolvedPaperId.slice('arxiv:'.length) : null);
        if (arxivId) paper.arxivId = arxivId;
    } else if (isConference) {
        paper.id = resolvedPaperId;
        const confMatch = resolvedPaperId.match(/^conference:([a-z0-9-]+):(\d{4}):/);
        if (confMatch) paper.conferenceKey = `${confMatch[1]}-${confMatch[2]}`;
    }
    let title = typeof analysis?.title === 'string' && analysis.title.trim() ? analysis.title.trim() : '';
    if (!title && typeof markdown === 'string') {
        const match = markdown.match(/^title:\s*["']?(.*?)["']?\s*$/m);
        if (match && match[1].trim()) title = match[1].trim();
    }
    if (title) paper.title = title;
    const rawAuthors = Array.isArray(analysis?.apiReaderAuthors?.authors)
        ? analysis.apiReaderAuthors.authors.map(a => (typeof a === 'string' ? a : a?.name)).filter(v => typeof v === 'string' && v.trim())
        : (Array.isArray(analysis?.authors) ? analysis.authors.filter(v => typeof v === 'string' && v.trim()) : []);
    if (rawAuthors.length > 0) paper.authors = rawAuthors.map(a => a.trim());
    const sanitizedFigures = sanitizePaperFiguresForReview(analysis?.apiReaderFigures);
    if (sanitizedFigures) paper.apiReaderFigures = sanitizedFigures;
    const source = manifest?.source;
    if (source && typeof source === 'object') {
        if (SHA_RE.test(String(source.sourceSnapshotSha256 || ''))) paper.sourceSnapshotSha256 = source.sourceSnapshotSha256;
        if (SHA_RE.test(String(source.sourceManifestSha256 || ''))) paper.sourceManifestSha256 = source.sourceManifestSha256;
        if (SHA_RE.test(String(source.pdfSha256 || ''))) paper.pdfSha256 = source.pdfSha256;
    }
    const pubSourceProof = extractPublicationSourceMetadataProof(publicationSource || manifest?.publicationSource || null);
    if (pubSourceProof) {
        paper.publicationSourceProof = pubSourceProof;
        for (const field of ['comment', 'journalRef', 'doi', 'venueBadge']) {
            if (typeof pubSourceProof[field] === 'string' && pubSourceProof[field]) {
                paper[field] = pubSourceProof[field];
            }
        }
    }
    return paper;
}

function loadStagedReviewContextForItem({ item, active, manifest, stagingDirectory, executionRoot }) {
    let analysis = null;
    let publicationSource = manifest?.publicationSource || null;
    try {
        const stagingInputPath = path.join(stagingDirectory, 'staging-input.json');
        if (fs.existsSync(stagingInputPath)) {
            const stagingInput = strictJsonFile(stagingInputPath, `${item.paperId} staging-input`).value;
            if (!publicationSource && stagingInput?.publicationSource) {
                publicationSource = stagingInput.publicationSource;
            }
        }
    } catch (_) {}
    try {
        if (typeof executionRoot === 'string' && path.isAbsolute(executionRoot) && active?.source) {
            const routeSegment = item.route?.kind === 'arxiv-fresh-fetch'
                ? active.source.sourceRunIdentitySha256
                : 'conference-local';
            if (routeSegment) {
                const analysisPath = path.join(path.resolve(executionRoot), item.runId, routeSegment, 'analysis.json');
                if (fs.existsSync(analysisPath)) {
                    analysis = strictJsonFile(analysisPath, `${item.paperId} analysis`).value;
                }
            }
        }
    } catch (_) {}
    const originalPdfSha256 = [
        manifest?.source?.pdfSha256,
        active?.source?.pdfSha256,
        analysis?.freshRewriteProvenance?.pdfSha256
    ].find(v => typeof v === 'string' && SHA_RE.test(v)) || null;
    return {
        item,
        manifest,
        analysis,
        publicationSource,
        originalPdfSha256,
        assets: Array.isArray(manifest?.assets) ? manifest.assets : []
    };
}

function loadDirectAuthority({ planFile, registryFile, projectionFile, visualDispositionFile = null,
    waiveVisuals = false, selectedPaperIds = [], supplement = null,
    stagingRoot, executionRoot, aggregateRoot, publicationRoot = null, freshArxivSourceRoot = null,
    publicationMetadataRoot = null, readPublicationMetadata = null } = {}) {
    if (waiveVisuals && visualDispositionFile) {
        fail('--waive-visuals 不能与 --visual-disposition 同时指定');
    }
    for (const [label, filename] of Object.entries({ planFile, registryFile, projectionFile,
        ...(waiveVisuals ? {} : { visualDispositionFile }) })) {
        if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail(`${label} 必须是绝对文件路径`);
    }
    const planLoaded = strictJsonFile(planFile, '直接重写计划'); const plan = planApi.normalizePlan(planLoaded.value);
    aggregateApi.assertCompleteWorkbenchDays(plan);
    if (plan.wholeConference) {
        if (!Array.isArray(selectedPaperIds) || selectedPaperIds.length) fail('整会计划必须整体发布，不能再次选篇');
        require('./historical-whole-conference').replay(plan, undefined, false);
    }
    if (plan.selectedConferencePaperIds && (!Array.isArray(selectedPaperIds)
        || stableHash(selectedPaperIds.slice().sort((a, b) => String(a).localeCompare(String(b))))
            !== stableHash(plan.selectedConferencePaperIds))) {
        fail('选篇会议计划必须显式按原论文范围发布，不能转为全历史发布');
    }
    const registryLoaded = strictJsonFile(registryFile, '直接重写登记表');
    const registryBase = runnerApi.normalizeRegistry(registryLoaded.value, plan);
    const registryReplayed = typeof runnerApi.replayRegistryJournal === 'function'
        ? runnerApi.replayRegistryJournal(registryFile, registryBase, plan)
        : { registry: registryBase, replayedCount: 0, journalFile: null };
    const registry = registryReplayed.registry;
    if (!Array.isArray(selectedPaperIds) || new Set(selectedPaperIds).size !== selectedPaperIds.length
        || selectedPaperIds.some(id => typeof id !== 'string' || !id.trim())) {
        fail('selectedPaperIds 必须是无重复项的数组，且每项都是非空字符串');
    }
    const sample = selectedPaperIds.length > 0;
    const selectedSet = new Set(selectedPaperIds);
    const selectedDates = [...new Set(plan.projectedPages.filter(page => page.scope.type === 'daily'
        && (!sample || selectedSet.has(page.paperId))).map(page => page.scope.key))].sort();
    if (supplement && !sample) fail('双计划发布必须显式指定完整增补日的论文集合');
    const joinedInputs = supplement ? aggregateApi.loadDirectAggregateInputs({ planFile, registryFile, projectionFile,
        stagingRoot, executionRoot, freshArxivSourceRoot, publicationMetadataRoot, readPublicationMetadata,
        supplement, selectedDates, selectedPaperIds }) : null;
    if (joinedInputs && (joinedInputs.registry.registrySha256 !== registry.registrySha256
        || joinedInputs.registryFileSha256 !== registryLoaded.fileSha256 || joinedInputs.planFileSha256 !== planLoaded.fileSha256)) {
        fail('重放增补时原登记表或计划发生变化');
    }
    const joined = joinedInputs?.joined;
    const queue = joined ? [...plan.queue, ...[...joined.members.values()].map(m => m.item)] : plan.queue;
    const queueIds = new Set(queue.map(item => item.paperId));
    if ([...selectedSet].some(id => !queueIds.has(id))) fail('入选论文 ID 不在直接重写计划中');
    if (!sample && registry.entries.some(entry => entry.status !== 'staged')) fail('直接重写登记表中的每篇论文都必须已暂存');
    if (!joined) aggregateApi.assertCompleteDailyScope(plan, new Set(selectedDates));
    const byEntry = new Map(registry.entries.map(entry => [entry.paperId, entry]));
    if (joined) for (const [id, member] of joined.members) byEntry.set(id, member.entry);
    if (sample && selectedPaperIds.some(id => byEntry.get(id)?.status !== 'staged')) {
        fail('发布样本前，入选论文必须已暂存');
    }
    const projectionLoaded = strictJsonFile(projectionFile, '直接重写汇总页面对应记录');
    const projection = aggregateApi.normalizeAggregateProjection(projectionLoaded.value, plan);
    if (joined && joinedInputs.projectionFileSha256 !== projectionLoaded.fileSha256) fail('增补期间原投影发生变化');
    const coverage = joined?.coverage || projection;
    if ((!sample || plan.selectedConferencePaperIds) && (projection.pageCoverage?.publicationReady !== true || projection.pageCoverage?.uncoveredPageKeys?.length !== 0
        || projection.conferenceTaskCoverage?.publicationReady !== true)) {
        fail('汇总页面对应记录尚未满足完整页面发布条件');
    }
    let visualLoaded;
    let visualDisposition;
    if (waiveVisuals) {
        visualDisposition = buildStandingWaiveVisualDisposition({
            plan,
            scope: sample ? 'selected-sample-publication' : 'full-history-publication'
        });
        visualLoaded = { fileSha256: sha256(prettyBytes(visualDisposition)), value: visualDisposition };
    } else {
        visualLoaded = strictJsonFile(visualDispositionFile, '图片任务处理记录');
        visualDisposition = normalizeVisualDisposition(visualLoaded.value, plan);
    }
    if (visualDisposition.scope !== (sample ? 'selected-sample-publication' : 'full-history-publication')) {
        fail('图片任务处理范围与发布范围不同');
    }
    const byPath = new Map(); const stageProofs = [];
    const reviewContexts = new Map();
    const conferenceMemberFigureContexts = new Map();
    for (const item of queue.filter(item => !sample || selectedSet.has(item.paperId))) {
        const active = byEntry.get(item.paperId); const manifest = runnerApi.replayDirectPageStaging({ plan: joined?.members.get(item.paperId)?.plan || plan, item, active,
            stagingRoot, executionRoot, freshArxivSourceRoot, publicationMetadataRoot, readPublicationMetadata });
        const relocatedStagingDirectory = relocatePathWithinRoot(active.staging.directory, stagingRoot) || path.resolve(active.staging.directory);
        const relativeDirectory = path.relative(path.resolve(stagingRoot), relocatedStagingDirectory).split(path.sep).join('/');
        if (!relativeDirectory || relativeDirectory.startsWith('..')) fail(`${item.paperId} 的暂存目录为空或超出配置的根目录`);
        const sourceVersionProof = historicalSourceVersionProof(item, active, manifest);
        stageProofs.push({ paperId: item.paperId, runId: item.runId, manifestSha256: manifest.manifestSha256,
            pageSetSha256: manifest.pageSetSha256, assetSetSha256: manifest.assetSetSha256,
            stagingBindingSha256: active.staging.stagingBindingSha256,
            ...(sourceVersionProof ? { sourceVersionIdentitySha256: sourceVersionProof.sourceVersionIdentitySha256 } : {}) });
        const producer = { kind: 'direct-page-staging', paperId: item.paperId, runId: item.runId,
            manifestSha256: manifest.manifestSha256,
            ...(sourceVersionProof || {}) };
        const stagedContext = loadStagedReviewContextForItem({
            item, active, manifest, stagingDirectory: relocatedStagingDirectory, executionRoot
        });
        corrections.checkPending(stagedContext.analysis);
        for (const page of manifest.pages) {
            absorbArtifact(byPath, { path: page.pagePath, sha256: page.contentSha256,
                baselineSha256: page.sourcePageContentSha256, producers: [producer],
                source: { kind: 'direct-page-staging', directory: relativeDirectory, stagedPath: page.stagedPath } });
            let markdown = null;
            try {
                const stagedFile = inside(stagingRoot, path.posix.join(relativeDirectory, page.stagedPath), '直接重写页面来源');
                markdown = readRegular(stagedFile).bytes.toString('utf8');
            } catch (_) {}
            const derivedPaper = buildSanitizedReviewPaper({
                item,
                paperId: item.paperId,
                manifest,
                analysis: stagedContext.analysis,
                publicationSource: stagedContext.publicationSource,
                markdown
            });
            const pagePaper = page?.paper && typeof page.paper === 'object' && !Array.isArray(page.paper)
                ? clone(page.paper)
                : null;
            const reviewPaper = pagePaper
                ? {
                    ...(derivedPaper || {}),
                    ...pagePaper,
                    ...(derivedPaper?.publicationSourceProof && !pagePaper.publicationSourceProof
                        ? { publicationSourceProof: derivedPaper.publicationSourceProof }
                        : {})
                }
                : derivedPaper;
            const explicitContexts = [
                manifest?.publicationFigureContexts,
                stagedContext.analysis?.publicationFigureContexts,
                page?.publicationFigureContexts
            ].reduce((acc, candidate) => {
                if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                    return { ...(acc || {}), ...candidate };
                }
                return acc;
            }, null);
            const figureContexts = buildConferencePublicationFigureContexts({
                paperId: item.paperId,
                markdown,
                figures: stagedContext.analysis?.apiReaderFigures || pagePaper?.apiReaderFigures || null,
                assets: stagedContext.assets,
                originalPdfSha256: stagedContext.originalPdfSha256 || pagePaper?.pdfSha256 || null,
                explicitContexts
            });
            if (figureContexts) {
                for (const [url, ctx] of Object.entries(figureContexts)) {
                    conferenceMemberFigureContexts.set(url, ctx);
                }
            }
            if (reviewPaper || figureContexts) {
                reviewContexts.set(page.pagePath, {
                    ...(reviewPaper ? { paper: reviewPaper } : {}),
                    ...(figureContexts ? { publicationFigureContexts: figureContexts } : {})
                });
            }
        }
        for (const asset of manifest.assets) absorbArtifact(byPath, { path: asset.path, sha256: asset.sha256,
            baselineSha256: null, producers: [producer],
            source: { kind: 'direct-page-asset', directory: relativeDirectory, path: asset.path } });
    }
    stageProofs.sort((a, b) => a.paperId.localeCompare(b.paperId));
    const aggregateProofs = [];
    const absorbExpectedAggregate = (expected, stored) => {
        const loaded = stored.get(aggregateKey(expected));
        if (!loaded || stableHash(loaded.value) !== stableHash(expected)) fail(`${aggregateKey(expected)} 不是按当前来源记录重新生成的汇总结果`);
        const sourcePath = path.join(aggregateRoot, loaded.runId, expected.outputPage.stagedPath);
        const aggregateFile = readRegular(sourcePath);
        if (aggregateFile.sha256 !== expected.outputPage.contentSha256) fail(`${aggregateKey(expected)} 的暂存页面内容已变化`);
        const producer = { kind: 'direct-aggregate', scope: expected.scope, key: expected.key,
            runId: loaded.runId, manifestSha256: expected.manifestSha256 };
        absorbArtifact(byPath, { path: expected.outputPage.path, sha256: expected.outputPage.contentSha256,
            baselineSha256: expected.outputPage.contentSha256 === expected.outputPage.previousContentSha256
                ? expected.outputPage.contentSha256 : expected.outputPage.previousContentSha256,
            producers: [producer], source: { kind: 'direct-aggregate-page', runId: loaded.runId,
                stagedPath: expected.outputPage.stagedPath } });
        if (['conference', 'conference-task'].includes(expected.scope) && conferenceMemberFigureContexts.size > 0) {
            const aggMarkdown = aggregateFile.bytes.toString('utf8');
            const aggUrls = extractMarkdownImageUrls(aggMarkdown);
            const matchedContexts = {};
            for (const url of aggUrls) {
                if (conferenceMemberFigureContexts.has(url)) {
                    matchedContexts[url] = clone(conferenceMemberFigureContexts.get(url));
                }
            }
            if (Object.keys(matchedContexts).length > 0) {
                reviewContexts.set(expected.outputPage.path, {
                    publicationFigureContexts: matchedContexts
                });
            }
        }
        aggregateProofs.push({ scope: expected.scope, key: expected.key, runId: loaded.runId,
            manifestSha256: expected.manifestSha256, fileSha256: loaded.fileSha256,
            pageSha256: expected.outputPage.contentSha256 });
    };
    if (joined) {
        const stored = scanDirectAggregates(aggregateRoot, plan, joined.proof, new Map(), registry.registrySha256);
        for (const day of joined.cohorts) {
            const [expected] = aggregateApi.buildDirectAggregates({ inputs: joinedInputs, daily: day.key });
            absorbExpectedAggregate(expected, stored);
        }
    } else if (!sample) {
        const inputs = aggregateApi.loadDirectAggregateInputs({ planFile, registryFile, projectionFile, stagingRoot, executionRoot,
            freshArxivSourceRoot, publicationMetadataRoot, readPublicationMetadata });
        const rebuilt = aggregateApi.buildDirectAggregates({ inputs });
        const stored = scanDirectAggregates(aggregateRoot, plan, null, new Map(), registry.registrySha256);
        if (stored.size !== rebuilt.length) fail(`直接重写汇总记录不完整：${stored.size}/${rebuilt.length}`);
        for (const expected of rebuilt) absorbExpectedAggregate(expected, stored);
    } else {
        // 完整覆盖的日期必须重建全部当日汇总，不能因旧包被识别为归档而少发一天。
        const completeDailyCohorts = (projection.daily || []).filter(cohort => (
            Array.isArray(cohort.requiredPaperIds) && cohort.requiredPaperIds.length > 0
            && cohort.requiredPaperIds.every(paperId => selectedSet.has(paperId))
        ));
        if (completeDailyCohorts.length > 0) {
            const archived = archivedDailyAggregates({ publicationRoot, aggregateRoot, plan, execution: registry });
            const stored = scanDirectAggregates(aggregateRoot, plan, null, archived, registry.registrySha256);
            const inputs = aggregateApi.loadDirectAggregateInputs({ planFile, registryFile, projectionFile,
                stagingRoot, executionRoot, freshArxivSourceRoot, publicationMetadataRoot, readPublicationMetadata });
            if (inputs.registry.registrySha256 !== registry.registrySha256 || inputs.registryFileSha256 !== registryLoaded.fileSha256
                || inputs.planFileSha256 !== planLoaded.fileSha256 || inputs.projectionFileSha256 !== projectionLoaded.fileSha256) {
                fail('日汇总重放期间计划、登记表或投影发生变化');
            }
            for (const cohort of completeDailyCohorts) {
                const [expected] = aggregateApi.buildDirectAggregates({ inputs, daily: cohort.key });
                absorbExpectedAggregate(expected, stored);
            }
        }
    }
    aggregateProofs.sort((a, b) => `${a.scope}:${a.key}`.localeCompare(`${b.scope}:${b.key}`));
    const artifacts = [...byPath.values()].map(record => ({ ...record,
        producers: record.producers.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) }))
        .sort((a, b) => a.path.localeCompare(b.path));
    const rewrittenPages = artifacts.filter(record => record.path.startsWith('content/posts/') && record.path.endsWith('.md'));
    if (joined) {
        const expected = [...queue.filter(item => selectedSet.has(item.paperId)).flatMap(item => item.pages.map(page => page.pagePath)),
            ...joined.cohorts.map(day => day.outputPage.path)].sort();
        if (stableHash(expected) !== stableHash(rewrittenPages.map(row => row.path).sort())) fail('双计划实际页面与日期集合不同');
    }
    const pageCoverage = coverage.pageCoverage;
    const scopedContract = aggregateApi.SCOPED_PROJECTION_CONTRACT || 'historical-direct-aggregate-projection-scoped-v1';
    const isScopedProjection = projection.contract === scopedContract;
    const outOfScopeRetainedPages = isScopedProjection
        ? (Array.isArray(coverage.outOfScopeRetainedPages) ? coverage.outOfScopeRetainedPages : [])
        : [];
    const allRetainedPages = isScopedProjection
        ? [...projection.retainedPages, ...outOfScopeRetainedPages].sort((left, right) => left.pageKey.localeCompare(right.pageKey))
        : projection.retainedPages;
    if (isScopedProjection) {
        const seenRetainedKeys = new Set();
        const seenRetainedPaths = new Set();
        for (const retained of allRetainedPages) {
            if (seenRetainedKeys.has(retained.pageKey) || seenRetainedPaths.has(retained.path)) {
                fail(`汇总记录中的保留页面重复：${retained.path}`);
            }
            if (byPath.has(retained.path)) {
                fail(`范围外保留页面与待重写页面重叠：${retained.path}`);
            }
            seenRetainedKeys.add(retained.pageKey);
            seenRetainedPaths.add(retained.path);
        }
        if ((!sample || plan.selectedConferencePaperIds) && (!Number.isSafeInteger(pageCoverage.outOfScopeRetainedPageCount)
            || outOfScopeRetainedPages.length !== pageCoverage.outOfScopeRetainedPageCount
            || projection.retainedPages.length !== pageCoverage.retainedUnchangedPageCount
            || rewrittenPages.length + projection.retainedPages.length + outOfScopeRetainedPages.length !== pageCoverage.inventoryPageCount
            || rewrittenPages.length !== pageCoverage.coveredPageCount - pageCoverage.retainedUnchangedPageCount - pageCoverage.outOfScopeRetainedPageCount)) {
            fail('各来源生成的文件未恰好覆盖范围汇总记录要求的页面集合');
        }
    } else if (!sample && (rewrittenPages.length + projection.retainedPages.length !== pageCoverage.inventoryPageCount
        || rewrittenPages.length !== pageCoverage.coveredPageCount - pageCoverage.retainedUnchangedPageCount
        || projection.retainedPages.length !== pageCoverage.retainedUnchangedPageCount)) {
        fail('各来源生成的文件未恰好覆盖汇总记录要求的页面集合');
    }
    const proof = { plan: { fileSha256: planLoaded.fileSha256, planSha256: plan.planSha256 },
        registry: {
            fileSha256: registryLoaded.fileSha256,
            registrySha256: registry.registrySha256,
            ...(registryReplayed.replayedCount > 0 && registryReplayed.journalFile
                ? {
                    journalFileSha256: readRegular(registryReplayed.journalFile).sha256,
                    journalReplayedCount: registryReplayed.replayedCount
                }
                : {})
        },
        projection: { fileSha256: projectionLoaded.fileSha256, projectionSha256: projection.projectionSha256 },
        ...(joined ? { supplement: joined.proof, supplementDays: joined.days } : {}),
        stages: stageProofs, stageSetSha256: stableHash(stageProofs), aggregates: aggregateProofs,
        aggregateSetSha256: stableHash(aggregateProofs), retainedDisposition: {
            retainedPageSetSha256: projection.retainedPageSetSha256,
            ...(isScopedProjection ? { outOfScopeRetainedPageSetSha256: coverage.outOfScopeRetainedPageSetSha256 } : {}),
            pageCoverageSha256: coverage.pageCoverageSha256,
            pageCoverage: clone(pageCoverage), retainedCount: projection.retainedPages.length,
            ...(isScopedProjection ? { outOfScopeRetainedCount: outOfScopeRetainedPages.length } : {}),
            rewrittenPageCount: rewrittenPages.length },
        visualDisposition: { fileSha256: visualLoaded.fileSha256, dispositionSha256: visualDisposition.dispositionSha256,
            mode: visualDisposition.mode, scope: visualDisposition.scope },
        publicationScope: sample ? 'selected-sample' : 'full-history', selectedPaperIds: selectedPaperIds.slice(),
        artifacts, artifactSetSha256: stableHash(artifacts) };
    return { plan, registry, projection, ...(joined ? { coverage } : {}), retainedPages: allRetainedPages,
        ...(isScopedProjection ? { outOfScopeRetainedPages } : {}),
        visualDisposition, artifacts,
        publicationScope: sample ? 'selected-sample' : 'full-history', selectedPaperIds: selectedPaperIds.slice(),
        proof: seal(proof, 'proofSha256'), roots: { stagingRoot, aggregateRoot },
        reviewContexts };
}

function validateBlogState(value, label = '博客状态') {
    exact(value, ['head', 'treeOid', 'contentTreeOid', 'branch', 'clean', 'remoteName', 'remoteIdentitySha256', 'remoteOid', 'hugoConfig'], label);
    exact(value.hugoConfig, ['path', 'sha256'], `${label}.hugoConfig`);
    if (value.branch !== 'main' || value.clean !== true || !GIT_OID_RE.test(value.head || '')
        || !GIT_OID_RE.test(value.treeOid || '') || !GIT_OID_RE.test(value.contentTreeOid || '')
        || value.treeOid.length !== value.head.length || value.contentTreeOid.length !== value.head.length
        || value.remoteOid !== value.head || !SHA_RE.test(value.remoteIdentitySha256 || '')
        || !['hugo.yaml', 'hugo.yml', 'hugo.toml', 'hugo.json'].includes(value.hugoConfig.path)
        || !SHA_RE.test(value.hugoConfig.sha256 || '')) fail(`${label} 必须位于 main 分支，无未提交改动，HEAD 等于当前远端提交 OID，且 Git OID、远端身份及 Hugo 配置记录均有效`);
    return clone(value);
}
function defaultBlogState(blogRepo, remoteName = 'origin') { return validateBlogState(publicationFiles.defaultBlogState(blogRepo, remoteName)); }
function defaultGitBlob(blogRepo, head, relative) { return publicationFiles.defaultGitBlob(blogRepo, head, relative); }
function worktreeSha(blogRepo, relative) {
    const target = inside(blogRepo, relative, '博客工作区目标文件');
    if (!fs.existsSync(target)) return null;
    return readRegular(target).sha256;
}
function validatePublishedTagCatalogs(blogRepo, records, sourceBytes, dependencies = {}) {
    const catalogs = new Map();
    for (const record of records) {
        if (!record.path.startsWith('content/posts/') || !record.path.endsWith('.md')) continue;
        const bytes = Buffer.from(sourceBytes(record));
        if (sha256(bytes) !== record.sha256) fail(`分类目录检查的页面字节与来源不符：${record.path}`);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        if (!match) continue; // The existing source/page guards validate page structure.
        let metadata;
        try { metadata = YAML.parse(match[1], { uniqueKeys: true, maxAliasCount: 100 }); }
        catch (error) { fail(`分类目录检查无法读取页面元数据：${error.message}`); }
        if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
        const current = PAGE_TAG_FIELDS.some(field => Object.hasOwn(metadata, field));
        const legacy = LEGACY_PAGE_TAG_FIELDS.some(field => Object.hasOwn(metadata, field));
        if (current && legacy) fail('分类目录检查拒绝混用新旧词表字段');
        if (!current && !legacy) continue;
        const prefix = current ? 'paper_digest_tags_' : 'paper_digest_taxonomy_';
        const registrySha = metadata[`${prefix}registry_sha256`];
        const registryVersion = metadata[`${prefix}registry_version`];
        if (!SHA_RE.test(String(registrySha || '')) || typeof registryVersion !== 'string' || !registryVersion.trim()) {
            fail(`页面缺少可核验的分类词表身份：${record.path}`);
        }
        catalogs.set(`${registrySha}:${registryVersion}`, { registrySha, registryVersion });
    }
    const validate = dependencies.validatePublishedTagCatalog || ((repo, sha, version) => {
        const result = childProcess.spawnSync('bash', [path.resolve(__dirname, '../python-runtime.sh'),
            path.resolve(__dirname, '../tag_catalog_publication.py'), '--blog-repo', repo,
            '--registry-sha', sha, '--registry-version', version], {
            cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env }, timeout: 120000
        });
        if (result.error || result.signal || result.status !== 0) {
            fail(`标签词表尚未受控同步到博客：${result.stderr || result.error?.message || result.signal || result.status}`);
        }
        let proof;
        try { proof = JSON.parse(result.stdout); }
        catch (_) { fail('分类目录检查未返回有效的只读证明'); }
        if (proof.valid !== true || proof.registrySha256 !== sha || proof.registryVersion !== version) {
            fail('分类目录检查返回的词表身份不一致');
        }
        return proof;
    });
    return [...catalogs.values()].map(({ registrySha, registryVersion }) => validate(blogRepo, registrySha, registryVersion));
}
function readGitTreeModes(blogRepo, commitOid) {
    const result = childProcess.spawnSync('git', ['-C', blogRepo, 'ls-tree', '-r', '-z', '--full-tree', commitOid], {
        encoding: null,
        maxBuffer: 128 * 1024 * 1024,
        timeout: 120000,
        env: buildChildProcessEnv(
            { LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
            VCS_CHILD_ENV_KEYS
        )
    });
    if (result.error || result.status !== 0) {
        fail(`无法通过 git ls-tree 核验提交 ${commitOid} 的文件树记录`);
    }
    const raw = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.stdout || '');
    const out = new Map();
    for (const entry of raw.split('\0')) {
        if (!entry) continue;
        const tab = entry.indexOf('\t');
        if (tab === -1) fail(`git ls-tree 输出格式非法：${entry.slice(0, 120)}`);
        const meta = entry.slice(0, tab).split(' ');
        const filePath = entry.slice(tab + 1);
        if (meta.length !== 3) fail(`git ls-tree 元数据格式非法：${filePath}`);
        out.set(filePath, { mode: meta[0], type: meta[1], oid: meta[2] });
    }
    return out;
}

function createBaselineBlobReader(blogRepo, head, targetPaths, dependencies = {}) {
    if (typeof dependencies.gitBlob === 'function') {
        return relative => dependencies.gitBlob(blogRepo, head, relative);
    }
    const uniquePaths = [...new Set(targetPaths)];
    const treeModes = readGitTreeModes(blogRepo, head);
    const presentPaths = [];
    for (const relative of uniquePaths) {
        const entry = treeModes.get(relative);
        if (!entry) continue;
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
            fail(`Git 树中的目标不是唯一的普通文件记录，或路径不一致：${relative}`);
        }
        presentPaths.push(relative);
    }
    const blobs = readGitBlobsBatch(blogRepo, head, presentPaths);
    return relative => (blobs.has(relative) ? blobs.get(relative) : null);
}

// 同一页面更新时，旧论文页和四份附件构成一组。只允许由原页逐字声明的附件
// 被同一论文的新页替换。页面哈希来自冻结投影，旧附件字节重新从 Git 基线读取。
const DAILY_ATTACHMENTS = ['citation.bib', 'citation.json', 'citation.ris', 'rethink-context.json'];
const DAILY_ASSET_ROOT = /^static\/client\/papers\/(\d{4}-\d{2}-\d{2})\/(\d{4})-(\d{4,5})$/;
function readPageHeader(bytes, relative, scanOnly = false) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!match) return null;
    // 早期文章可能没有工作台字段，且元数据并不兼容当前 YAML 解析器。
    // 仅在页头既无附件键、也无可编码该键的 YAML 转义时省略解析。
    if (scanOnly && !/paper_digest_sidecars|\\(?:x[\da-f]{2}|u[\da-f]{4}|U[\da-f]{8})/i.test(match[1])) return null;
    try { return YAML.parse(match[1], { uniqueKeys: true, maxAliasCount: 0 }); }
    catch { fail('无法核验客户端附件所属页面的元数据：' + relative); }
}
function checkDailyAttachmentIdentity(name, bytes, id, resolved, abs, pdf) {
    const reject = () => fail('引用附件与所属论文身份不匹配：' + name);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (name.endsWith('.json')) {
        if (!text.trimStart().startsWith('{')) reject();
        const record = publicationFiles.strictJson(bytes, name);
        if (record.arxivId !== id || (record.arxivVersionedId ?? id) !== resolved
            || record.absUrl !== abs || record.pdfUrl !== pdf
            || (name === 'citation.json' && record.id !== resolved)) reject();
        return;
    }
    function field(pattern, expected) {
        const matches = [...text.matchAll(pattern)];
        if (matches.length !== 1 || matches[0][1] !== expected) reject();
    }
    if (name === 'citation.bib') {
        field(/^\s*eprint\s*=\s*\{([^}]+)\}/gmi, resolved);
        field(/^\s*url\s*=\s*\{([^}]+)\}/gmi, abs);
    } else {
        field(/^ID  - (\S+)/gm, resolved);
        field(/^UR  - (\S+)/gm, abs);
        field(/^L1  - (\S+)/gm, pdf);
    }
}
function checkDailyOwner({ root, page, files, getBytes, prior }) {
    const [, date, ym, seq] = DAILY_ASSET_ROOT.exec(root);
    const id = ym + '.' + seq;
    const checkedBytes = record => {
        const bytes = getBytes(record);
        if (!bytes || sha256(bytes) !== (prior ? record.baselineSha256 : record.sha256)) {
            fail('客户端附件或所属页面字节与清单不一致：' + record.path);
        }
        return bytes;
    };
    const header = readPageHeader(checkedBytes(page), page.path);
    const version = header?.paper_digest_arxiv_version;
    const resolved = version == null ? id : id + 'v' + version;
    const abs = 'https://arxiv.org/abs/' + resolved;
    const pdf = 'https://arxiv.org/pdf/' + resolved + '.pdf';
    if (!header || header.paper_digest_pipeline_owned !== true || header.paper_digest_page_type !== 'paper'
        || header.draft !== false || header.date !== date || header.paper_digest_arxiv_id !== id
        || (version != null && (!Number.isSafeInteger(version) || version < 1))
        || (header.paper_digest_arxiv_versioned_id ?? id) !== resolved
        || header.paper_digest_arxiv_abs_url !== abs || header.paper_digest_arxiv_pdf_url !== pdf) {
        fail('客户端附件必须属于同一日期、同一 arXiv ID 的正式论文页：' + page.path);
    }
    exact(header.paper_digest_sidecars, DAILY_ATTACHMENTS, '论文页的客户端附件');
    for (const name of DAILY_ATTACHMENTS) {
        const file = files.get(root + '/' + name);
        const bytes = checkedBytes(file);
        const ref = header.paper_digest_sidecars[name];
        const url = file.path.slice('static'.length);
        if (ref?.sha256 !== sha256(bytes) || !['/audio-research-portal', '/audio-paper-digest-blog']
            .some(prefix => ref.url === prefix + url)) fail('论文页附件路径或摘要不一致：' + file.path);
        checkDailyAttachmentIdentity(name, bytes, id, resolved, abs, pdf);
    }
}

// 在完整基线内查找其他声明者，覆盖本批以外的文章和新增的页面。
// 按块读 Git 原始字节，不拼接工作区路径，不在内存中留存整站。
function checkSharedAttachmentOwners(blogRepo, head, owners, stagedPages, readSource) {
    function check(relative, bytes) {
        const refs = readPageHeader(bytes, relative, true)?.paper_digest_sidecars;
        for (const ref of Object.values(refs || {})) {
            if (typeof ref?.url !== 'string') continue;
            let pathname;
            try { pathname = decodeURIComponent(new URL(ref.url, 'https://example.invalid').pathname); }
            catch { fail('无法核验客户端附件路径：' + relative); }
            pathname = pathname.toLowerCase();
            const offset = pathname.indexOf('/client/papers/');
            if (offset === -1) continue;
            const target = 'static' + path.posix.normalize(pathname.slice(offset));
            const owner = owners.get(path.posix.dirname(target));
            if (owner && owner !== relative) fail('客户端附件路径由多页共用：' + relative);
        }
    }
    const paths = [];
    for (const [relative, entry] of readGitTreeModes(blogRepo, head)) {
        if (!relative.startsWith('content/posts/') || !relative.toLowerCase().endsWith('.md')) continue;
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) fail('论文页不是普通文件：' + relative);
        paths.push(relative);
    }
    for (let start = 0; start < paths.length; start += 256) {
        const batch = paths.slice(start, start + 256);
        const blobs = readGitBlobsBatch(blogRepo, head, batch);
        for (const relative of batch) check(relative, blobs.get(relative));
    }
    for (const page of stagedPages) check(page.path, readSource(page));
}
function verifyReplacedAttachments({ records, gitBlob, blogRepo, head, readSource }) {
    const roots = new Set();
    for (const record of records) {
        if (record.operation !== 'replace' || record.source?.kind !== 'direct-page-asset') continue;
        const root = path.posix.dirname(record.path);
        if (!DAILY_ASSET_ROOT.test(root) || !DAILY_ATTACHMENTS.includes(path.posix.basename(record.path))) {
            fail('未纳入原基线的资源文件已存在，且内容不同：' + record.path);
        }
        roots.add(root);
    }
    if (!roots.size) return;
    const files = new Map(records.map(r => [r.path, r]));
    const pages = records.filter(r => r.path.startsWith('content/posts/') && r.path.endsWith('.md'));
    const owners = new Map();
    for (const root of roots) {
        const [, date, ym, seq] = DAILY_ASSET_ROOT.exec(root);
        const paperId = 'arxiv:' + ym + '.' + seq;
        const candidates = pages.filter(r => path.posix.dirname(r.path) === 'content/posts'
            && r.path.startsWith('content/posts/' + date + '-') && r.path.endsWith('-' + ym + '-' + seq + '.md'));
        const page = candidates[0];
        if (candidates.length !== 1 || page.source?.kind !== 'direct-page-staging'
            || page.producers?.length !== 1 || page.producers[0].kind !== 'direct-page-staging'
            || page.producers[0].paperId !== paperId || !SHA_RE.test(page.baselineSha256 || '')) {
            fail('已有客户端附件没有唯一的选中论文页：' + root);
        }
        for (const name of DAILY_ATTACHMENTS) {
            const file = files.get(root + '/' + name);
            if (file?.source?.kind !== 'direct-page-asset' || file.source.path !== file.path
                || !SHA_RE.test(file.baselineSha256 || '') || file.source.directory !== page.source.directory
                || stableHash(file.producers) !== stableHash(page.producers)) {
                fail('客户端附件缺失、共用或与论文页的暂存来源不符：' + root);
            }
        }
        owners.set(root, page.path);
        checkDailyOwner({ root, page, files, getBytes: r => gitBlob(r.path), prior: true });
        checkDailyOwner({ root, page, files, getBytes: readSource, prior: false });
    }
    checkSharedAttachmentOwners(blogRepo, head, owners, pages, readSource);
}

function recordsAgainstBaseline({ authority, blogRepo, head, gitBlob, dependencies }) {
    const { artifacts } = authority;
    const records = [];
    for (const artifact of artifacts) {
        const baseline = gitBlob(artifact.path); const baselineSha256 = baseline === null ? null : sha256(baseline);
        const workingSha256 = (dependencies.worktreeSha || worktreeSha)(blogRepo, artifact.path);
        if (workingSha256 !== baselineSha256) fail(`工作区文件与 baseHead 中的内容不同：${artifact.path}`);
        if (artifact.baselineSha256 !== null && baselineSha256 !== artifact.baselineSha256) fail(`文件与已保存的基线内容不同：${artifact.path}`);
        if (artifact.baselineSha256 === null && baselineSha256 !== null && baselineSha256 !== artifact.sha256
            && artifact.source?.kind !== 'direct-page-asset') fail(`未纳入原基线的资源文件已存在，且内容不同：${artifact.path}`);
        records.push({ ...clone(artifact), baselineSha256,
            operation: baselineSha256 === null ? 'create' : baselineSha256 === artifact.sha256 ? 'unchanged' : 'replace' });
    }
    const source = dependencies.sourceBytes || ((item, roots) => readRegular(artifactSourcePath(item, roots)).bytes);
    const sourceForPlan = record => authority.geometryBytes?.get(record.path) || source(record, authority.roots);
    verifyReplacedAttachments({ records, gitBlob, blogRepo, head, readSource: sourceForPlan });
    return records;
}
function publicationAuthority(options, publicationId, dependencies) {
    const raw = (dependencies.loadAuthority || loadDirectAuthority)(options);
    if (!options?.geometryManifest && !options?.geometryRegistry) return raw;
    return require('./historical-geometry-view').attach(raw, options, publicationId,
        (item, roots) => readRegular(artifactSourcePath(item, roots)).bytes);
}
function buildPlan({ publicationId, authorityOptions, blogRepo, remoteName = 'origin', createdAt = new Date().toISOString() } = {}, dependencies = {}) {
    if (!UUID_RE.test(String(publicationId || '')) || !iso(createdAt)) fail('发布 ID 或创建时间无效');
    const authority = publicationAuthority(authorityOptions, publicationId, dependencies);
    if (!authority?.proof || !Array.isArray(authority.artifacts) || !authority.artifacts.length) fail('直接发布所需的来源证明或文件集合不完整');
    const opening = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '开始规划时的博客状态');
    const gitBlob = createBaselineBlobReader(
        blogRepo,
        opening.head,
        [...authority.artifacts.map(item => item.path), ...authority.retainedPages.map(item => item.path)],
        dependencies
    );
    const records = recordsAgainstBaseline({ authority, blogRepo, head: opening.head, gitBlob, dependencies });
    for (const retained of authority.retainedPages) {
        const baseline = gitBlob(retained.path);
        if (baseline === null || sha256(baseline) !== retained.previousContentSha256
            || (dependencies.worktreeSha || worktreeSha)(blogRepo, retained.path) !== retained.previousContentSha256) {
            fail(`保留的任务页面与原基线内容不同：${retained.path}`);
        }
        if (records.some(record => record.path === retained.path)) fail(`保留的任务页面也被列为待生成文件：${retained.path}`);
    }
    validatePublishedTagCatalogs(blogRepo, authority.artifacts,
        artifact => (dependencies.sourceBytes || ((item, roots) => readRegular(artifactSourcePath(item, roots)).bytes))(artifact, authority.roots), dependencies);
    const closing = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '完成规划时的博客状态');
    if (stableHash(closing) !== stableHash(opening)) fail('生成计划期间博客状态已变化');
    const scopedContract = aggregateApi.SCOPED_PROJECTION_CONTRACT || 'historical-direct-aggregate-projection-scoped-v1';
    const coverage = authority.coverage || authority.projection;
    const isScopedProjection = authority.projection?.contract === scopedContract
        || authority.projection?.pageCoverage?.projectionMode === 'scoped-subset';
    const body = { ...currentHeader(PLAN_CONTRACT), publicationId, createdAt,
        authorityProof: authority.proof, authorityProofSha256: authority.proof.proofSha256,
        retainedDisposition: { mode: 'retain-unchanged', count: authority.retainedPages.length,
            retainedPageSetSha256: authority.projection.retainedPageSetSha256,
            ...(isScopedProjection ? { outOfScopeRetainedPageSetSha256: coverage.outOfScopeRetainedPageSetSha256 } : {}),
            pageCoverageSha256: coverage.pageCoverageSha256,
            inventoryPageCount: coverage.pageCoverage.inventoryPageCount,
            coveredPageCount: coverage.pageCoverage.coveredPageCount,
            rewrittenPageCount: authority.artifacts.filter(item => item.path.startsWith('content/posts/')
                && item.path.endsWith('.md')).length },
        visualDisposition: clone(authority.visualDisposition), blogBaseline: opening,
        blogBaselineSha256: stableHash(opening), files: records, fileSetSha256: stableHash(records),
        exactDelta: records.filter(item => item.operation !== 'unchanged').map(item => ({ path: item.path,
            operation: item.operation, baselineSha256: item.baselineSha256, newSha256: item.sha256 })),
        retainedPages: authority.retainedPages.map(item => ({ pageKey: item.pageKey, path: item.path,
            baselineSha256: item.previousContentSha256, reason: item.reason })), roots: clone(authority.roots || {}),
        publicationScope: authority.publicationScope, selectedPaperIds: authority.selectedPaperIds };
    body.exactDeltaSha256 = stableHash(body.exactDelta); body.retainedPageSetSha256 = stableHash(body.retainedPages);
    return seal(body, 'planSha256');
}
function validatePlan(value, publicationId = value?.publicationId) {
    const hasScopeFields = Object.hasOwn(value || {}, 'publicationScope') || Object.hasOwn(value || {}, 'selectedPaperIds');
    const fields = [...Object.keys(savedHeader(value, PLAN_CONTRACT)), 'publicationId', 'createdAt', 'authorityProof', 'authorityProofSha256',
        'retainedDisposition', 'visualDisposition', 'blogBaseline', 'blogBaselineSha256', 'files', 'fileSetSha256',
        'exactDelta', 'exactDeltaSha256', 'retainedPages', 'retainedPageSetSha256', 'roots', 'planSha256'];
    const normalizedFields = hasScopeFields ? [...fields.slice(0, -1), 'publicationScope', 'selectedPaperIds', 'planSha256'] : fields;
    exact(value, normalizedFields, '直接发布计划'); const body = clone(value); delete body.planSha256;
    const publicationScope = value.publicationScope || 'full-history';
    const selectedPaperIds = value.selectedPaperIds || [];
    if (!protocols.hasValidHeader(value, PLAN_CONTRACT) || value.publicationId !== publicationId
        || !UUID_RE.test(value.publicationId || '') || !iso(value.createdAt) || value.planSha256 !== stableHash(body)
        || value.authorityProofSha256 !== value.authorityProof?.proofSha256 || !SHA_RE.test(value.authorityProofSha256 || '')
        || value.blogBaselineSha256 !== stableHash(validateBlogState(value.blogBaseline, '已保存的博客基线'))
        || !Array.isArray(value.files) || !value.files.length || value.fileSetSha256 !== stableHash(value.files)
        || value.exactDeltaSha256 !== stableHash(value.exactDelta) || value.retainedPageSetSha256 !== stableHash(value.retainedPages)
        || !['full-history', 'selected-sample'].includes(publicationScope)
        || !Array.isArray(selectedPaperIds) || new Set(selectedPaperIds).size !== selectedPaperIds.length
        || (publicationScope === 'selected-sample') === (selectedPaperIds.length === 0)) {
        fail('直接发布计划的格式、字段或 SHA 已变化');
    }
    const producerPlanSha256 = value.authorityProof?.plan?.planSha256;
    normalizeVisualDisposition(value.visualDisposition, { planSha256: producerPlanSha256 });
    const authorityCoverage = value.authorityProof?.retainedDisposition;
    const isScopedDisposition = authorityCoverage?.pageCoverage?.projectionMode === 'scoped-subset'
        || Object.hasOwn(value.retainedDisposition || {}, 'outOfScopeRetainedPageSetSha256');
    exact(value.retainedDisposition, isScopedDisposition
        ? ['mode', 'count', 'retainedPageSetSha256', 'outOfScopeRetainedPageSetSha256', 'pageCoverageSha256',
            'inventoryPageCount', 'coveredPageCount', 'rewrittenPageCount']
        : ['mode', 'count', 'retainedPageSetSha256', 'pageCoverageSha256',
            'inventoryPageCount', 'coveredPageCount', 'rewrittenPageCount'], '保留页面处理记录');
    if (value.retainedDisposition.mode !== 'retain-unchanged'
        || !SHA_RE.test(producerPlanSha256 || '') || value.visualDisposition.planSha256 !== producerPlanSha256
        || value.retainedDisposition.count !== value.retainedPages.length
        || value.retainedDisposition.inventoryPageCount !== value.retainedDisposition.coveredPageCount
        || (publicationScope === 'full-history'
            && value.retainedDisposition.rewrittenPageCount + value.retainedDisposition.count !== value.retainedDisposition.inventoryPageCount)
        || value.retainedDisposition.pageCoverageSha256 !== authorityCoverage?.pageCoverageSha256
        || value.retainedDisposition.retainedPageSetSha256 !== authorityCoverage?.retainedPageSetSha256
        || stableHash(authorityCoverage?.pageCoverage) !== value.retainedDisposition.pageCoverageSha256
        || authorityCoverage?.rewrittenPageCount !== value.retainedDisposition.rewrittenPageCount
        || (isScopedDisposition && (
            authorityCoverage?.pageCoverage?.projectionMode !== 'scoped-subset'
            || !SHA_RE.test(value.retainedDisposition.outOfScopeRetainedPageSetSha256 || '')
            || value.retainedDisposition.outOfScopeRetainedPageSetSha256 !== authorityCoverage?.outOfScopeRetainedPageSetSha256
            || value.retainedDisposition.outOfScopeRetainedPageSetSha256 !== authorityCoverage?.pageCoverage?.outOfScopeRetainedPageSetSha256
            || !Number.isSafeInteger(authorityCoverage?.retainedCount)
            || !Number.isSafeInteger(authorityCoverage?.outOfScopeRetainedCount)
            || authorityCoverage.retainedCount !== authorityCoverage.pageCoverage.retainedUnchangedPageCount
            || authorityCoverage.outOfScopeRetainedCount !== authorityCoverage.pageCoverage.outOfScopeRetainedPageCount
            || authorityCoverage.retainedCount + authorityCoverage.outOfScopeRetainedCount !== value.retainedDisposition.count
        ))) {
        fail('直接发布计划的保留页面或完整页面集合证明已变化');
    }
    const seen = new Set();
    for (const record of value.files) {
        safeRelative(record.path); if (seen.has(record.path) || !SHA_RE.test(record.sha256 || '')
            || record.baselineSha256 !== null && !SHA_RE.test(record.baselineSha256 || '')
            || !['create', 'replace', 'unchanged'].includes(record.operation)
            || record.operation !== (record.baselineSha256 === null ? 'create'
                : record.baselineSha256 === record.sha256 ? 'unchanged' : 'replace')) fail('直接发布计划中的文件记录无效');
        seen.add(record.path);
    }
    if (value.files.some((record, index) => index && value.files[index - 1].path.localeCompare(record.path) >= 0)) {
        fail('直接发布文件路径必须唯一，且按路径排序');
    }
    const expectedDelta = value.files.filter(item => item.operation !== 'unchanged').map(item => ({ path: item.path,
        operation: item.operation, baselineSha256: item.baselineSha256, newSha256: item.sha256 }));
    if (!Array.isArray(value.exactDelta) || stableHash(value.exactDelta) !== stableHash(expectedDelta)) {
        fail('直接发布计划的精确改动集合与各来源生成的文件不同');
    }
    const retainedPaths = new Set();
    for (const retained of value.retainedPages) {
        exact(retained, ['pageKey', 'path', 'baselineSha256', 'reason'], '保留页面');
        if (!/^page:[a-f0-9]{64}$/.test(retained.pageKey || '') || retainedPaths.has(retained.path)
            || seen.has(retained.path) || !retained.path.startsWith('content/posts/')
            || !SHA_RE.test(retained.baselineSha256 || '') || typeof retained.reason !== 'string' || !retained.reason) {
            fail('直接发布计划中的保留页面无效，或也被列为待生成页面');
        }
        retainedPaths.add(retained.path);
    }
    return clone(value);
}
function writePlan({ outputRoot, plan }) {
    const normalized = validatePlan(plan); const directory = publicationDirectory(outputRoot, normalized.publicationId, true);
    const filename = path.join(directory, 'plan.json'); const bytes = prettyBytes(normalized);
    if (fs.existsSync(filename)) {
        if (!readRegular(filename).bytes.equals(bytes)) fail('现有发布 ID 已绑定内容不同的计划');
        return { status: 'recovered', directory, filename, plan: normalized };
    }
    if (!protocols.isCurrentHeader(normalized, PLAN_CONTRACT)) fail('新发布计划必须使用当前发布格式');
    writeExact(filename, bytes); return { status: 'planned', directory, filename, plan: normalized };
}
function loadPlan({ outputRoot, publicationId }) {
    const directory = publicationDirectory(outputRoot, publicationId); const loaded = strictJsonFile(path.join(directory, 'plan.json'), '发布计划');
    const plan = validatePlan(loaded.value, publicationId);
    if (!loaded.bytes.equals(prettyBytes(plan))) fail('发布计划文件不是规定的规范 JSON 保存格式');
    return { directory, plan, fileSha256: loaded.fileSha256 };
}

function changedPathsBetweenCommits(blogRepo, oldHead, newHead) {
    if (!GIT_OID_RE.test(String(oldHead || '')) || !GIT_OID_RE.test(String(newHead || ''))) {
        fail('基线变基范围的 Git 提交 OID 无效');
    }
    if (oldHead === newHead) return [];
    const result = childProcess.spawnSync('git', [
        '-C', blogRepo, 'log', '--format=', '--raw', '--no-abbrev',
        '--no-renames', '-m', '-z', `${oldHead}..${newHead}`
    ], {
        encoding: null,
        maxBuffer: 128 * 1024 * 1024,
        timeout: 120000,
        env: buildChildProcessEnv(
            { LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
            VCS_CHILD_ENV_KEYS
        )
    });
    if (result.error || result.status !== 0) {
        fail(`无法获取基线迁移区间 ${oldHead}..${newHead} 的 Git 变更路径`);
    }
    const tokens = (Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.stdout || '')).split('\0');
    const touched = new Set();
    let idx = 0;
    while (idx < tokens.length) {
        const header = tokens[idx].replace(/^\n+|\n+$/g, '');
        if (!header) {
            idx += 1;
            continue;
        }
        const fields = header.split(/\s+/);
        if (fields.length !== 5 || !fields[0].startsWith(':') || idx + 1 >= tokens.length) {
            fail('基线迁移区间 git log --raw 变更记录格式非法');
        }
        const filePath = tokens[idx + 1];
        if (filePath) touched.add(filePath);
        idx += 2;
    }
    return [...touched].sort();
}

function replan({ outputRoot, publicationId, newPublicationId = null, blogRepo,
    remoteName = 'origin', apply = false, createdAt = null } = {}, dependencies = {}) {
    const loaded = loadPlan({ outputRoot, publicationId });
    const oldPlan = loaded.plan;
    const targetPublicationId = newPublicationId || publicationId;
    if (!UUID_RE.test(String(targetPublicationId || ''))) fail('目标 publicationId 必须是 UUID');
    const inPlace = targetPublicationId === publicationId;
    for (const guardRel of ['activation/intent.json', 'activation/receipt.json', 'commit.json', 'publication.json']) {
        if (fs.existsSync(path.join(loaded.directory, guardRel))) {
            fail(`已进入安装或发布阶段的事务不能刷新基线：${guardRel}`);
        }
    }
    if (!inPlace) {
        const targetDir = path.join(safeRoot(outputRoot, '历史直接发布输出目录', false), targetPublicationId);
        if (fs.existsSync(targetDir)) {
            for (const guardRel of ['activation/intent.json', 'activation/receipt.json', 'commit.json', 'publication.json']) {
                if (fs.existsSync(path.join(targetDir, guardRel))) {
                    fail(`目标发布目录已进入安装或发布阶段，不能作为基线刷新目标：${guardRel}`);
                }
            }
        }
    }
    const opening = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '刷新基线时的博客状态');
    if (opening.remoteName !== oldPlan.blogBaseline.remoteName
        || !liveRemoteIdentityMatches(
            { remoteName: opening.remoteName, remoteIdentitySha256: opening.remoteIdentitySha256 },
            oldPlan.blogBaseline.remoteIdentitySha256,
            opening.remoteName
        )) {
        fail('刷新基线拒绝远端仓库身份已漂移的博客状态');
    }
    const oldHead = oldPlan.blogBaseline.head;
    const newHead = opening.head;
    if (inPlace && oldHead === newHead && stableHash(opening) === oldPlan.blogBaselineSha256) {
        return {
            status: 'up-to-date',
            rebased: false,
            publicationId,
            oldBaseHead: oldHead,
            newBaseHead: newHead,
            plan: oldPlan
        };
    }
    if (oldHead !== newHead) {
        const isAncestor = typeof dependencies.isAncestor === 'function'
            ? dependencies.isAncestor(blogRepo, oldHead, newHead)
            : (childProcess.spawnSync('git', ['-C', blogRepo, 'merge-base', '--is-ancestor', oldHead, newHead], {
                encoding: 'utf8',
                timeout: 30000,
                env: buildChildProcessEnv(
                    { LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
                    VCS_CHILD_ENV_KEYS
                )
            }).status === 0);
        if (!isAncestor) {
            fail(`基线刷新拒绝：旧基线 ${oldHead} 不是当前 main HEAD ${newHead} 的祖先提交`);
        }
    }
    const rawChanged = oldHead === newHead
        ? []
        : (dependencies.changedPathsBetween || changedPathsBetweenCommits)(blogRepo, oldHead, newHead);
    if (!Array.isArray(rawChanged)) fail('基线迁移区间变更路径清单无效');
    const changedPaths = [...new Set(rawChanged.map(item => String(item)))].sort();
    const protectedPaths = new Set([
        ...oldPlan.files.map(record => record.path),
        ...oldPlan.retainedPages.map(retained => retained.path)
    ]);
    const overlappingPaths = changedPaths.filter(filePath => protectedPaths.has(filePath));
    if (overlappingPaths.length > 0) {
        fail(`基线刷新拒绝：新提交修改了与本发布计划重叠的路径：${overlappingPaths.slice(0, 10).join(', ')}`);
    }
    const gitBlob = createBaselineBlobReader(
        blogRepo,
        newHead,
        [...oldPlan.files.map(record => record.path), ...oldPlan.retainedPages.map(retained => retained.path)],
        dependencies
    );
    const readWorktree = dependencies.worktreeSha || worktreeSha;
    for (const record of oldPlan.files) {
        const blob = gitBlob(record.path);
        const currentBaseSha = blob === null ? null : sha256(blob);
        if (currentBaseSha !== record.baselineSha256) {
            fail(`基线刷新核验失败：新基线中目标文件字节已变化：${record.path}`);
        }
        if (readWorktree(blogRepo, record.path) !== currentBaseSha) {
            fail(`基线刷新核验失败：工作区文件与新 baseHead 不一致：${record.path}`);
        }
    }
    const source = dependencies.sourceBytes || ((item, roots) => readRegular(artifactSourcePath(item, roots)).bytes);
    const projected = oldPlan.authorityProof?.geometryView
        ? require('./historical-geometry-view').rebuild(oldPlan).bytes : null;
    verifyReplacedAttachments({ records: oldPlan.files, gitBlob, blogRepo, head: newHead,
        readSource: r => projected?.get(r.path) || source(r, oldPlan.roots) });
    for (const retained of oldPlan.retainedPages) {
        const blob = gitBlob(retained.path);
        const currentBaseSha = blob === null ? null : sha256(blob);
        if (currentBaseSha !== retained.baselineSha256 || readWorktree(blogRepo, retained.path) !== retained.baselineSha256) {
            fail(`基线刷新核验失败：保留页面在新基线中已变化：${retained.path}`);
        }
    }
    const closing = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '完成基线刷新时的博客状态');
    if (stableHash(closing) !== stableHash(opening)) fail('基线刷新期间博客状态已变化');
    const body = clone(oldPlan);
    delete body.planSha256;
    body.publicationId = targetPublicationId;
    if (createdAt !== null) {
        if (!iso(createdAt)) fail('基线刷新指定的创建时间无效');
        body.createdAt = createdAt;
    }
    body.blogBaseline = opening;
    body.blogBaselineSha256 = stableHash(opening);
    const rebasedPlan = validatePlan(seal(body, 'planSha256'), targetPublicationId);
    const rebasedAt = dependencies.now?.() || new Date().toISOString();
    if (!iso(rebasedAt)) fail('基线刷新时间无效');
    const rebaseReceipt = seal({
        contract: BASELINE_REBASE_CONTRACT,
        version: 1,
        sourcePublicationId: publicationId,
        targetPublicationId,
        oldPlanSha256: oldPlan.planSha256,
        newPlanSha256: rebasedPlan.planSha256,
        oldBaseHead: oldHead,
        newBaseHead: newHead,
        changedPathsCount: changedPaths.length,
        changedPathsSha256: stableHash(changedPaths),
        overlappingPaths: [],
        rebasedAt
    }, 'rebaseSha256');
    if (!apply) {
        return {
            status: 'dry-run',
            rebased: true,
            publicationId: targetPublicationId,
            oldBaseHead: oldHead,
            newBaseHead: newHead,
            oldPlanSha256: oldPlan.planSha256,
            newPlanSha256: rebasedPlan.planSha256,
            changedPathsCount: changedPaths.length,
            overlappingPaths: [],
            plan: rebasedPlan,
            rebaseReceipt
        };
    }
    if (!inPlace) {
        const written = writePlan({ outputRoot, plan: rebasedPlan });
        const receiptPath = path.join(written.directory, 'baseline-rebase.json');
        if (!fs.existsSync(receiptPath)) writeExact(receiptPath, prettyBytes(rebaseReceipt));
        else if (!readRegular(receiptPath).bytes.equals(prettyBytes(rebaseReceipt))) {
            fail('目标发布目录已存在内容不同的基线刷新凭证');
        }
        return {
            status: 'replanned',
            rebased: true,
            publicationId: targetPublicationId,
            directory: written.directory,
            filename: written.filename,
            oldBaseHead: oldHead,
            newBaseHead: newHead,
            oldPlanSha256: oldPlan.planSha256,
            newPlanSha256: rebasedPlan.planSha256,
            changedPathsCount: changedPaths.length,
            plan: rebasedPlan,
            rebaseReceipt,
            rebaseReceiptPath: receiptPath
        };
    }
    const archiveDir = safeRoot(path.join(loaded.directory, 'rebased-plans', oldPlan.planSha256), '历史基线归档目录', true);
    const archiveIfPresent = (sourcePath, archiveName) => {
        if (!fs.existsSync(sourcePath)) return false;
        const archiveTarget = path.join(archiveDir, archiveName);
        const bytes = readRegular(sourcePath).bytes;
        if (!fs.existsSync(archiveTarget)) writeExact(archiveTarget, bytes);
        else if (!readRegular(archiveTarget).bytes.equals(bytes)) fail(`历史基线归档冲突：${archiveName}`);
        return true;
    };
    archiveIfPresent(path.join(loaded.directory, 'plan.json'), 'plan.json');
    const genDir = generationDirectory(loaded.directory);
    const hadGenIntent = archiveIfPresent(path.join(genDir, 'intent.json'), 'generation-intent.json');
    const hadGenManifest = archiveIfPresent(path.join(genDir, 'manifest.json'), 'generation-manifest.json');
    const hadReview = archiveIfPresent(path.join(loaded.directory, 'review.json'), 'review.json');
    archiveIfPresent(path.join(loaded.directory, 'semantic-review-request.json'), 'semantic-review-request.json');
    archiveIfPresent(path.join(loaded.directory, 'semantic-review.json'), 'semantic-review.json');
    archiveIfPresent(path.join(loaded.directory, 'semantic-review-cache-proofs.json'), 'semantic-review-cache-proofs.json');
    const receiptPath = path.join(loaded.directory, 'rebased-plans', `rebase-${oldPlan.planSha256.slice(0, 12)}-to-${rebasedPlan.planSha256.slice(0, 12)}.json`);
    if (!fs.existsSync(receiptPath)) writeExact(receiptPath, prettyBytes(rebaseReceipt));
    atomicReplace(path.join(loaded.directory, 'plan.json'), prettyBytes(rebasedPlan));
    // 清理已归档的旧基线生成清单与审查外层凭证，完整保留 generation/bundle、本地检查点及共享审查缓存。
    if (hadGenIntent) fs.unlinkSync(path.join(genDir, 'intent.json'));
    if (hadGenManifest) fs.unlinkSync(path.join(genDir, 'manifest.json'));
    if (hadReview) fs.unlinkSync(path.join(loaded.directory, 'review.json'));
    return {
        status: 'replanned',
        rebased: true,
        publicationId,
        directory: loaded.directory,
        filename: path.join(loaded.directory, 'plan.json'),
        oldBaseHead: oldHead,
        newBaseHead: newHead,
        oldPlanSha256: oldPlan.planSha256,
        newPlanSha256: rebasedPlan.planSha256,
        changedPathsCount: changedPaths.length,
        plan: rebasedPlan,
        rebaseReceipt,
        rebaseReceiptPath: receiptPath
    };
}
function assertAuthorityCurrent(loadedPlan, authorityOptions, blogRepo, dependencies = {}) {
    const current = publicationAuthority(authorityOptions, loadedPlan.plan.publicationId, dependencies);
    const plan = loadedPlan.plan;
    if (stableHash(current.proof) !== stableHash(plan.authorityProof)) fail('各生成来源的证明与已保存的发布计划不同');
    const head = plan.blogBaseline.head;
    const gitBlob = createBaselineBlobReader(blogRepo, head, current.artifacts.map(r => r.path), dependencies);
    const rebuilt = recordsAgainstBaseline({ authority: current, blogRepo, head, gitBlob, dependencies });
    if (stableHash(rebuilt) !== stableHash(plan.files)) {
        fail('各生成来源的证明与已保存的发布计划不同');
    }
    return current;
}
function generationDirectory(directory) { return path.join(directory, 'generation'); }
function deriveGenerationReviewMetadata(record, bytes = null, reviewContext = null) {
    const producers = Array.isArray(record?.producers) ? record.producers : [];
    const stageProducer = producers.find(p => p?.kind === 'direct-page-staging' && typeof p.paperId === 'string' && p.paperId.trim());
    const aggProducer = producers.find(p => p?.kind === 'direct-aggregate');
    let aggregatePaperId = null;
    if (aggProducer && typeof aggProducer.key === 'string' && aggProducer.key.trim()) {
        const aggKey = aggProducer.key.trim();
        if (aggProducer.scope === 'daily' && /^\d{4}-\d{2}-\d{2}$/.test(aggKey)) {
            aggregatePaperId = `index:${aggKey}`;
        } else if (aggProducer.scope === 'conference' && /^[a-z0-9][a-z0-9-]*$/i.test(aggKey)) {
            aggregatePaperId = `index:conference:${aggKey}`;
        } else if (aggProducer.scope === 'conference-task' && /^[a-z0-9][a-z0-9-]*$/i.test(aggKey)) {
            aggregatePaperId = `index:conference-task:${aggKey}`;
        }
    }
    const paperId = (typeof record?.paperId === 'string' && record.paperId.trim())
        ? record.paperId.trim()
        : (stageProducer
            ? stageProducer.paperId.trim()
            : aggregatePaperId);
    let sourceFigureNote = typeof record?.sourceFigureNote === 'string' && record.sourceFigureNote.trim()
        ? record.sourceFigureNote.trim()
        : null;
    const markdownText = bytes && String(record?.path || '').endsWith('.md')
        ? Buffer.from(bytes).toString('utf8')
        : null;
    let paper = record?.paper && typeof record.paper === 'object' && !Array.isArray(record.paper)
        ? clone(record.paper)
        : (reviewContext?.paper && typeof reviewContext.paper === 'object' && !Array.isArray(reviewContext.paper)
            ? clone(reviewContext.paper)
            : null);
    if (!paper && paperId && !paperId.startsWith('index:') && (record?.publicationSource || stageProducer?.sourceVersion || stageProducer?.sourceManifestSha256)) {
        paper = buildSanitizedReviewPaper({
            paperId,
            manifest: {
                source: {
                    ...(stageProducer?.sourceManifestSha256 ? { sourceManifestSha256: stageProducer.sourceManifestSha256 } : {})
                }
            },
            publicationSource: record?.publicationSource || null,
            markdown: markdownText
        });
    } else if (paper && record?.publicationSource && !paper.publicationSourceProof) {
        const extractedProof = extractPublicationSourceMetadataProof(record.publicationSource);
        if (extractedProof) {
            paper.publicationSourceProof = extractedProof;
            for (const field of ['comment', 'journalRef', 'doi', 'venueBadge']) {
                if (!paper[field] && typeof extractedProof[field] === 'string' && extractedProof[field]) {
                    paper[field] = extractedProof[field];
                }
            }
        }
    }
    const rawContexts = record?.publicationFigureContexts
        && typeof record.publicationFigureContexts === 'object'
        && !Array.isArray(record.publicationFigureContexts)
        ? clone(record.publicationFigureContexts)
        : (reviewContext?.publicationFigureContexts
            && typeof reviewContext.publicationFigureContexts === 'object'
            && !Array.isArray(reviewContext.publicationFigureContexts)
            ? clone(reviewContext.publicationFigureContexts)
            : null);
    let publicationFigureContexts = rawContexts;
    if (!publicationFigureContexts && paperId?.startsWith('conference:') && Array.isArray(paper?.apiReaderFigures)) {
        publicationFigureContexts = buildConferencePublicationFigureContexts({
            paperId,
            markdown: markdownText,
            figures: paper.apiReaderFigures,
            assets: reviewContext?.assets || null,
            originalPdfSha256: paper.pdfSha256 || null
        });
    }
    if (!sourceFigureNote && markdownText) {
        if (/!\[[^\]]*\]\([^)]+\)/.test(markdownText)) {
            const isConference = String(paperId || '').startsWith('conference:')
                || String(paperId || '').startsWith('index:conference')
                || /paper_digest_conference_structure:|paper_digest_conference_id:/.test(markdownText);
            sourceFigureNote = isConference
                ? '来源图注说明：正文中的插图源自会议论文封存 PDF 页面或结构化附图，请结合原图实际内容与正文图注语义逐项核对，避免把 DOM 顺序号与印刷 Figure 编号混淆。'
                : '来源图注说明：正文中的插图源自封存论文原图，请结合原图实际内容与正文图注语义核对，区分送审图片序号与论文印刷 Figure 编号。';
        }
    }
    return {
        ...(paperId ? { paperId } : {}),
        ...(sourceFigureNote ? { sourceFigureNote } : {}),
        ...(paper ? { paper } : {}),
        ...(publicationFigureContexts ? { publicationFigureContexts } : {})
    };
}
function generate({ outputRoot, publicationId, authorityOptions, blogRepo, remoteName = 'origin', apply = false } = {}, dependencies = {}) {
    const loaded = loadPlan({ outputRoot, publicationId }); const authority = assertAuthorityCurrent(loaded, authorityOptions, blogRepo, dependencies);
    const state = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '开始生成时的博客状态');
    const sourceBytesReader = (item, roots) => authority.geometryBytes?.get(item.path)
        || (dependencies.sourceBytes || ((file, locations) => readRegular(artifactSourcePath(file, locations)).bytes))(item, roots);
    validatePublishedTagCatalogs(blogRepo, authority.artifacts,
        artifact => sourceBytesReader(artifact, authority.roots), dependencies);
    if (stableHash(state) !== loaded.plan.blogBaselineSha256) fail('博客状态与发布计划的基线不同');
    const artifactByPath = new Map(authority.artifacts.map(item => [item.path, item]));
    const reviewContexts = authority.reviewContexts;
    const lookupReviewContext = filePath => (reviewContexts instanceof Map
        ? reviewContexts.get(filePath)
        : (reviewContexts && typeof reviewContexts === 'object' ? reviewContexts[filePath] : null)) || null;
    const files = loaded.plan.files.map(record => {
        const artifact = artifactByPath.get(record.path);
        let bytes = null;
        if (artifact && record.path.endsWith('.md')) {
            bytes = sourceBytesReader(artifact, authority.roots);
        }
        return {
            path: record.path,
            operation: record.operation,
            baselineSha256: record.baselineSha256,
            sha256: record.sha256,
            ...deriveGenerationReviewMetadata(record, bytes, lookupReviewContext(record.path))
        };
    });
    const originalIntentPath = path.join(generationDirectory(loaded.directory), 'intent.json');
    const { intentHeader, resultHeader } = preparedHeaders(originalIntentPath,
        GENERATION_INTENT_CONTRACT, GENERATION_CONTRACT, 'original-verified-generation', loaded.plan.schemaFingerprint === undefined);
    const body = { ...resultHeader, publicationId, planSha256: loaded.plan.planSha256,
        planFileSha256: loaded.fileSha256, authorityProofSha256: loaded.plan.authorityProofSha256,
        baseHead: state.head, remoteName: state.remoteName, remoteIdentitySha256: state.remoteIdentitySha256,
        remoteMainOid: state.remoteOid, files, fileSetSha256: stableHash(files), exactDeltaSha256: loaded.plan.exactDeltaSha256 };
    const manifest = seal(body, 'generationSha256');
    if (!apply) return { status: 'dry-run', manifest };
    const root = safeRoot(generationDirectory(loaded.directory), '生成目录', true);
    const intent = seal({ ...intentHeader, publicationId,
        planSha256: loaded.plan.planSha256, generationSha256: manifest.generationSha256,
        fileSetSha256: manifest.fileSetSha256 }, 'intentSha256');
    const intentPath = path.join(root, 'intent.json');
    if (!fs.existsSync(intentPath)) writeExact(intentPath, prettyBytes(intent));
    else if (!readRegular(intentPath).bytes.equals(prettyBytes(intent))) fail('准备生成文件的记录已变化');
    for (const record of loaded.plan.files) {
        const artifact = artifactByPath.get(record.path);
        if (!artifact) fail(`待生成文件缺少来源记录：${record.path}`);
        const bytes = sourceBytesReader(artifact, authority.roots);
        if (sha256(bytes) !== record.sha256) fail(`待生成文件的来源内容已变化：${record.path}`);
        const target = inside(root, path.posix.join('bundle', record.path), '生成文件集合');
        if (!fs.existsSync(target)) writeExact(target, bytes);
        else if (!readRegular(target).bytes.equals(Buffer.from(bytes))) fail(`生成目录中已存在内容不同的同名文件：${record.path}`);
    }
    const closing = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '完成生成时的博客状态');
    if (stableHash(closing) !== stableHash(state)) fail('在独立目录生成文件期间博客状态已变化');
    for (const record of loaded.plan.files) if (readRegular(inside(root, path.posix.join('bundle', record.path), '生成文件集合')).sha256 !== record.sha256) fail(`生成文件的 SHA 检查失败：${record.path}`);
    const manifestPath = path.join(root, 'manifest.json');
    if (!fs.existsSync(manifestPath)) writeExact(manifestPath, prettyBytes(manifest));
    else if (!readRegular(manifestPath).bytes.equals(prettyBytes(manifest))) fail('已存在内容不同的生成清单');
    return { status: 'generated', manifest, manifestPath };
}
function loadGeneration(loadedPlan, { forPublication = false } = {}) {
    const root = safeRoot(generationDirectory(loadedPlan.directory), '生成目录');
    const loaded = strictJsonFile(path.join(root, 'manifest.json'), '生成清单'); const value = loaded.value;
    const body = clone(value); delete body.generationSha256;
    const expectedFiles = loadedPlan.plan.files.map(({ path: filePath, operation, baselineSha256, sha256: fileSha }) =>
        ({ path: filePath, operation, baselineSha256, sha256: fileSha }));
    if (forPublication && (loadedPlan.plan.authorityProof?.geometryView
        || loadedPlan.plan.files.some(f => f.source?.kind === 'historical-pdf-publication-view' || f.source?.geometryTargetSha256))) {
        require('./historical-geometry-view').recheck(loadedPlan.plan, name =>
            readRegular(inside(root, path.posix.join('bundle', name), '历史原页复核')).bytes);
    }
    const allowedManifestFileKeys = new Set(['path', 'operation', 'baselineSha256', 'sha256',
        'paperId', 'sourceFigureNote', 'paper', 'publicationFigureContexts']);
    const actualCoreFiles = Array.isArray(value.files)
        ? value.files.map(entry => {
            const isPlainObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
            if (!isPlainObj(entry) || Object.keys(entry).some(key => !allowedManifestFileKeys.has(key))) return null;
            if (entry.paperId !== undefined && (typeof entry.paperId !== 'string' || !entry.paperId.trim())) return null;
            if (entry.sourceFigureNote !== undefined && (typeof entry.sourceFigureNote !== 'string' || !entry.sourceFigureNote.trim())) return null;
            if (entry.paper !== undefined && !isPlainObj(entry.paper)) return null;
            if (entry.publicationFigureContexts !== undefined && !isPlainObj(entry.publicationFigureContexts)) return null;
            return { path: entry.path, operation: entry.operation, baselineSha256: entry.baselineSha256, sha256: entry.sha256 };
        })
        : null;
    if (!protocols.hasValidHeader(value, GENERATION_CONTRACT) || value.publicationId !== loadedPlan.plan.publicationId
        || value.planSha256 !== loadedPlan.plan.planSha256 || value.planFileSha256 !== loadedPlan.fileSha256
        || value.generationSha256 !== stableHash(body) || value.fileSetSha256 !== stableHash(value.files)
        || !Array.isArray(value.files) || actualCoreFiles.some(entry => entry === null)
        || stableHash(actualCoreFiles) !== stableHash(expectedFiles)
        || value.authorityProofSha256 !== loadedPlan.plan.authorityProofSha256
        || value.baseHead !== loadedPlan.plan.blogBaseline.head
        || value.remoteName !== loadedPlan.plan.blogBaseline.remoteName
        || value.remoteIdentitySha256 !== loadedPlan.plan.blogBaseline.remoteIdentitySha256
        || value.remoteMainOid !== loadedPlan.plan.blogBaseline.remoteOid
        || value.exactDeltaSha256 !== loadedPlan.plan.exactDeltaSha256) fail('生成清单的字段或 SHA 已变化');
    for (const record of value.files) {
        const file = readRegular(inside(root, path.posix.join('bundle', record.path), '生成文件集合'));
        if (file.sha256 !== record.sha256) fail(`生成目录中的文件内容已变化：${record.path}`);
        if (forPublication && record.path.endsWith('.md')) {
            corrections.checkArticleChanges(record.path, file.bytes.toString('utf8'));
        }
    }
    return { root, manifest: value, fileSha256: loaded.fileSha256 };
}

function checkCorrectionState(generation) {
    require('../historical-review-reuse').verifyInstalled(generation, require('../config'));
    const root = require('../config').FILES.historicalDirectRewriteExecutionDir;
    const loaded = loadPlan({outputRoot:path.dirname(path.dirname(generation.root)),publicationId:generation.manifest.publicationId});
    const guard = require('./historical-review-obligation');
    for(const stage of loaded.plan.authorityProof.stages || []) {
        const state=guard.marker(root,stage.runId)?.value;
        if (!state) continue;
        guard.requireCurrent(root,stage.runId,stage.paperId,state.acceptedFileSha256);
        const artifact=loaded.plan.files.find(f=>f.source?.kind==='direct-page-staging'
            && f.producers?.some(p=>p.runId===stage.runId&&p.paperId===stage.paperId));
        if (!artifact) fail('历史拒稿父页面缺失');
        const record=strictJsonFile(inside(loaded.plan.roots.stagingRoot,
            path.posix.join(artifact.source.directory,'staging-input.json'),'历史拒稿来源'),'历史拒稿输入');
        if (record.value.stagingBindingSha256!==stage.stagingBindingSha256
            || record.value.analysisArtifact.analysisFileSha256!==state.acceptedFileSha256) fail('历史拒稿来源已失效');
    }
    corrections.checkSourceRejections({
        directory: path.resolve(require('../config').FILES.conferencePublicationDir, 'page-review-failures'),
        files: generation.manifest.files, stableHash,
        readFailure: filename => strictJsonFile(filename, '会议来源拒稿').value,
        readPage: record => {
            const data = readRegular(inside(generation.root, path.posix.join('bundle', record.path), '纠错复核页面'));
            if (data.sha256 !== record.sha256) fail('复核期间页面漂移');
            return data.bytes.toString('utf8');
        }
    });
}

function reviewProtocolImplementationFiles() {
    const root = path.resolve(__dirname, '../..');
    // These are entry points, not a flat dependency allowlist. Shared validators,
    // Python imports and local workers must enter new review fingerprints too.
    return require('./workflow-implementation-files.js').collectWorkflowImplementationFiles({
        root, entryFiles: ['scripts/lib/historical-direct-publication.js',
            'scripts/lib/historical-direct-aggregate.js', 'scripts/lib/page-tag-metadata.js',
            'scripts/lib/tag-rules.js', 'package-lock.json',
            'scripts/lib/fresh-arxiv-rewrite-source.js', 'scripts/lib/historical-direct-rewrite-runner.js',
            'scripts/lib/historical-direct-page-staging.js',
            'scripts/lib/historical-arxiv-publication-metadata.js', 'scripts/lib/arxiv-metadata-source.js',
            'scripts/historical-direct-review.py', 'scripts/tag_catalog_publication.py',
            'scripts/tag_presentation.py', 'scripts/publish-to-blog.py']
    }).map(relative => path.join(root, relative));
}
function reviewProtocolFingerprint(dependencies = {}) {
    const files = reviewProtocolImplementationFiles();
    const root = path.resolve(__dirname, '../..');
    const code = files.map(filename => ({ filename: path.relative(root, filename).split(path.sep).join('/'),
        sha256: sha256(fs.readFileSync(filename)) }));
    return stableHash({ ...currentHeader(REVIEW_CONTRACT), code,
        semanticReview: semanticReviewProtocol(),
        hugo: String(dependencies.hugoVersion || defaultHugoVersion()) });
}
function semanticReviewProtocol() {
    const root = path.resolve(__dirname, '../..');
    const promptImplementation = path.resolve(__dirname, '../publish-to-blog.py');
    // Unit-level failure recovery compares this protocol, not the outer batch
    // fingerprint. Bind the same real shared review leaves before new requests.
    const implementationFiles = require('./workflow-implementation-files.js').collectWorkflowImplementationFiles({
        root, entryFiles: ['scripts/historical-direct-review.py', 'scripts/publish-to-blog.py']
    });
    const implementationSha256 = stableHash(implementationFiles.map(filename => ({ filename,
        sha256: sha256(fs.readFileSync(path.join(root, filename))) })));
    const format = protocols.declaredSchema(SEMANTIC_PROTOCOL, SEMANTIC_PROTOCOL);
    const body = { ...currentHeader(SEMANTIC_PROTOCOL),
        model: String(process.env.PAPER_ANALYZER_MODEL || ''),
        secondaryModel: String(process.env.PAPER_ANALYZER_SECONDARY_MODEL || ''),
        endpointSha256: sha256(Buffer.from(String(process.env.PAPER_ANALYZER_ENDPOINT || ''))),
        implementationSha256,
        promptSha256: sha256(fs.readFileSync(promptImplementation)),
        textReview: format.textReview,
        imageReview: format.imageReview,
        budgets: {
            chunkChars: Math.min(24000, Math.max(4000, Number.parseInt(process.env.PD_BLOG_REVIEW_CHUNK_CHARS || '20000', 10) || 20000)),
            maxTokens: Math.min(32000, Math.max(1000, Number.parseInt(process.env.PD_BLOG_REVIEW_MAX_TOKENS || '4000', 10) || 4000)),
            timeoutSeconds: Math.min(600, Math.max(30, Number.parseInt(process.env.PD_BLOG_REVIEW_TIMEOUT || '120', 10) || 120)),
            maxRetries: 5, temperature: 0.1, imageMaxBytes: 8 * 1024 * 1024,
            pageConcurrency: historicalReviewConcurrency()
        } };
    return { ...body, protocolSha256: stableHash(body) };
}
function defaultHugoVersion() {
    const result = childProcess.spawnSync('hugo', ['version'], {
        encoding: 'utf8', timeout: 30_000, env: buildChildProcessEnv({ LANG: 'C', LC_ALL: 'C' })
    });
    if (result.error || result.status !== 0) fail('Hugo 程序无法运行');
    return result.stdout.trim();
}
function stripCodeForDeterministicScan(markdown) {
    let text = String(markdown || '');
    text = text.replace(/```[\s\S]*?```/g, match => match.replace(/[^\n]/g, ' '));
    text = text.replace(/~~~[\s\S]*?~~~/g, match => match.replace(/[^\n]/g, ' '));
    text = text.replace(/`[^`\n]+`/g, match => ' '.repeat(match.length));
    return text;
}

function deterministicPublishMarkdownIssues(markdown) {
    const text = String(markdown || '');
    const issues = [];
    // 1. UTF-8 乱码字符（U+FFFD）
    if (text.includes('\ufffd')) {
        issues.push('包含 UTF-8 乱码字符 (U+FFFD)');
    }
    // 2. 内部评分证据锚点泄漏（[A_...] / [SCORING_SOURCE_...]）
    const anchorMatches = text.match(/\[(?:A|SCORING_SOURCE)_[A-Z0-9_/-]+\]/g);
    if (anchorMatches && anchorMatches.length > 0) {
        issues.push(`包含 ${anchorMatches.length} 个未清理的内部评分证据锚点`);
    }
    // 3. 完全重复的长正文段落（与 publish-to-blog.py#review_and_fix_post 保护边界一致）
    const fmMatch = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
    const body = fmMatch ? text.slice(fmMatch[0].length) : text;
    const paragraphs = body.split(/\n{2,}/);
    const seenProse = new Set();
    let duplicateParagraphs = 0;
    for (const block of paragraphs) {
        const normalized = block.replace(/\s+/g, ' ').trim();
        const isProtected = normalized.length < 80
            || /^(?:---|#|\||-|\*|>|```|~~~|!\[|评分：)/.test(normalized)
            || block.includes('\n|')
            || /!\[[^\]]*\]\([^)]+\)/.test(block);
        if (isProtected) continue;
        const fp = normalized.normalize('NFKC').toLowerCase();
        if (seenProse.has(fp)) duplicateParagraphs += 1;
        else seenProse.add(fp);
    }
    if (duplicateParagraphs > 0) {
        issues.push(`包含 ${duplicateParagraphs} 个完全重复的长正文段落`);
    }
    // 4. 未转义的裸 HTML 样式标签与 HTML-like 标签（跳过代码块与行内代码）
    const scannableBody = stripCodeForDeterministicScan(body);
    if (/<(b|i|u)(?:\s+[^>\n]*)?>([^\n]*?)<\/\1>/i.test(scannableBody)) {
        issues.push('包含未转义的裸 HTML 样式标签 (<b>/<i>/<u>)');
    }
    if (/(?<![a-zA-Z0-9`])<(\/?)(?:[SE]|task|perception|comprehension|reasoning|agent|action|state|observation|reward|goal|intent|belief|plan|policy|environment|module|component|feature|input|output|label|class|category|type|mode|phase|stage|step|layer|block|unit|node|edge|graph|tree|path|loop|branch|condition|constraint|rule|fact|evidence|proof|hypothesis|assumption|premise|conclusion|result|finding|insight|implication|contribution|limitation|direction|extension|variant|version|update|fix|issue|error|warning|notice|info|trace|log|record|entry|item|element|object|subject|target|source|reference|cite|quote|note|comment|remark|annotation|caption|title|heading|paragraph|sentence|phrase|word|token|char|symbol|sign|mark|tag|badge|identifier|id|key|code)(?![a-zA-Z0-9`])>/i.test(scannableBody)) {
        issues.push('包含未转义的 HTML-like 标签');
    }
    // 5. 未转换的裸 $...$ / $$...$$ LaTeX 分隔符（排除 URL、货币金额与代码）
    const withoutUrls = scannableBody.replace(/https?:\/\/[^\s)>\]]+/gi, ' ');
    const hasBlockDollar = /(^|\n)[ \t]*\$\$[^\n]*\$\$[ \t]*(?=\n|$)/.test(withoutUrls)
        || /(^|\n)[ \t]*\$\$[ \t]*\n[\s\S]+?\n[ \t]*\$\$[ \t]*(?=\n|$)/.test(withoutUrls);
    const hasInlineLatexDollar = /(?:^|[^\\$])\$(?!\s)(?!\d+(?:[.,]\d+)?(?:\s*[kKmMbB%]|\b))([^$\n]*?(?:\\[A-Za-z]+|[_^]\{?[A-Za-z0-9]+\}?|[=<>+\-*/][^$\n]*[A-Za-z]|[A-Za-z][^$\n]*[=<>])[^$\n]*?)(?<!\s)\$(?!\$)/.test(withoutUrls);
    if (hasBlockDollar || hasInlineLatexDollar) {
        issues.push('包含未转换为 \\(...\\)/\\[...\\] 的裸 $ LaTeX 公式');
    }
    // 6. Markdown 表格列数对齐检查（跳过代码块）
    const lines = scannableBody.split(/\r?\n/);
    const splitRow = line => {
        const trimmed = line.trim();
        const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
        return inner.split(/(?<!\\)\|/);
    };
    const isSeparatorRow = line => {
        const trimmed = line.trim();
        if (!trimmed.includes('|')) return false;
        const cells = splitRow(trimmed);
        return cells.length >= 2 && cells.every(cell => /^\s*:?-{3,}:?\s*$/.test(cell));
    };
    for (let idx = 0; idx < lines.length - 1; idx += 1) {
        if (!lines[idx].trim().startsWith('|') || !isSeparatorRow(lines[idx + 1])) continue;
        const expectedCols = splitRow(lines[idx + 1]).length;
        const headerCols = splitRow(lines[idx]).length;
        if (headerCols !== expectedCols) {
            issues.push(`Markdown 表格表头列数不对齐（第 ${idx + 1} 行：${headerCols} vs ${expectedCols}）`);
            break;
        }
        let cursor = idx + 2;
        let badRow = false;
        while (cursor < lines.length && lines[cursor].trim().startsWith('|')) {
            const rowCols = splitRow(lines[cursor]).length;
            if (rowCols !== expectedCols) {
                issues.push(`Markdown 表格数据行列数不对齐（第 ${cursor + 1} 行：${rowCols} vs ${expectedCols}）`);
                badRow = true;
                break;
            }
            cursor += 1;
        }
        if (badRow) break;
        idx = cursor - 1;
    }
    return issues;
}

function runAuthoritativeMarkdownGateBatch(files, options = {}) {
    if (!Array.isArray(files) || files.length === 0) return [];
    const scriptsDir = path.resolve(__dirname, '..');
    const pythonRuntime = path.join(scriptsDir, 'python-runtime.sh');
    const gateScript = path.join(scriptsDir, 'markdown_hugo_gate.py');
    const spawnSyncImpl = options.spawnSyncImpl || childProcess.spawnSync;
    const env = buildChildProcessEnv({}, [
        ...VCS_CHILD_ENV_KEYS,
        'PD_PYTHON_RUNTIME_VERIFIED_BIN'
    ]);
    const payload = JSON.stringify({
        files: files.map(item => ({
            path: String(item.path || ''),
            content: typeof item.content === 'string'
                ? item.content
                : new TextDecoder('utf-8', { fatal: true }).decode(item.bytes)
        }))
    });
    const result = spawnSyncImpl('bash', [pythonRuntime, gateScript, '--batch-json'], {
        input: payload,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: Number.isInteger(options.timeout) && options.timeout > 0 ? options.timeout : 120000,
        env
    });
    if (!result || result.error || result.status !== 0) {
        const detail = (result?.stderr || result?.error?.message || `exit ${result?.status}`).trim();
        fail(`权威 Markdown 门禁批量执行失败：${detail.slice(0, 400)}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(String(result.stdout || '').trim());
    } catch (error) {
        fail(`权威 Markdown 门禁输出无法解析为 JSON：${error.message}`);
    }
    if (!parsed || !Array.isArray(parsed.results) || parsed.results.length !== files.length) {
        fail('权威 Markdown 门禁返回结果数量与输入不匹配');
    }
    return parsed.results;
}

function deterministicReview(record, bytes) {
    if (sha256(bytes) !== record.sha256) fail(`待审查文件的内容已变化：${record.path}`);
    if (record.path.endsWith('.md')) {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (!text.startsWith('---\n') || !/\npaper_digest_pipeline_owned:\s*true\s*\n/.test(text)
            || !/\npaper_digest_page_type:\s*(?:paper|index)\s*\n/.test(text)
            || !hasPageTagMetadata(bytes)
            || /\ndraft:\s*true\s*\n/.test(text)) fail(`历史 Markdown 页面的固定格式检查失败：${record.path}`);
        const mdIssues = deterministicPublishMarkdownIssues(text);
        if (mdIssues.length > 0) {
            fail(`历史 Markdown 页面确定性发布检查失败（${record.path}）：${mdIssues.join('；')}`);
        }
        const scannableText = stripCodeForDeterministicScan(text);
        for (const match of scannableText.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
            const target = match[1].trim();
            if (!target.startsWith('/') && !target.startsWith('https://') && !target.startsWith('#')) {
                fail(`历史 Markdown 页面含不安全或非规范链接：${record.path}`);
            }
        }
        const producers = Array.isArray(record.producers) ? record.producers : [];
        const directProducers = producers.filter(producer => producer?.kind === 'direct-page-staging');
        let reviewedSourceVersionIdentitySha256 = null;
        for (const producer of directProducers) {
            const versionFields = ['sourceVersion', 'sourceVersionIdentitySha256', 'sourceManifestSha256'];
            const present = versionFields.filter(field => Object.hasOwn(producer, field));
            if (present.length && present.length !== versionFields.length) {
                fail(`历史版本页面的生成来源证明不完整：${record.path}`);
            }
        }
        const versioned = directProducers.filter(producer => Object.hasOwn(producer, 'sourceVersion'));
        if (versioned.length > 1) fail(`多个历史版本生成来源同时声明同一页面：${record.path}`);
        if (versioned.length === 1) {
            const producer = versioned[0]; let sourceVersion;
            try {
                sourceVersion = freshArxivSourceApi.normalizeHistoricalVersionIdentity(
                    producer.sourceVersion, producer.sourceVersion.canonicalArxivId);
            } catch (error) {
                fail(`历史版本页面的生成来源证明无效：${record.path}：${error.message}`);
            }
            if (producer.paperId !== `arxiv:${sourceVersion.canonicalArxivId}`
                || producer.sourceVersionIdentitySha256 !== sourceVersion.identitySha256
                || !SHA_RE.test(String(producer.sourceManifestSha256 || ''))) {
                fail(`历史版本页面的生成来源身份已变化：${record.path}`);
            }
            const expected = directPageStagingApi.arxivHistoricalVersionPageDisclosure({
                paperId: producer.paperId,
                route: { kind: 'arxiv-fresh-fetch', arxivId: sourceVersion.canonicalArxivId }
            }, { sourceVersion, sourceId: sourceVersion.selectedSourceId,
                sourceManifestSha256: producer.sourceManifestSha256 });
            const occurrences = text.split(HISTORICAL_VERSION_NOTICE_MARKER).length - 1;
            if (occurrences !== 1 || !directPageStagingApi.hasExactTopDisclosure(text, expected)) {
                fail(`历史版本页面顶部的指定来源说明缺失、重复或位置不符：${record.path}`);
            }
            reviewedSourceVersionIdentitySha256 = sourceVersion.identitySha256;
        } else if (directProducers.length && text.includes(HISTORICAL_VERSION_NOTICE_MARKER)) {
            fail(`普通直接重写页面含不属于它的历史版本来源说明：${record.path}`);
        }
        const priorPreprint = producers.some(producer => producer.paperId === PRIOR_PREPRINT_PAPER_ID);
        if (priorPreprint && (!text.includes('非 Camera-ready') || !text.includes('作者早期预印本'))) {
            fail('已授权的旧预印本页面缺少面向读者的来源说明');
        }
        return { path: record.path, sha256: record.sha256, gate: 'deterministic-pass',
            ...(reviewedSourceVersionIdentitySha256 ? { sourceVersionIdentitySha256: reviewedSourceVersionIdentitySha256 } : {}) };
    }
    return { path: record.path, sha256: record.sha256, gate: 'deterministic-pass' };
}
function runHugoRenderedHtmlGate({ publicDir, sourceDir, modifiedMarkdownPaths }) {
    if (!Array.isArray(modifiedMarkdownPaths) || modifiedMarkdownPaths.length === 0) return [];
    const scriptsDir = path.resolve(__dirname, '..');
    const pythonScript = [
        'import json, sys',
        'from pathlib import Path',
        'sys.path.insert(0, sys.argv[1])',
        'import markdown_hugo_gate as gate',
        'payload = json.loads(sys.stdin.read())',
        'public_dir = Path(payload["publicDir"])',
        'source_dir = Path(payload["sourceDir"])',
        'artifacts = []',
        'other_pages = []',
        'for rel in payload["paths"]:',
        '    md_path = source_dir / rel',
        '    fm, body = gate.load_frontmatter(md_path)',
        '    artifact = {"path": str(md_path), "frontmatter": fm, "body": body}',
        '    artifacts.append(artifact)',
        '    if not gate.format_gate_is_current_tutorial(fm) and not gate.format_gate_is_current_api_reader(fm):',
        '        other_pages.append(artifact)',
        'issues = list(gate.validate_hugo_rendered_html_gate(public_dir, artifacts))',
        'for artifact in other_pages:',
        '    candidates = gate.rendered_page_candidates(public_dir, artifact["frontmatter"].get("title"), artifact["path"])',
        '    if len(candidates) != 1:',
        '        issues.append(f"{Path(artifact[\'path\']).name} 未找到唯一渲染 HTML 页面（命中 {len(candidates)} 个）")',
        '        continue',
        '    rendered_path, rendered = candidates[0]',
        '    reader_html = gate.rendered_article_fragment(rendered)',
        '    label = f"{Path(artifact[\'path\']).name} -> {rendered_path.name}"',
        '    issues.extend(gate.math_and_emphasis_issues(reader_html, label, rendered_html=True))',
        'sys.stdout.write(json.dumps({"issues": issues}, ensure_ascii=False))'
    ].join('\n');
    const gateResult = childProcess.spawnSync('bash', [path.join(scriptsDir, 'python-runtime.sh'), '-c', pythonScript, scriptsDir], {
        cwd: path.resolve(scriptsDir, '..'),
        input: JSON.stringify({ publicDir, sourceDir, paths: modifiedMarkdownPaths }),
        encoding: 'utf8',
        timeout: 180_000,
        env: buildChildProcessEnv({ LANG: 'C', LC_ALL: 'C' }),
        maxBuffer: 32 * 1024 * 1024
    });
    if (gateResult.error || gateResult.status !== 0) {
        fail(`Hugo 渲染 HTML 门禁执行失败：${String(gateResult.stderr || gateResult.error?.message || gateResult.status).slice(-1500)}`);
    }
    const parsed = JSON.parse(gateResult.stdout || '{}');
    return Array.isArray(parsed.issues) ? parsed.issues : [];
}

function assertNoSymlinksInDirectory(directory, label) {
    const rootStat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!rootStat) return;
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) fail(`${label} 必须是真实目录，不能是符号链接：${directory}`);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const item = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) fail(`${label} 含符号链接：${item}`);
        if (entry.isDirectory()) assertNoSymlinksInDirectory(item, label);
    }
}

function mirrorDirectoryNoFollow(sourceDir, destinationDir, label) {
    const rootStat = fs.lstatSync(sourceDir, { throwIfNoEntry: false });
    if (!rootStat) return;
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) fail(`${label} 必须是真实目录，不能是符号链接：${sourceDir}`);
    fs.mkdirSync(destinationDir, { recursive: true });
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        const src = path.join(sourceDir, entry.name);
        const dst = path.join(destinationDir, entry.name);
        if (entry.isSymbolicLink()) fail(`${label} 含符号链接：${src}`);
        if (entry.isDirectory()) {
            mirrorDirectoryNoFollow(src, dst, label);
        } else if (entry.isFile()) {
            const bytes = readRegular(src).bytes;
            fs.writeFileSync(dst, bytes, { mode: 0o444 });
        } else {
            fail(`${label} 包含非普通文件：${src}`);
        }
    }
}

function defaultHugoGate({ blogRepo, generation }) {
    const resolvedBlogRepo = safeRoot(path.resolve(blogRepo), '博客仓库目录');
    const configName = ['hugo.yaml', 'hugo.yml', 'hugo.toml', 'hugo.json',
        'config.yaml', 'config.yml', 'config.toml', 'config.json']
        .find(name => {
            const stat = fs.lstatSync(path.join(resolvedBlogRepo, name), { throwIfNoEntry: false });
            return stat && stat.isFile() && !stat.isSymbolicLink();
        });
    if (!configName) fail('博客仓库缺少可用的 Hugo 配置文件');
    const siteConfigPath = path.join(resolvedBlogRepo, configName);
    const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'historical-direct-review-'));
    try {
        const contentDir = path.join(temporary, 'content');
        const staticDir = path.join(temporary, 'static');
        const publicDir = path.join(temporary, 'public');
        const cacheDir = path.join(temporary, 'cache');
        const resourceDir = path.join(temporary, 'resources');
        const assetDir = path.join(temporary, 'assets');
        for (const dir of [contentDir, staticDir, publicDir, cacheDir, resourceDir, assetDir]) {
            fs.mkdirSync(dir, { recursive: true });
        }
        // 只镜像轻量的 assets/ 并核验 layouts/ 无符号链接，绝不复制 1.6 GB 全量博客仓库内容。
        assertNoSymlinksInDirectory(path.join(resolvedBlogRepo, 'layouts'), 'Hugo layouts 目录');
        mirrorDirectoryNoFollow(path.join(resolvedBlogRepo, 'assets'), assetDir, 'Hugo assets 目录');
        for (const record of generation.manifest.files) {
            const loaded = readRegular(inside(generation.root, path.posix.join('bundle', record.path), '生成文件集合'));
            if (loaded.sha256 !== record.sha256) fail(`Hugo 门禁读取生成包文件 SHA 不符：${record.path}`);
            const target = inside(temporary, record.path, 'Hugo 增量叠加目标文件');
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, loaded.bytes);
        }
        const overlayConfigPath = path.join(temporary, 'hugo-isolated-gate.json');
        fs.writeFileSync(overlayConfigPath, JSON.stringify({
            staticDir,
            resourceDir,
            assetDir,
            enableGitInfo: false
        }, null, 2), 'utf8');
        const result = childProcess.spawnSync('hugo', [
            '--source', resolvedBlogRepo,
            '--config', `${siteConfigPath},${overlayConfigPath}`,
            '--contentDir', contentDir,
            '--destination', publicDir,
            '--cacheDir', cacheDir,
            '--cleanDestinationDir',
            '--noBuildLock'
        ], {
            cwd: resolvedBlogRepo,
            encoding: 'utf8',
            timeout: 300_000,
            env: buildChildProcessEnv({ LANG: 'C', LC_ALL: 'C' }),
            maxBuffer: 32 * 1024 * 1024
        });
        if (result.error || result.status !== 0) fail(`Hugo 构建检查失败：${String(result.stderr || result.stdout || result.error?.message || '').slice(-2000)}`);
        const modifiedMarkdownPaths = generation.manifest.files
            .filter(record => record.path.startsWith('content/posts/') && record.path.endsWith('.md'))
            .map(record => record.path);
        const htmlIssues = runHugoRenderedHtmlGate({ publicDir, sourceDir: temporary, modifiedMarkdownPaths });
        if (htmlIssues.length > 0) {
            fail(`Hugo 渲染 HTML 门禁失败：${htmlIssues.slice(0, 10).join('；')}`);
        }
        return { status: 'passed', engine: 'hugo', version: defaultHugoVersion() };
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
function historicalReviewConcurrency() {
    const raw = String(process.env.PD_HISTORY_REVIEW_CONCURRENCY || DEFAULT_HISTORY_REVIEW_CONCURRENCY).trim();
    if (!/^(?:[1-9]|[12]\d|3[0-2])$/.test(raw)) fail(`PD_HISTORY_REVIEW_CONCURRENCY 必须为 1–${MAX_HISTORY_REVIEW_CONCURRENCY}`);
    return Number(raw);
}
function sharedReviewCheckpointDir(outputRoot, dependencies = {}) {
    const explicit = dependencies.sharedCheckpointDir || process.env.PD_HISTORY_SHARED_CHECKPOINT_DIR || null;
    if (explicit) {
        if (typeof explicit !== 'string' || !path.isAbsolute(explicit)) {
            fail('共享历史审查缓存目录必须是绝对路径');
        }
        return path.resolve(explicit);
    }
    return path.join(path.dirname(path.resolve(outputRoot)), SHARED_REVIEW_CHECKPOINTS_DIRNAME);
}
function validateSemanticCacheProofs(proofsPath, expectedSummary, expectedPages, publicationId, generationSha256) {
    if (!expectedSummary || typeof expectedSummary !== 'object' || Array.isArray(expectedSummary)
        || expectedSummary.proofsFile !== 'semantic-review-cache-proofs.json'
        || !SHA_RE.test(String(expectedSummary.cacheProofsSha256 || ''))
        || !Number.isSafeInteger(expectedSummary.sharedCacheHits) || expectedSummary.sharedCacheHits < 0
        || !Number.isSafeInteger(expectedSummary.localCheckpointHits) || expectedSummary.localCheckpointHits < 0
        || !Number.isSafeInteger(expectedSummary.freshReviews) || expectedSummary.freshReviews < 0) {
        fail('页面内容审查凭证中的共享缓存命中证明摘要无效');
    }
    if (!fs.existsSync(proofsPath)) fail('缺少不可变共享审查缓存命中证明文件：semantic-review-cache-proofs.json');
    const loaded = strictJsonFile(proofsPath, '共享审查缓存命中证明');
    const value = loaded.value;
    const body = clone(value); delete body.cacheProofsSha256;
    if (value.contract !== CACHE_PROOFS_CONTRACT || value.version !== 1
        || value.publicationId !== publicationId || value.generationSha256 !== generationSha256
        || !Array.isArray(value.proofs) || value.proofSetSha256 !== stableHash(value.proofs)
        || value.cacheProofsSha256 !== stableHash(body)
        || value.cacheProofsSha256 !== expectedSummary.cacheProofsSha256) {
        fail('共享审查缓存命中证明的字段或自校验 SHA 已变化');
    }
    const proofPaths = value.proofs.map(item => item?.path).sort();
    if (proofPaths.join('\0') !== expectedPages.slice().sort().join('\0')) {
        fail('共享审查缓存命中证明未恰好覆盖全部待审页面');
    }
    return { value, fileSha256: loaded.fileSha256 };
}
function defaultSemanticReview({ loadedPlan, generation, blogRepo, protocol, dependencies = {} }) {
    const request = { ...currentHeader(SEMANTIC_REQUEST),
        publicationId: loadedPlan.plan.publicationId, generationSha256: generation.manifest.generationSha256,
        reviewProtocolFingerprint: protocol, semanticProtocol: semanticReviewProtocol(), blogRepo: path.resolve(blogRepo),
        bundleRoot: path.resolve(generation.root, 'bundle'),
        files: generation.manifest.files.map(item => ({
            path: item.path,
            sha256: item.sha256,
            ...(typeof item.paperId === 'string' && item.paperId ? { paperId: item.paperId } : {}),
            ...(typeof item.sourceFigureNote === 'string' && item.sourceFigureNote ? { sourceFigureNote: item.sourceFigureNote } : {}),
            ...(item.paper && typeof item.paper === 'object' && !Array.isArray(item.paper) ? { paper: item.paper } : {}),
            ...(item.publicationFigureContexts && typeof item.publicationFigureContexts === 'object' && !Array.isArray(item.publicationFigureContexts)
                ? { publicationFigureContexts: item.publicationFigureContexts } : {})
        })) };
    request.fileSetSha256 = stableHash(request.files);
    const requestPath = path.join(loadedPlan.directory, 'semantic-review-request.json');
    if (!fs.existsSync(requestPath)) writeExact(requestPath, prettyBytes(request));
    else if (!readRegular(requestPath).bytes.equals(prettyBytes(request))) {
        // 请求元数据按批次保存。替换请求记录时，保留本次发布目录中
        // 按页面内容标识保存的检查点。
        preserveOriginalRecord(requestPath, SEMANTIC_REQUEST);
        atomicReplace(requestPath, prettyBytes(request));
    }
    const outputPath = path.join(loadedPlan.directory, 'semantic-review.json');
    const checkpointDir = path.join(loadedPlan.directory, 'semantic-review-checkpoints');
    const sharedDir = dependencies.disableSharedCheckpointCache === true
        ? null
        : sharedReviewCheckpointDir(path.dirname(loadedPlan.directory), dependencies);
    // 批次元数据变化时重新运行审查子进程。它按页面及分块内容查找已有通过检查点；
    // 内容未变且检查点有效时复用结果，生成与本次请求对应的外层审查凭证。
    const reviewArgs = [
        path.resolve(__dirname, '../python-runtime.sh'),
        path.resolve(__dirname, '../historical-direct-review.py'),
        '--request', requestPath,
        '--output', outputPath,
        '--checkpoint-dir', checkpointDir,
        ...(sharedDir ? ['--shared-checkpoint-dir', sharedDir] : []),
        '--concurrency', String(historicalReviewConcurrency())
    ];
    const result = childProcess.spawnSync('bash', reviewArgs, {
        cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', env: { ...process.env },
        maxBuffer: 32 * 1024 * 1024, timeout: 7_200_000
    });
    if (result.error || result.signal || result.status !== 0) fail(`页面内容审查子进程失败：${result.error?.message || result.signal || result.status}`);
    const loaded = strictJsonFile(outputPath, '页面内容审查凭证'); const value = loaded.value;
    const body = clone(value); delete body.semanticReviewSha256;
    if (!protocols.isCurrentHeader(value, SEMANTIC_REVIEW)
        || value.publicationId !== loadedPlan.plan.publicationId || value.generationSha256 !== generation.manifest.generationSha256
        || value.reviewProtocolFingerprint !== protocol || stableHash(value.semanticProtocol) !== stableHash(request.semanticProtocol)
        || !Array.isArray(value.results) || value.resultSetSha256 !== stableHash(value.results)
        || value.semanticReviewSha256 !== stableHash(body)) fail('页面内容审查凭证的格式、字段或 SHA 已变化');
    const expectedPages = request.files.filter(item => item.path.endsWith('.md')).map(item => item.path).sort();
    const actualPages = value.results.map(item => item.path);
    if (actualPages.join('\0') !== expectedPages.join('\0') || value.results.some(item => item.passed !== true
        || item.sha256 !== request.files.find(file => file.path === item.path)?.sha256
        || item.resultSha256 !== stableHash(Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'resultSha256'))))) {
        fail('页面内容审查存在阻断问题、缺少页面结果，或页面结果已变化');
    }
    if (value.cacheProofs !== undefined) {
        validateSemanticCacheProofs(
            path.join(loadedPlan.directory, 'semantic-review-cache-proofs.json'),
            value.cacheProofs,
            expectedPages,
            loadedPlan.plan.publicationId,
            generation.manifest.generationSha256
        );
    }
    if (value.passed !== true) fail('页面内容审查未通过');
    return { receipt: value, fileSha256: loaded.fileSha256 };
}
// 禁止旧生成清单在升级后重新送审、激活或推送缩水的日汇总。
// 只读 status 仍按原有已签凭证重放。
function rejectPartialDailyReplacement(plan) {
    const preserved = new Set(plan.retainedPages.map(item =>
        /^content\/posts\/(\d{4}-\d{2}-\d{2})-.+\.md$/.exec(item.path)?.[1]).filter(Boolean));
    for (const item of plan.files) {
        const date = /^content\/posts\/(\d{4}-\d{2}-\d{2})\.md$/.exec(item.path)?.[1];
        if (date && item.operation !== 'unchanged' && preserved.has(date)) {
            fail(date + ' 的日汇总仍有未覆盖的原始单篇，禁止送审或发布');
        }
    }
}
function review({ outputRoot, publicationId, blogRepo, remoteName = 'origin', apply = false } = {}, dependencies = {}) {
    const loaded = loadPlan({ outputRoot, publicationId }); const generation = loadGeneration(loaded, { forPublication: true });
    rejectPartialDailyReplacement(loaded.plan);
    checkCorrectionState(generation);
    validatePublishedTagCatalogs(blogRepo, generation.manifest.files,
        record => readRegular(inside(generation.root, path.posix.join('bundle', record.path), '分类目录检查的生成页面')).bytes, dependencies);
    const state = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '开始审查时的博客状态');
    if (stableHash(state) !== loaded.plan.blogBaselineSha256) fail('开始审查前博客基线已变化');
    const protocol = reviewProtocolFingerprint(dependencies); const filename = path.join(loaded.directory, 'review.json');
    if (apply && fs.existsSync(filename)) {
        const existing = loadReview(loaded).receipt;
        if (existing.generationSha256 === generation.manifest.generationSha256
            && existing.reviewProtocolFingerprint === protocol && existing.baseHead === state.head) {
            return { status: 'already-reviewed', receipt: existing, filename };
        }
    }
    const plannedByPath = new Map(loaded.plan.files.map(record => [record.path, record]));
    const loadedEntries = generation.manifest.files.map(record => {
        const bytes = readRegular(inside(generation.root, path.posix.join('bundle', record.path), '生成文件集合')).bytes;
        const planned = plannedByPath.get(record.path);
        if (!planned) fail(`待审查文件路径不在计划中：${record.path}`);
        return { record: { ...record, producers: planned.producers }, bytes };
    });
    const files = loadedEntries.map(({ record, bytes }) =>
        (dependencies.reviewArtifact || deterministicReview)(record, bytes)
    );
    if (!dependencies.reviewArtifact && dependencies.authoritativeMarkdownGate !== false) {
        const mdEntries = loadedEntries
            .filter(({ record }) => record.path.endsWith('.md'))
            .map(({ record, bytes }) => ({ path: record.path, bytes }));
        if (mdEntries.length > 0) {
            const gateBatch = typeof dependencies.authoritativeMarkdownGate === 'function'
                ? dependencies.authoritativeMarkdownGate(mdEntries)
                : runAuthoritativeMarkdownGateBatch(mdEntries);
            if (!Array.isArray(gateBatch) || gateBatch.length !== mdEntries.length) {
                fail('权威 Markdown 格式门禁返回结果集合不完整');
            }
            const allIssues = [];
            for (let i = 0; i < mdEntries.length; i += 1) {
                const item = gateBatch[i];
                if (!item || item.path !== mdEntries[i].path || !Array.isArray(item.issues)) {
                    fail(`权威 Markdown 格式门禁返回条目结构无效：${mdEntries[i].path}`);
                }
                if (item.issues.length > 0) {
                    allIssues.push(`${item.path}: ${item.issues.join('；')}`);
                }
            }
            if (allIssues.length > 0) {
                fail(`权威 Markdown 格式门禁未通过：${allIssues.join(' | ')}`);
            }
        }
    }
    const hugoGate = (dependencies.hugoGate || defaultHugoGate)({ blogRepo, generation, plan: loaded.plan });
    if (hugoGate?.status !== 'passed') fail('Hugo 构建检查未通过');
    const closing = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '完成审查时的博客状态');
    if (stableHash(closing) !== stableHash(state)) fail('只读审查期间博客状态已变化');
    if (!apply) return { status: 'dry-run', strictReview: false, semanticReviewRequired: true,
        deterministicFiles: files.length, hugoGate };
    const semantic = (dependencies.semanticReview || defaultSemanticReview)({ loadedPlan: loaded, generation, blogRepo, protocol, dependencies });
    checkCorrectionState(generation);
    if (!semantic?.receipt || semantic.receipt.passed !== true || !SHA_RE.test(semantic.receipt.semanticReviewSha256 || '')) {
        fail('页面文字和图片审查未返回完整的通过凭证');
    }
    const body = { ...currentHeader(REVIEW_CONTRACT), publicationId, planSha256: loaded.plan.planSha256,
        generationSha256: generation.manifest.generationSha256, generationFileSha256: generation.fileSha256,
        baseHead: state.head, remoteName: state.remoteName, remoteIdentitySha256: state.remoteIdentitySha256,
        remoteMainOid: state.remoteOid, reviewProtocolFingerprint: protocol, strictReview: true,
        reviewMode: reviewMode(currentHeader(REVIEW_CONTRACT)), files, fileSetSha256: stableHash(files), hugoGate,
        semanticReview: { semanticReviewSha256: semantic.receipt.semanticReviewSha256,
            semanticReviewFileSha256: semantic.fileSha256 || null, semanticProtocol: semantic.receipt.semanticProtocol,
            pageResults: semantic.receipt.results, pageResultSetSha256: semantic.receipt.resultSetSha256,
            ...(semantic.receipt.cacheProofs ? { cacheProofs: semantic.receipt.cacheProofs } : {}) },
        reviewedAt: dependencies.now?.() || new Date().toISOString() };
    if (!iso(body.reviewedAt)) fail('审查时间无效'); const receipt = seal(body, 'reviewSha256');
    if (fs.existsSync(filename)) {
        preserveOriginalRecord(filename, REVIEW_CONTRACT);
        atomicReplace(filename, prettyBytes(receipt));
    } else writeExact(filename, prettyBytes(receipt));
    return { status: 'reviewed', receipt, filename };
}
function loadReview(loadedPlan) {
    const loaded = strictJsonFile(path.join(loadedPlan.directory, 'review.json'), '审查凭证'); const value = loaded.value;
    const body = clone(value); delete body.reviewSha256;
    const generation = loadGeneration(loadedPlan);
    const generationByPath = new Map(generation.manifest.files.map(item => [item.path, item]));
    const expectedPages = generation.manifest.files.filter(item => item.path.endsWith('.md')).map(item => item.path).sort();
    const semantic = value.semanticReview;
    if (!protocols.hasValidHeader(value, REVIEW_CONTRACT) || value.publicationId !== loadedPlan.plan.publicationId
        || value.planSha256 !== loadedPlan.plan.planSha256 || value.strictReview !== true || value.reviewSha256 !== stableHash(body)
        || value.reviewMode !== reviewMode(value)
        || value.fileSetSha256 !== stableHash(value.files) || value.baseHead !== loadedPlan.plan.blogBaseline.head
        || value.generationSha256 !== generation.manifest.generationSha256
        || value.generationFileSha256 !== generation.fileSha256
        || value.remoteName !== loadedPlan.plan.blogBaseline.remoteName
        || value.remoteIdentitySha256 !== loadedPlan.plan.blogBaseline.remoteIdentitySha256
        || value.remoteMainOid !== loadedPlan.plan.blogBaseline.remoteOid
        || value.hugoGate?.status !== 'passed' || !iso(value.reviewedAt)
        || !SHA_RE.test(value.reviewProtocolFingerprint || '')
        || !Array.isArray(value.files)
        || value.files.length !== generation.manifest.files.length
        || new Set(value.files.map(item => item?.path)).size !== value.files.length
        || value.files.some(item => generationByPath.get(item.path)?.sha256 !== item.sha256)
        || !semantic || !SHA_RE.test(semantic.semanticReviewSha256 || '')
        || !SHA_RE.test(semantic.semanticReviewFileSha256 || '')
        || !SHA_RE.test(semantic.semanticProtocol?.protocolSha256 || '')
        || !Array.isArray(semantic.pageResults)
        || semantic.pageResultSetSha256 !== stableHash(semantic.pageResults)
        || semantic.pageResults.map(item => item.path).join('\0') !== expectedPages.join('\0')
        || semantic.pageResults.some(item => item.passed !== true
            || generationByPath.get(item.path)?.sha256 !== item.sha256
            || !SHA_RE.test(item.resultSha256 || '')
            || item.resultSha256 !== stableHash(Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'resultSha256'))))) {
        fail('审查凭证的字段或 SHA 已变化');
    }
    if (semantic.cacheProofs !== undefined) {
        validateSemanticCacheProofs(
            path.join(loadedPlan.directory, 'semantic-review-cache-proofs.json'),
            semantic.cacheProofs,
            expectedPages,
            loadedPlan.plan.publicationId,
            generation.manifest.generationSha256
        );
    }
    return { receipt: value, fileSha256: loaded.fileSha256 };
}

function preserveOriginalRecord(filename, family) {
    const saved = strictJsonFile(filename, '即将替换的原发布记录');
    savedHeader(saved.value, family);
    if (protocols.isCurrentHeader(saved.value, family)) return;
    const archival = path.join(path.dirname(filename), 'original-formats', `${path.basename(filename)}-${saved.fileSha256}.json`);
    writeExact(archival, saved.bytes);
    if (!readRegular(filename).bytes.equals(saved.bytes)) fail('原发布记录在保全后发生变化');
}

function atomicReplace(filename, bytes, mode = 0o600, { sync = true } = {}) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
        fd = fs.openSync(
            temporary,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
            mode
        );
        fs.writeFileSync(fd, bytes);
        fs.fchmodSync(fd, mode);
        if (sync) fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temporary, filename);
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch {}
        }
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
}

function writeRollbackFileDeferred(filename, bytes) {
    const payload = Buffer.from(bytes);
    if (payload.length > MAX_ARTIFACT_BYTES) fail(`回滚备份文件超过大小限制：${filename}`);
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    let fd;
    try {
        fd = fs.openSync(
            filename,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
            0o600
        );
        fs.writeFileSync(fd, payload);
        fs.fchmodSync(fd, 0o600);
        fs.closeSync(fd);
        fd = undefined;
    } catch (error) {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch {}
        }
        if (error.code === 'EEXIST') {
            if (!readRegular(filename).bytes.equals(payload)) fail(`回滚备份文件内容冲突：${filename}`);
            return;
        }
        fail(`写入回滚备份文件失败：${filename}：${error.message}`);
    }
    if (!readRegular(filename).bytes.equals(payload)) fail(`写入后的回滚备份内容不一致：${filename}`);
}

function fsyncDirectories(directories) {
    for (const dir of new Set(directories)) {
        if (!dir || !fs.existsSync(dir)) continue;
        let dirFd;
        try {
            dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
            fs.fsyncSync(dirFd);
        } catch (error) {
            if (!['EINVAL', 'EBADF', 'EPERM', 'EROFS'].includes(error?.code)) {
                fail(`目录批量 fsync 失败：${dir}：${error.message}`);
            }
        } finally {
            if (dirFd !== undefined) {
                try { fs.closeSync(dirFd); } catch {}
            }
        }
    }
}
function defaultValidateActivatedWorktree(blogRepo, deltaPaths) {
    const result = runGit(blogRepo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { binary: true });
    const entries = result.toString('utf8').split('\0').filter(Boolean); const allowed = new Set(deltaPaths);
    const dirty = new Set();
    for (const entry of entries) {
        if (entry.length < 4 || entry[2] !== ' ' || ['R', 'C'].includes(entry[0]) || ['R', 'C'].includes(entry[1])) fail('安装页面前的工作区状态格式无效，或含重命名或复制状态');
        const relative = entry.slice(3); if (!allowed.has(relative)) fail(`安装页面前的工作区含计划外路径：${relative}`); dirty.add(relative);
    }
    if ([...allowed].some(item => !dirty.has(item))) fail('安装页面前的工作区改动未恰好等于计划中的改动集合');
    const staged = runGit(blogRepo, ['diff', '--cached', '--name-only', '-z'], { binary: true });
    if (staged.length) fail('安装页面前 Git 暂存区必须为空');
}
function defaultValidateActivationRecovery(blogRepo, plan, remoteName, delta) {
    const branch = runGit(blogRepo, ['branch', '--show-current']).stdout;
    const head = runGit(blogRepo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
    const pushUrl = runGit(blogRepo, ['remote', 'get-url', '--push', remoteName]).stdout;
    const remoteLine = runGit(blogRepo, ['ls-remote', '--exit-code', remoteName, 'refs/heads/main']).stdout;
    const remoteOid = remoteLine.split(/\s+/)[0].toLowerCase();
    if (branch !== 'main' || head !== plan.blogBaseline.head || remoteOid !== plan.blogBaseline.remoteOid
        || stableHash({ remote: remoteName, pushUrl }) !== plan.blogBaseline.remoteIdentitySha256) {
        fail('恢复页面安装时，本地 Git 或远端状态已不符合已保存的基线');
    }
    const allowed = new Set(delta.map(item => item.path));
    const entries = runGit(blogRepo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { binary: true })
        .toString('utf8').split('\0').filter(Boolean);
    for (const entry of entries) {
        if (entry.length < 4 || entry[2] !== ' ' || !allowed.has(entry.slice(3))) fail('恢复页面安装时工作区状态格式无效，或含计划外路径');
    }
    if (runGit(blogRepo, ['diff', '--cached', '--name-only', '-z'], { binary: true }).length) fail('恢复页面安装时 Git 暂存区必须为空');
    for (const record of delta) {
        const current = worktreeSha(blogRepo, record.path);
        if (![record.baselineSha256, record.sha256].includes(current)) fail(`恢复页面安装时，文件既不等于原基线内容，也不等于待安装内容：${record.path}`);
    }
}
function blogCommonDirectory(blogRepo) {
    const raw = runGit(blogRepo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout;
    const resolved = path.resolve(raw);
    return safeRoot(resolved, '博客 Git 公用目录');
}
function waitForSharedBlogLock(blogRepo, timeoutMs) {
    // 由日更共用的 Python 锁程序判断是否可回收：核查进程存活、有效期限、文件身份和记录 SHA。
    // 此处只等待锁可用；Python 释放后仍须由本进程独占创建，不能视为已持锁。
    const script = [
        'import sys',
        'sys.path.insert(0, sys.argv[1])',
        'from blog_repository_lock import shared_blog_repository_lock',
        'with shared_blog_repository_lock(sys.argv[2], owner="historical-publication-recovery", timeout_seconds=float(sys.argv[3])):',
        '    pass'
    ].join('\n');
    const scripts = path.resolve(__dirname, '..');
    const result = childProcess.spawnSync('bash', [path.join(scripts, 'python-runtime.sh'), '-c', script,
        scripts, blogRepo, String(timeoutMs / 1000)], {
        cwd: path.resolve(scripts, '..'), encoding: 'utf8', env: process.env,
        timeout: timeoutMs + 5000, maxBuffer: 1024 * 1024
    });
    if (result.error || result.signal || result.status !== 0) {
        fail(`共享博客锁等待或回收失败：${result.error?.message || result.signal || String(result.stderr).trim()}`);
    }
}
function cleanupCreatedBlogLock(lock, lockIdentity, ownerIdentity) {
    const current = fs.lstatSync(lock);
    if (!current.isDirectory() || current.isSymbolicLink()
        || current.dev !== lockIdentity.dev || current.ino !== lockIdentity.ino) {
        fail('创建博客锁失败后目录已被替换，保留现场');
    }
    const entries = fs.readdirSync(lock).sort();
    if (entries.length === 1 && entries[0] === 'owner.json') {
        const ownerPath = path.join(lock, 'owner.json'); const owner = fs.lstatSync(ownerPath);
        if (!ownerIdentity || !owner.isFile() || owner.isSymbolicLink() || owner.nlink !== 1
            || owner.dev !== ownerIdentity.dev || owner.ino !== ownerIdentity.ino) {
            fail('创建博客锁失败后持锁记录已被替换，保留现场');
        }
        fs.unlinkSync(ownerPath);
    } else if (entries.length) fail('创建博客锁失败后出现未知文件，保留现场');
    const closing = fs.lstatSync(lock);
    if (closing.dev !== lockIdentity.dev || closing.ino !== lockIdentity.ino) fail('清理博客锁时目录被替换，保留现场');
    fs.rmdirSync(lock);
}
const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms) {
    if (ms > 0) Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, ms);
}

function withManagedBlogPublicationLock(blogRepo, callback, dependencies = {}) {
    if (dependencies.withBlogPublicationLock) return dependencies.withBlogPublicationLock(callback);
    const timeoutMs = dependencies.lockTimeoutMs ?? 30000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_BLOG_LOCK_TIMEOUT_MS) {
        fail(`共享博客锁等待时间必须为 1–${MAX_BLOG_LOCK_TIMEOUT_MS} 毫秒`);
    }
    const staleSeconds = dependencies.lockStaleSeconds ?? 7200;
    if (typeof staleSeconds !== 'number' || !Number.isFinite(staleSeconds) || staleSeconds < 0.05 || staleSeconds > 86400) {
        fail('共享博客锁租约时间必须为 0.05–86400 秒');
    }
    const owner = typeof dependencies.lockOwner === 'string' && dependencies.lockOwner.trim()
        ? dependencies.lockOwner.trim()
        : `historical-direct-publication:${process.pid}`;
    const ipcDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pd-blog-lock-ipc-'));
    fs.chmodSync(ipcDir, 0o700);
    const readyFile = path.join(ipcDir, 'ready.json');
    const doneFile = path.join(ipcDir, 'done.json');
    const releaseFile = path.join(ipcDir, 'release.trigger');
    const stdoutLog = path.join(ipcDir, 'stdout.log');
    const stderrLog = path.join(ipcDir, 'stderr.log');
    const scriptsDir = path.resolve(__dirname, '..');
    const args = [
        path.join(scriptsDir, 'python-runtime.sh'),
        path.join(scriptsDir, 'blog_repository_lock.py'),
        '--hold',
        '--blog-repo', path.resolve(blogRepo),
        '--owner', owner,
        '--timeout', String(timeoutMs / 1000),
        '--stale', String(staleSeconds),
        '--ready-file', readyFile,
        '--done-file', doneFile,
        '--release-file', releaseFile,
        '--parent-pid', String(process.pid)
    ];
    let stdoutFd;
    let stderrFd;
    let child = null;
    const isChildGoneOrZombie = pid => {
        if (!Number.isSafeInteger(pid) || pid <= 0) return true;
        if (child && (child.exitCode !== null || child.signalCode !== null)) return true;
        try { process.kill(pid, 0); }
        catch (err) { if (err && err.code === 'ESRCH') return true; }
        if (process.platform !== 'win32' && !dependencies.skipProcessProbe) {
            const probe = childProcess.spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
                encoding: 'utf8',
                timeout: 2000,
                env: buildChildProcessEnv({ LANG: 'C', LC_ALL: 'C' })
            });
            if (probe.status !== 0) return true;
            const statText = String(probe.stdout || '').trim();
            if (!statText || statText.startsWith('Z')) return true;
        }
        return false;
    };
    const terminateHelper = () => {
        if (!child) return;
        try { child.stdin?.destroy(); } catch {}
        if (isChildGoneOrZombie(child.pid)) return;
        try { child.kill('SIGTERM'); } catch {}
        const killDeadline = Date.now() + 200;
        while (Date.now() < killDeadline) {
            if (isChildGoneOrZombie(child.pid)) return;
            sleepSyncMs(10);
        }
        if (!isChildGoneOrZombie(child.pid)) {
            try { child.kill('SIGKILL'); } catch {}
        }
    };
    try {
        stdoutFd = fs.openSync(stdoutLog, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
        stderrFd = fs.openSync(stderrLog, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
        child = childProcess.spawn('bash', args, {
            cwd: path.resolve(scriptsDir, '..'),
            env: { ...process.env },
            stdio: ['pipe', stdoutFd, stderrFd]
        });
        fs.closeSync(stdoutFd); stdoutFd = undefined;
        fs.closeSync(stderrFd); stderrFd = undefined;

        const startupGraceMs = Number.isSafeInteger(dependencies.lockStartupGraceMs) && dependencies.lockStartupGraceMs >= 0
            ? dependencies.lockStartupGraceMs
            : 30000;
        const startupDeadline = Date.now() + timeoutMs + startupGraceMs;
        let ready = null;
        let earlyExit = false;
        let lastLivenessCheck = Date.now();
        while (Date.now() < startupDeadline) {
            if (fs.existsSync(readyFile)) {
                ready = strictJsonFile(readyFile, '博客锁托管助手就绪状态').value;
                break;
            }
            if (!Number.isSafeInteger(child.pid) || child.exitCode !== null || child.signalCode !== null || child.killed) {
                if (fs.existsSync(readyFile)) {
                    ready = strictJsonFile(readyFile, '博客锁托管助手就绪状态').value;
                    break;
                }
                earlyExit = true;
                break;
            }
            const now = Date.now();
            if (now - lastLivenessCheck >= 100) {
                lastLivenessCheck = now;
                if (isChildGoneOrZombie(child.pid)) {
                    if (fs.existsSync(readyFile)) {
                        ready = strictJsonFile(readyFile, '博客锁托管助手就绪状态').value;
                        break;
                    }
                    earlyExit = true;
                    break;
                }
            }
            sleepSyncMs(10);
        }
        if (!ready) {
            terminateHelper();
            const stderrText = fs.existsSync(stderrLog) ? fs.readFileSync(stderrLog, 'utf8').trim() : '';
            if (earlyExit) {
                fail(`共享博客锁托管助手异常提前退出：${stderrText.slice(-500)}`);
            }
            fail(`共享博客锁托管助手启动超时：${stderrText.slice(-500)}`);
        }
        if (ready.status !== 'acquired') {
            terminateHelper();
            fail(`共享博客锁获取失败：${ready.message || ready.errorType || 'unknown error'}`);
        }

        let callbackError = null;
        let callbackResult;
        try {
            callbackResult = callback(ready);
        } catch (err) {
            callbackError = err;
        }

        let releaseError = null;
        try {
            try { fs.writeFileSync(releaseFile, 'release\n', { mode: 0o600 }); } catch {}
            try { child.kill('SIGTERM'); } catch {}
            try { child.stdin?.destroy(); } catch {}
            const releaseDeadline = Date.now() + 15000;
            let done = null;
            while (Date.now() < releaseDeadline) {
                if (fs.existsSync(doneFile)) {
                    done = strictJsonFile(doneFile, '博客锁托管助手释放状态').value;
                    break;
                }
                sleepSyncMs(5);
            }
            if (!done) {
                terminateHelper();
                const stderrText = fs.existsSync(stderrLog) ? fs.readFileSync(stderrLog, 'utf8').trim() : '';
                fail(`共享博客锁托管助手释放超时：${stderrText.slice(-500)}`);
            }
            if (done.status !== 'released') {
                fail(`共享博客锁在释放前已换主或文件身份发生变化：${done.message || done.errorType || 'unknown error'}`);
            }
        } catch (err) {
            releaseError = err;
        }

        if (callbackError && releaseError) {
            throw new AggregateError([callbackError, releaseError], `${callbackError.message}；且释放博客锁失败：${releaseError.message}`);
        }
        if (callbackError) throw callbackError;
        if (releaseError) throw releaseError;
        return callbackResult;
    } finally {
        if (stdoutFd !== undefined) { try { fs.closeSync(stdoutFd); } catch {} }
        if (stderrFd !== undefined) { try { fs.closeSync(stderrFd); } catch {} }
        terminateHelper();
        try { fs.rmSync(ipcDir, { recursive: true, force: true }); } catch {}
    }
}

function withBlogPublicationLock(blogRepo, callback, dependencies = {}) {
    if (dependencies.withBlogPublicationLock) return dependencies.withBlogPublicationLock(callback);
    if (dependencies.managed === true || dependencies.lockBackend === 'python-helper') {
        return withManagedBlogPublicationLock(blogRepo, callback, dependencies);
    }
    const common = blogCommonDirectory(blogRepo); const root = path.join(common, '.paper-digest-locks');
    try { fs.mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o777) !== 0o700
        || typeof process.getuid === 'function' && rootStat.uid !== process.getuid()) fail('共享博客锁根目录必须是当前用户拥有的非符号链接目录，权限必须为 0700');
    const timeoutMs = dependencies.lockTimeoutMs ?? 30000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_BLOG_LOCK_TIMEOUT_MS) fail(`共享博客锁等待时间必须为 1–${MAX_BLOG_LOCK_TIMEOUT_MS} 毫秒`);
    const lock = path.join(root, 'blog-publication.lock'); const token = crypto.randomUUID(); const started = Date.now();
    while (true) {
        if (!fs.lstatSync(`${lock}.reclaim`, { throwIfNoEntry: false })) {
            try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) fail(`等待共享博客锁超时：${lock}`);
        waitForSharedBlogLock(blogRepo, remaining);
    }
    const lockIdentity = fs.lstatSync(lock);
    const ownerPath = path.join(lock, 'owner.json'); const timestamp = new Date().toISOString();
    const body = { contract: 'paper-digest-blog-repository-lock-v1', version: 1,
        owner: `historical-direct-publication:${process.pid}`, pid: process.pid,
        hostname: os.hostname(), token, startedAt: timestamp, heartbeatAt: timestamp, leaseSeconds: 7200 };
    const owner = { ...body, ownerSha256: sha256(Buffer.from(`${JSON.stringify(canonical(body))}\n`, 'utf8')) };
    const ownerBytes = Buffer.from(`${JSON.stringify(canonical(owner))}\n`);
    let fd; let ownerIdentity;
    try {
        fd = fs.openSync(ownerPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        ownerIdentity = fs.fstatSync(fd);
        fs.writeFileSync(fd, ownerBytes); fs.fsyncSync(fd);
    } catch (error) {
        if (fd !== undefined) { fs.closeSync(fd); fd = undefined; }
        try { cleanupCreatedBlogLock(lock, lockIdentity, ownerIdentity); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], `博客锁创建失败且不能安全清理：${cleanupError.message}`); }
        throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    try { return callback(); }
    finally {
        const namedLock = fs.lstatSync(lock); const namedOwner = fs.lstatSync(ownerPath);
        const current = strictJsonFile(ownerPath, '共享博客持锁记录');
        if (namedLock.dev !== lockIdentity.dev || namedLock.ino !== lockIdentity.ino
            || namedOwner.dev !== ownerIdentity.dev || namedOwner.ino !== ownerIdentity.ino
            || !current.bytes.equals(ownerBytes)
            || current.value.token !== token || current.value.pid !== process.pid || current.value.hostname !== os.hostname()
            || fs.readdirSync(lock).sort().join('\0') !== 'owner.json') fail('共享博客锁在释放前已换主或文件身份发生变化');
        fs.unlinkSync(ownerPath); fs.rmdirSync(lock);
    }
}
function activate({ outputRoot, publicationId, blogRepo, remoteName = 'origin', apply = false } = {}, dependencies = {}) {
    const loaded = loadPlan({ outputRoot, publicationId }); const generation = loadGeneration(loaded, { forPublication: true }); const reviewReceipt = loadReview(loaded);
    rejectPartialDailyReplacement(loaded.plan);
    checkCorrectionState(generation);
    validatePublishedTagCatalogs(blogRepo, generation.manifest.files,
        record => readRegular(inside(generation.root, path.posix.join('bundle', record.path), '分类目录检查的生成页面')).bytes, dependencies);
    if (reviewReceipt.receipt.reviewProtocolFingerprint !== reviewProtocolFingerprint(dependencies)) {
        fail('安装页面前历史审查规则已变化');
    }
    const delta = loaded.plan.files.filter(record => record.operation !== 'unchanged');
    const existingReceipt = path.join(loaded.directory, 'activation', 'receipt.json');
    if (fs.existsSync(existingReceipt)) {
        const existing = loadActivation(loaded).receipt;
        for (const record of delta) {
            if ((dependencies.worktreeSha || worktreeSha)(blogRepo, record.path) !== record.sha256) fail(`恢复安装后的页面内容已变化：${record.path}`);
        }
        if (existing.reviewSha256 === reviewReceipt.receipt.reviewSha256
            && existing.generationSha256 === generation.manifest.generationSha256) {
            return { status: 'already-activated', receipt: existing, filename: existingReceipt };
        }
        const reboundIntentBody = { ...currentHeader(ACTIVATION_INTENT_CONTRACT), publicationId,
            planSha256: loaded.plan.planSha256, generationSha256: generation.manifest.generationSha256,
            reviewSha256: reviewReceipt.receipt.reviewSha256, baseHead: existing.baseHead,
            exactDeltaSha256: loaded.plan.exactDeltaSha256 };
        const reboundIntent = seal(reboundIntentBody, 'intentSha256');
        if (!apply) return { status: 'dry-run', intent: reboundIntent, deltaCount: delta.length };
        const intentFilename = path.join(loaded.directory, 'activation', 'intent.json');
        preserveOriginalRecord(intentFilename, ACTIVATION_INTENT_CONTRACT);
        preserveOriginalRecord(existingReceipt, ACTIVATION_CONTRACT);
        atomicReplace(intentFilename, prettyBytes(reboundIntent));
        const reboundBody = { ...currentHeader(ACTIVATION_CONTRACT), publicationId,
            intentSha256: reboundIntent.intentSha256, planSha256: loaded.plan.planSha256,
            generationSha256: generation.manifest.generationSha256,
            reviewSha256: reviewReceipt.receipt.reviewSha256, baseHead: existing.baseHead,
            exactDeltaSha256: loaded.plan.exactDeltaSha256, activatedFiles: existing.activatedFiles,
            activatedAt: dependencies.now?.() || new Date().toISOString() };
        if (!iso(reboundBody.activatedAt)) fail('重新关联安装凭证的时间无效');
        const rebound = seal(reboundBody, 'activationSha256');
        atomicReplace(existingReceipt, prettyBytes(rebound));
        return { status: 'activation-rebound', receipt: rebound, filename: existingReceipt };
    }
    let state;
    const recoveryIntentPath = path.join(loaded.directory, 'activation', 'intent.json');
    if (apply && fs.existsSync(recoveryIntentPath)) {
        (dependencies.validateActivationRecovery || defaultValidateActivationRecovery)(blogRepo, loaded.plan, remoteName, delta);
        state = loaded.plan.blogBaseline;
    } else {
        state = validateBlogState((dependencies.blogState || defaultBlogState)(blogRepo, remoteName), '安装页面时的博客状态');
        if (stableHash(state) !== loaded.plan.blogBaselineSha256) fail('安装页面时的博客基线与计划不同');
    }
    if (reviewReceipt.receipt.baseHead !== state.head) fail('安装页面时的博客基线与审查记录不同');
    const { intentHeader, resultHeader } = preparedHeaders(recoveryIntentPath,
        ACTIVATION_INTENT_CONTRACT, ACTIVATION_CONTRACT, 'original-verified-installation', reviewReceipt.receipt.schemaFingerprint === undefined);
    const intentBody = { ...intentHeader, publicationId,
        planSha256: loaded.plan.planSha256, generationSha256: generation.manifest.generationSha256,
        reviewSha256: reviewReceipt.receipt.reviewSha256, baseHead: state.head, exactDeltaSha256: loaded.plan.exactDeltaSha256 };
    const intent = seal(intentBody, 'intentSha256');
    if (!apply) return { status: 'dry-run', intent, deltaCount: delta.length };
    const root = safeRoot(path.join(loaded.directory, 'activation'), '页面安装记录目录', true);
    const intentPath = path.join(root, 'intent.json');
    if (!fs.existsSync(intentPath)) writeExact(intentPath, prettyBytes(intent));
    else if (!readRegular(intentPath).bytes.equals(prettyBytes(intent))) fail('准备安装页面的记录已变化');
    const touchedTargetDirs = new Set();
    const touchedRollbackDirs = new Set();
    const customReplace = typeof dependencies.replaceFile === 'function' ? dependencies.replaceFile : null;
    const pendingApplies = [];
    for (const record of delta) {
        const target = inside(blogRepo, record.path, '待安装页面'); const current = fs.existsSync(target) ? readRegular(target).sha256 : null;
        if (current === record.sha256) continue;
        if (current !== record.baselineSha256) fail(`安装页面前文件内容已不同于原基线：${record.path}`);
        const rollback = inside(root, path.posix.join('rollback', record.path), '安装前备份');
        if (current !== null && !fs.existsSync(rollback)) {
            writeRollbackFileDeferred(rollback, readRegular(target).bytes);
            touchedRollbackDirs.add(path.dirname(rollback));
        } else if (current === null) {
            const absent = `${rollback}.absent.json`;
            if (!fs.existsSync(absent)) {
                writeRollbackFileDeferred(absent, prettyBytes({ absent: true, path: record.path }));
                touchedRollbackDirs.add(path.dirname(absent));
            }
        }
        const source = inside(generation.root, path.posix.join('bundle', record.path), '生成文件集合');
        const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o644;
        pendingApplies.push({ record, target, source, mode });
    }
    fsyncDirectories(touchedRollbackDirs);
    for (const { record, target, source, mode } of pendingApplies) {
        if (customReplace) {
            customReplace(target, readRegular(source).bytes, mode);
        } else {
            atomicReplace(target, readRegular(source).bytes, mode, { sync: false });
            touchedTargetDirs.add(path.dirname(target));
        }
        if (readRegular(target).sha256 !== record.sha256) fail(`安装页面后的文件 SHA 检查失败：${record.path}`);
    }
    fsyncDirectories(touchedTargetDirs);
    (dependencies.validateActivatedWorktree || defaultValidateActivatedWorktree)(blogRepo, delta.map(item => item.path));
    const body = { ...resultHeader, publicationId, intentSha256: intent.intentSha256,
        planSha256: loaded.plan.planSha256, generationSha256: generation.manifest.generationSha256,
        reviewSha256: reviewReceipt.receipt.reviewSha256, baseHead: state.head, exactDeltaSha256: loaded.plan.exactDeltaSha256,
        activatedFiles: delta.map(item => ({ path: item.path, sha256: item.sha256 })), activatedAt: dependencies.now?.() || new Date().toISOString() };
    if (!iso(body.activatedAt)) fail('页面安装时间无效'); const receipt = seal(body, 'activationSha256');
    const filename = path.join(root, 'receipt.json');
    if (!fs.existsSync(filename)) writeExact(filename, prettyBytes(receipt));
    else if (!readRegular(filename).bytes.equals(prettyBytes(receipt))) fail('已存在内容不同的页面安装凭证');
    return { status: 'activated', receipt, filename };
}
function loadActivation(loadedPlan) {
    const loaded = strictJsonFile(path.join(loadedPlan.directory, 'activation', 'receipt.json'), '页面安装凭证'); const value = loaded.value;
    const body = clone(value); delete body.activationSha256;
    const expectedFiles = loadedPlan.plan.files.filter(item => item.operation !== 'unchanged')
        .map(item => ({ path: item.path, sha256: item.sha256 }));
    if (!protocols.hasValidHeader(value, ACTIVATION_CONTRACT) || value.publicationId !== loadedPlan.plan.publicationId
        || value.planSha256 !== loadedPlan.plan.planSha256 || value.exactDeltaSha256 !== loadedPlan.plan.exactDeltaSha256
        || value.baseHead !== loadedPlan.plan.blogBaseline.head
        || !Array.isArray(value.activatedFiles)
        || stableHash(value.activatedFiles) !== stableHash(expectedFiles)
        || value.activationSha256 !== stableHash(body)) fail('页面安装凭证的字段或 SHA 已变化');
    return { receipt: value, fileSha256: loaded.fileSha256 };
}

function runGit(blogRepo, args, { binary = false, allowFailure = false } = {}) {
    let result;
    try { result = require('./publication-git-process.js').runGitProcess(blogRepo, args, { encoding: binary ? null : 'utf8',
        env: { ...process.env, LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 128 * 1024 * 1024 }); }
    catch { fail(`Git ${args[0]} 操作失败（子进程未完整正常退出）`); }
    if (!allowFailure && result.status !== 0) fail(`Git ${args[0]} 操作失败`);
    return binary ? Buffer.from(result.stdout || []) : { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}
function defaultVerifyCommittedDelta({ blogRepo, plan, commit }) {
    const delta = plan.files.filter(item => item.operation !== 'unchanged');
    const paths = delta.map(item => item.path);
    const parents = runGit(blogRepo, ['rev-list', '--parents', '-n', '1', commit]).stdout.toLowerCase().split(/\s+/);
    if (parents.length !== 2 || parents[1] !== plan.blogBaseline.head) fail('历史发布提交必须只有一个父提交，且该父提交为已保存的基线');
    const changed = runGit(blogRepo, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit]).stdout.split(/\r?\n/).filter(Boolean).sort();
    if (changed.join('\0') !== paths.slice().sort().join('\0')) fail('历史发布提交的改动集合与计划不同');
    const committedBlobs = readGitBlobsBatch(blogRepo, commit, paths);
    for (const record of delta) {
        const blob = committedBlobs.get(record.path);
        if (!blob || sha256(blob) !== record.sha256) fail(`已提交文件内容与计划不同：${record.path}`);
    }
}
function defaultPublishGit({ blogRepo, plan, publicationId, message }) {
    const delta = plan.files.filter(item => item.operation !== 'unchanged'); const paths = delta.map(item => item.path);
    const head = runGit(blogRepo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
    if (head === plan.blogBaseline.head) {
        // 每批最多暂存 200 个路径，避免大量页面使命令参数超过平台的 ARG_MAX 限制。
        for (let index = 0; index < paths.length; index += 200) {
            runGit(blogRepo, ['add', '--', ...paths.slice(index, index + 200)]);
        }
        const staged = runGit(blogRepo, ['diff', '--cached', '--name-only', '-z'], { binary: true }).toString('utf8').split('\0').filter(Boolean).sort();
        if (staged.join('\0') !== paths.slice().sort().join('\0')) fail('Git 暂存路径集合与历史发布计划的精确改动集合不同');
        const stagedBlobs = readGitBlobsBatch(blogRepo, '', paths);
        for (const record of delta) {
            const blob = stagedBlobs.get(record.path);
            if (!blob || sha256(blob) !== record.sha256) fail(`Git 暂存文件内容与计划不同：${record.path}`);
        }
        runGit(blogRepo, ['commit', '-m', message || `content: 发布全历史重写 ${publicationId}`]);
    }
    const commit = runGit(blogRepo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
    defaultVerifyCommittedDelta({ blogRepo, plan, commit });
    return commit;
}
function defaultPrePublishRemote(blogRepo, remoteName) {
    const pushUrl = runGit(blogRepo, ['remote', 'get-url', '--push', remoteName]).stdout;
    const line = runGit(blogRepo, ['ls-remote', '--exit-code', remoteName, 'refs/heads/main']).stdout;
    return { remoteIdentitySha256: stableHash({ remote: remoteName, pushUrl }), remoteOid: line.split(/\s+/)[0].toLowerCase(),
        localHead: runGit(blogRepo, ['rev-parse', 'HEAD']).stdout.toLowerCase(), branch: runGit(blogRepo, ['branch', '--show-current']).stdout };
}
function defaultPushAndVerify({ blogRepo, remoteName, commit }) {
    const before = runGit(blogRepo, ['remote', 'get-url', '--push', remoteName]).stdout;
    const identity = stableHash({ remote: remoteName, pushUrl: before });
    runGit(blogRepo, ['push', remoteName, `${commit}:refs/heads/main`]);
    const after = runGit(blogRepo, ['remote', 'get-url', '--push', remoteName]).stdout;
    if (stableHash({ remote: remoteName, pushUrl: after }) !== identity) fail('推送期间远端身份已变化');
    const remoteLine = runGit(blogRepo, ['ls-remote', '--exit-code', remoteName, 'refs/heads/main']).stdout.split(/\r?\n/)[0] || '';
    const remoteOid = remoteLine.split(/\s+/)[0].toLowerCase();
    if (remoteOid !== commit) fail(`当前远端 main 提交 OID 与发布提交不同：${remoteOid}`);
    return { remoteName, remoteIdentitySha256: identity, remoteVerifiedOid: remoteOid };
}
function loadCommit(loadedPlan) {
    const loaded = strictJsonFile(path.join(loadedPlan.directory, 'commit.json'), '发布提交凭证'); const value = loaded.value;
    const body = clone(value); delete body.commitSha256;
    if (!protocols.hasValidHeader(value, COMMIT_CONTRACT) || value.publicationId !== loadedPlan.plan.publicationId
        || value.planSha256 !== loadedPlan.plan.planSha256 || value.baseHead !== loadedPlan.plan.blogBaseline.head
        || value.exactDeltaSha256 !== loadedPlan.plan.exactDeltaSha256 || !GIT_OID_RE.test(value.publicationCommit || '')
        || !iso(value.committedAt) || value.commitSha256 !== stableHash(body)) fail('发布提交凭证的字段或 SHA 已变化');
    return { receipt: value, fileSha256: loaded.fileSha256 };
}
function publish({ outputRoot, publicationId, blogRepo, remoteName = 'origin', apply = false, message = null } = {}, dependencies = {}) {
    const loaded = loadPlan({ outputRoot, publicationId }); const generation = loadGeneration(loaded, { forPublication: true });
    rejectPartialDailyReplacement(loaded.plan);
    checkCorrectionState(generation);
    validatePublishedTagCatalogs(blogRepo, generation.manifest.files,
        record => readRegular(inside(generation.root, path.posix.join('bundle', record.path), '分类目录检查的生成页面')).bytes, dependencies);
    const reviewReceipt = loadReview(loaded); const activation = loadActivation(loaded); const delta = loaded.plan.files.filter(item => item.operation !== 'unchanged');
    const priorRemotePath = path.join(loaded.directory, 'publication.json');
    const readLiveRemote = (repo, remote) => {
        if (dependencies.liveRemote) return dependencies.liveRemote(repo, remote);
        const url = runGit(repo, ['remote', 'get-url', '--push', remote]).stdout;
        const line = runGit(repo, ['ls-remote', '--exit-code', remote, 'refs/heads/main']).stdout;
        return { remoteIdentitySha256: stableHash({ remote, pushUrl: url }), remoteOid: line.split(/\s+/)[0].toLowerCase() };
    };
    if (fs.existsSync(priorRemotePath)) {
        const existing = loadPublication(loaded); const live = readLiveRemote(blogRepo, remoteName);
        if (live.remoteIdentitySha256 !== existing.receipt.remoteIdentitySha256 || live.remoteOid !== existing.receipt.remoteVerifiedOid) fail('当前远端状态未通过已保存发布凭证的重新核验');
        return { status: 'already-published', receipt: existing.receipt };
    }
    if (reviewReceipt.receipt.reviewProtocolFingerprint !== reviewProtocolFingerprint(dependencies)) {
        fail('历史审查规则已变化；请重新运行审查，复用内容未变的页面检查结果并生成当前批次凭证');
    }
    if (activation.receipt.reviewSha256 !== reviewReceipt.receipt.reviewSha256
        || activation.receipt.generationSha256 !== generation.manifest.generationSha256) fail('页面安装记录未关联当前生成清单和审查凭证');
    for (const record of delta) if ((dependencies.worktreeSha || worktreeSha)(blogRepo, record.path) !== record.sha256) fail(`已安装工作区文件的内容已变化：${record.path}`);
    if (!apply) return { status: 'dry-run', deltaCount: delta.length, baseHead: loaded.plan.blogBaseline.head };
    const preRemote = (dependencies.prePublishRemote || defaultPrePublishRemote)(blogRepo, remoteName);
    if (preRemote.branch !== undefined && preRemote.branch !== 'main') fail('发布要求博客位于 main 分支');
    if (preRemote.remoteIdentitySha256 !== loaded.plan.blogBaseline.remoteIdentitySha256) {
        fail('保存发布基线后，远端提交已前进或远端身份已变化');
    }
    const commitPath = path.join(loaded.directory, 'commit.json');
    let commit;
    let commitReceipt;
    let remote;
    if (preRemote.remoteOid !== loaded.plan.blogBaseline.remoteOid) {
        if (!fs.existsSync(commitPath)) {
            fail('保存发布基线后，远端提交已前进或远端身份已变化');
        }
        const existingCommit = loadCommit(loaded).receipt;
        if (preRemote.remoteOid !== existingCommit.publicationCommit) {
            fail('保存发布基线后，远端提交已前进或远端身份已变化');
        }
        if (preRemote.localHead !== undefined && preRemote.localHead !== existingCommit.publicationCommit) {
            fail('本地 HEAD 与已推送的历史发布提交凭证不一致');
        }
        (dependencies.verifyCommittedDelta || defaultVerifyCommittedDelta)({
            blogRepo, plan: loaded.plan, commit: existingCommit.publicationCommit
        });
        commit = existingCommit.publicationCommit;
        commitReceipt = existingCommit;
        if (commitReceipt.reviewSha256 !== reviewReceipt.receipt.reviewSha256
            || commitReceipt.activationSha256 !== activation.receipt.activationSha256) {
            const commitBody = { ...currentHeader(COMMIT_CONTRACT), publicationId,
                planSha256: loaded.plan.planSha256, reviewSha256: reviewReceipt.receipt.reviewSha256,
                activationSha256: activation.receipt.activationSha256, baseHead: loaded.plan.blogBaseline.head,
                publicationCommit: commit, exactDeltaSha256: loaded.plan.exactDeltaSha256,
                committedAt: dependencies.now?.() || new Date().toISOString() };
            commitReceipt = seal(commitBody, 'commitSha256');
            preserveOriginalRecord(commitPath, COMMIT_CONTRACT);
            atomicReplace(commitPath, prettyBytes(commitReceipt));
        }
        const live = dependencies.liveRemote
            ? dependencies.liveRemote(blogRepo, remoteName)
            : (dependencies.prePublishRemote
                ? dependencies.prePublishRemote(blogRepo, remoteName)
                : readLiveRemote(blogRepo, remoteName));
        if (live.remoteIdentitySha256 !== loaded.plan.blogBaseline.remoteIdentitySha256
            || live.remoteOid !== commit) {
            fail(`当前远端 main 提交 OID 与已记录的发布提交不同：${live.remoteOid}`);
        }
        remote = { remoteName, remoteIdentitySha256: live.remoteIdentitySha256, remoteVerifiedOid: live.remoteOid };
    } else {
        commit = (dependencies.publishGit || defaultPublishGit)({ blogRepo, plan: loaded.plan, publicationId, message });
        if (!GIT_OID_RE.test(String(commit || '').toLowerCase())) fail('发布提交 OID 无效');
        commit = commit.toLowerCase();
        const commitBody = { ...currentHeader(COMMIT_CONTRACT), publicationId,
            planSha256: loaded.plan.planSha256, reviewSha256: reviewReceipt.receipt.reviewSha256,
            activationSha256: activation.receipt.activationSha256, baseHead: loaded.plan.blogBaseline.head,
            publicationCommit: commit, exactDeltaSha256: loaded.plan.exactDeltaSha256,
            committedAt: dependencies.now?.() || new Date().toISOString() };
        commitReceipt = seal(commitBody, 'commitSha256');
        if (!fs.existsSync(commitPath)) writeExact(commitPath, prettyBytes(commitReceipt));
        else {
            commitReceipt = loadCommit(loaded).receipt;
            if (commitReceipt.publicationCommit !== commit) fail('现有提交凭证关联了另一发布任务');
            if (commitReceipt.reviewSha256 !== reviewReceipt.receipt.reviewSha256
                || commitReceipt.activationSha256 !== activation.receipt.activationSha256) {
                commitReceipt = seal(commitBody, 'commitSha256');
                preserveOriginalRecord(commitPath, COMMIT_CONTRACT);
                atomicReplace(commitPath, prettyBytes(commitReceipt));
            }
        }
        checkCorrectionState(generation);
        remote = (dependencies.pushAndVerify || defaultPushAndVerify)({ blogRepo, remoteName, commit });
        if (remote.remoteVerifiedOid !== commit || !SHA_RE.test(remote.remoteIdentitySha256 || '')) fail('推送未返回已实时核验的远端身份和提交 OID');
    }
    const body = { ...currentHeader(PUBLICATION_CONTRACT), publicationId,
        planSha256: loaded.plan.planSha256, reviewSha256: reviewReceipt.receipt.reviewSha256,
        activationSha256: activation.receipt.activationSha256, commitSha256: commitReceipt.commitSha256,
        publicationCommit: commit, remoteName: remote.remoteName || remoteName,
        remoteIdentitySha256: remote.remoteIdentitySha256, remoteVerifiedOid: remote.remoteVerifiedOid,
        remoteVerifiedAt: dependencies.now?.() || new Date().toISOString(), exactDeltaSha256: loaded.plan.exactDeltaSha256 };
    if (!iso(body.remoteVerifiedAt)) fail('远端核验时间无效'); const receipt = seal(body, 'publicationSha256');
    writeExact(priorRemotePath, prettyBytes(receipt)); return { status: 'published', receipt, filename: priorRemotePath };
}
function activateAndPublish(options = {}, dependencies = {}) {
    if (options.apply !== true) return publish({ ...options, apply: false }, dependencies);
    return withManagedBlogPublicationLock(options.blogRepo, () => {
        activate({ ...options, apply: true }, dependencies);
        return publish({ ...options, apply: true }, dependencies);
    }, dependencies);
}
function loadPublication(loadedPlan) {
    const loaded = strictJsonFile(path.join(loadedPlan.directory, 'publication.json'), '远端发布凭证'); const value = loaded.value;
    const body = clone(value); delete body.publicationSha256;
    const generation = loadGeneration(loadedPlan).manifest;
    const review = loadReview(loadedPlan).receipt;
    const activation = loadActivation(loadedPlan).receipt;
    const commit = loadCommit(loadedPlan).receipt;
    if (!protocols.hasValidHeader(value, PUBLICATION_CONTRACT) || value.publicationId !== loadedPlan.plan.publicationId
        || value.planSha256 !== loadedPlan.plan.planSha256 || value.remoteVerifiedOid !== value.publicationCommit
        || !GIT_OID_RE.test(value.publicationCommit || '') || !SHA_RE.test(value.remoteIdentitySha256 || '')
        || value.exactDeltaSha256 !== loadedPlan.plan.exactDeltaSha256
        || value.remoteName !== loadedPlan.plan.blogBaseline.remoteName
        || value.remoteIdentitySha256 !== loadedPlan.plan.blogBaseline.remoteIdentitySha256
        || activation.generationSha256 !== generation.generationSha256
        || activation.reviewSha256 !== review.reviewSha256
        || commit.reviewSha256 !== review.reviewSha256
        || commit.activationSha256 !== activation.activationSha256
        || value.reviewSha256 !== review.reviewSha256
        || value.activationSha256 !== activation.activationSha256
        || value.commitSha256 !== commit.commitSha256
        || value.publicationCommit !== commit.publicationCommit
        || !iso(value.remoteVerifiedAt) || value.publicationSha256 !== stableHash(body)) fail('历史发布凭证与生成、审查、激活或提交记录不一致');
    return { receipt: value, fileSha256: loaded.fileSha256 };
}
const gitPublication = require('./git-publication-primitives.js');
const PORTAL_RENAME_SLUGS = gitPublication.PORTAL_RENAME_SLUGS;

function portalRenameUrlAliases(pushUrl) {
    return gitPublication.portalRenameUrlAliases(pushUrl);
}

function liveRemoteIdentityMatches(live, expectedIdentity, remoteName) {
    return gitPublication.liveRemoteIdentityMatches(live, expectedIdentity, remoteName, stableHash);
}

function readGitBlobsBatch(blogRepo, commitOid, filePaths) {
    return gitPublication.readGitBlobsBatch(blogRepo, filePaths, {
        commitOid: commitOid === undefined ? null : commitOid,
        chunkSize: GIT_BLOBS_BATCH_CHUNK_SIZE,
        spawnSyncImpl: childProcess.spawnSync,
        timeout: 120000,
        env: buildChildProcessEnv(
            { LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
            VCS_CHILD_ENV_KEYS
        ),
        onError: fail
    });
}

function verifyLiveRemoteAncestryAndBlobs({ blogRepo, remoteName, live, publication, plan, dependencies = {} }) {
    let resolvedLive = live;
    if (!liveRemoteIdentityMatches(resolvedLive, publication.remoteIdentitySha256, remoteName)) {
        // 若调用方注入的 liveRemote 未带 pushUrl，且 blogRepo 存在，尝试补读一次 pushUrl 做改名别名核对。
        if (!resolvedLive?.pushUrl && blogRepo && fs.existsSync(blogRepo)) {
            try {
                const pushUrl = runGit(blogRepo, ['remote', 'get-url', '--push', remoteName]).stdout;
                resolvedLive = { ...resolvedLive, pushUrl };
            } catch (_) {}
        }
        if (!liveRemoteIdentityMatches(resolvedLive, publication.remoteIdentitySha256, remoteName)) {
            fail('当前远端状态已不同于凭证记录');
        }
    }
    const liveOid = String(resolvedLive?.remoteOid || '').toLowerCase();
    const pubOid = String(publication.remoteVerifiedOid || '').toLowerCase();
    if (liveOid === pubOid) return;
    if (!GIT_OID_RE.test(liveOid) || !GIT_OID_RE.test(pubOid)) {
        fail('当前远端状态已不同于凭证记录');
    }
    const isAncestor = typeof dependencies.isAncestor === 'function'
        ? dependencies.isAncestor(blogRepo, pubOid, liveOid)
        : (childProcess.spawnSync('git', ['-C', blogRepo, 'merge-base', '--is-ancestor', pubOid, liveOid], {
            encoding: 'utf8',
            timeout: 30000
        }).status === 0);
    if (!isAncestor) {
        fail('当前远端状态已不同于凭证记录');
    }
    const files = Array.isArray(plan?.files) ? plan.files : [];
    if (typeof dependencies.gitBlob === 'function') {
        for (const file of files) {
            const bytes = dependencies.gitBlob(blogRepo, liveOid, file.path);
            if (!bytes || sha256(bytes) !== file.sha256) {
                fail(`当前远端状态已修改已发布目标文件：${file.path}`);
            }
        }
        return;
    }
    const blobs = readGitBlobsBatch(blogRepo, liveOid, files.map(file => file.path));
    for (const file of files) {
        const bytes = blobs.get(file.path);
        if (!bytes || sha256(bytes) !== file.sha256) {
            fail(`当前远端状态已修改已发布目标文件：${file.path}`);
        }
    }
}

function status({ outputRoot, publicationId, liveRemote = true, blogRepo = null, remoteName = 'origin' } = {}, dependencies = {}) {
    let loaded;
    try { loaded = loadPlan({ outputRoot, publicationId }); }
    catch (error) { return { ...protocols.recordHeader(STATUS_CONTRACT, STATUS_CONTRACT), publicationId, phase: 'absent', complete: false,
        blockers: [{ code: 'plan-missing-or-invalid', detail: error.message }] }; }
    const stages = {}; const blockers = [];
    const probe = (name, loader, missingCode) => {
        try { stages[name] = { complete: true, ...loader() }; return true; }
        catch (error) { stages[name] = { complete: false, error: error.message }; blockers.push({ code: missingCode }); return false; }
    };
    const generationOk = probe('generation', () => ({ sha256: loadGeneration(loaded).manifest.generationSha256 }), 'generation-incomplete');
    const reviewOk = generationOk && probe('review', () => ({ sha256: loadReview(loaded).receipt.reviewSha256 }), 'review-incomplete');
    const activationOk = reviewOk && probe('activation', () => ({ sha256: loadActivation(loaded).receipt.activationSha256 }), 'activation-incomplete');
    let publication = null; const publicationOk = activationOk && probe('publication', () => {
        publication = loadPublication(loaded).receipt;
        if (liveRemote) {
            if (!blogRepo) fail('实时核验远端状态需要 blogRepo');
            const live = (dependencies.liveRemote || ((repo, remote) => {
                const url = runGit(repo, ['remote', 'get-url', '--push', remote]).stdout;
                const line = runGit(repo, ['ls-remote', '--exit-code', remote, 'refs/heads/main']).stdout;
                return { remoteName: remote, pushUrl: url, remoteIdentitySha256: stableHash({ remote, pushUrl: url }), remoteOid: line.split(/\s+/)[0].toLowerCase() };
            }))(blogRepo, remoteName);
            verifyLiveRemoteAncestryAndBlobs({
                blogRepo,
                remoteName,
                live,
                publication,
                plan: loaded.plan,
                dependencies
            });
        }
        return { sha256: publication.publicationSha256, remoteVerifiedOid: publication.remoteVerifiedOid, liveVerified: Boolean(liveRemote) };
    }, 'publication-incomplete');
    let pagesDeployVerified = false;
    let webVerified = false;
    const onlinePath = path.join(loaded.directory, 'online-verification.json');
    if (fs.existsSync(onlinePath)) {
        try {
            const online = strictJsonFile(onlinePath, '在线网页核验记录').value;
            const matchesPublication = online.publicationId === loaded.plan.publicationId
                && Boolean(
                    publication
                    && online.remoteVerifiedOid
                    && online.remoteVerifiedOid === publication.remoteVerifiedOid
                    && online.planSha256 === loaded.plan.planSha256
                );
            if (matchesPublication) {
                pagesDeployVerified = online.pagesDeployVerified === true;
                webVerified = online.webVerified === true && (online.pageEvidenceVersion === undefined
                    || require('./publication-web-evidence').hasPageCoverage(online, loaded.plan.files));
                stages.onlineVerification = {
                    complete: pagesDeployVerified && webVerified,
                    pagesDeployVerified,
                    webVerified,
                    checked: Number.isInteger(online.checked) ? online.checked : 0,
                    ok: Number.isInteger(online.ok) ? online.ok : 0,
                    failed: Number.isInteger(online.failed) ? online.failed : 0,
                    verifiedAt: online.verifiedAt || online.createdAt || null
                };
            } else {
                stages.onlineVerification = { complete: false, error: '在线核验记录与当前发布事务或远端 OID 不一致' };
            }
        } catch (error) {
            stages.onlineVerification = { complete: false, error: error.message };
        }
    }
    const visual = { status: loaded.plan.visualDisposition.mode, complete: false, audited: true,
        dispositionSha256: loaded.plan.visualDisposition.dispositionSha256,
        reason: loaded.plan.visualDisposition.reason };
    const terminalVisualException = ['excluded', 'waived'].includes(visual.status);
    if (!terminalVisualException) blockers.push({ code: 'visual-disposition-incomplete' });
    if (publicationOk && !liveRemote) blockers.push({ code: 'live-remote-not-verified' });
    if (publicationOk && !pagesDeployVerified) blockers.push({ code: 'pages-deploy-not-verified' });
    if (publicationOk && !webVerified) blockers.push({ code: 'web-not-verified' });
    const onlineVerified = pagesDeployVerified && webVerified;
    const complete = publicationOk && liveRemote && terminalVisualException && onlineVerified;
    const phase = complete ? `published-with-visual-${visual.status}` : !generationOk ? 'planned'
        : !reviewOk ? 'generated' : !activationOk ? 'reviewed' : !publicationOk ? 'activated'
            : !liveRemote ? 'awaiting-live-remote-verification'
                : !terminalVisualException ? 'awaiting-visual-disposition'
                    : 'awaiting-online-verification';
    return { ...protocols.recordHeader(STATUS_CONTRACT, STATUS_CONTRACT), publicationId, phase, complete,
        pagesDeployVerified, webVerified, planSha256: loaded.plan.planSha256,
        publicationPlanSha256: loaded.plan.planSha256, rewritePlanSha256: loaded.plan.authorityProof.plan.planSha256,
        retainedPages: { status: 'retained-unchanged', count: loaded.plan.retainedPages.length,
            setSha256: loaded.plan.retainedPageSetSha256 }, visual, stages, blockers };
}

module.exports = {
    verifiesReviewReuse: true,
    archivedDailyAggregates, PLAN_CONTRACT, GENERATION_CONTRACT, REVIEW_CONTRACT, ACTIVATION_INTENT_CONTRACT, ACTIVATION_CONTRACT,
    COMMIT_CONTRACT, PUBLICATION_CONTRACT, VISUAL_DISPOSITION_CONTRACT, STATUS_CONTRACT,
    CACHE_PROOFS_CONTRACT, BASELINE_REBASE_CONTRACT,
    DEFAULT_HISTORY_REVIEW_CONCURRENCY, MAX_HISTORY_REVIEW_CONCURRENCY, SHARED_REVIEW_CHECKPOINTS_DIRNAME,
    STANDING_NO_VISUALS_POLICY_REASON, STANDING_NO_VISUALS_POLICY_CREATED_AT,
    UUID_RE, HistoricalDirectPublicationError, stableHash, safeRelative, validatePublishedTagCatalogs,
    normalizeVisualDisposition, buildVisualDisposition, buildStandingWaiveVisualDisposition,
    historicalSourceVersionProof, extractPublicationSourceMetadataProof,
    buildConferencePublicationFigureContexts, buildSanitizedReviewPaper, deriveGenerationReviewMetadata,
    loadDirectAuthority,
    buildPlan, validatePlan, writePlan, loadPlan, replan, changedPathsBetweenCommits,
    generate, loadGeneration, reviewProtocolImplementationFiles, reviewProtocolFingerprint,
    semanticReviewProtocol, historicalReviewConcurrency, sharedReviewCheckpointDir,
    defaultHugoGate, defaultSemanticReview,
    deterministicPublishMarkdownIssues, runAuthoritativeMarkdownGateBatch, runHugoRenderedHtmlGate,
    deterministicReview, review, loadReview, activate, loadActivation, publish, loadPublication, status,
    defaultBlogState, defaultGitBlob, readGitTreeModes, readGitBlobsBatch,
    defaultValidateActivatedWorktree, defaultValidateActivationRecovery,
    blogCommonDirectory, withBlogPublicationLock, withManagedBlogPublicationLock,
    defaultPrePublishRemote, defaultPublishGit, defaultPushAndVerify, defaultVerifyCommittedDelta,
    loadCommit, activateAndPublish
};
