'use strict';

// 根据直接来源重写运行生成每日、会议和会议任务汇总。
// 本模块不使用页面对应表或旧调度器，不读取旧页面正文和抓取器当前数据，
// 也不请求网络或模型。

const crypto = require('node:crypto');
const {tagCatalogIdentity}=require('./tag-catalog.js');
const path = require('node:path');
const planApi = require('./historical-direct-rewrite-plan.js');
const runnerApi = require('./historical-direct-rewrite-runner.js');
const directPages = require('./historical-direct-page-staging.js');
const freshArxiv = require('./fresh-arxiv-rewrite-source.js');
const conferencePageMappingsApi = require('./historical-conference-page-projections.js');
const { parseAnalysis } = require('../utils.js');
const { writeImmutableFile } = require('./immutable-file.js');
const tagRules = require('./tag-rules.js').getDefaultTagRules();
const codec = require('./protocol-codec');
const { recordHeaderFor: readRecordHeader } = require('./workflow-record-format');

const CONTRACT = codec.contract('historical-direct-aggregate');
const PROJECTION_CONTRACT = codec.contract('historical-direct-aggregate-projection');
const SCOPED_PROJECTION_CONTRACT = 'historical-direct-aggregate-projection-scoped-v1';
const SHA_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PAGE_KEY_RE = /^page:[a-f0-9]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONFERENCE_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONFERENCE_TASK_KEY_RE = /^task-[a-z0-9._-]+$/;
const TASK_RENDERER = codec.contract('historical-conference-task-reader-facing');
const RETAIN_UNCHANGED_REASON = 'frozen-summary-has-no-direct-paper-members';
const OUT_OF_SCOPE_RETAINED_REASON = 'out-of-scope-page-retained-unchanged';
const VALID_SCOPED_INVENTORY_KINDS = new Set([
    'paper', 'daily-summary', 'conference-summary', 'conference-task', 'unknown', 'unknown-index'
]);
const { withReaderProofReadScope } = require('./reader-proof-read-scope.js');

class HistoricalDirectAggregateError extends Error {
    constructor(message) {
        super(`Historical direct aggregate rejected: ${message}`);
        this.name = 'HistoricalDirectAggregateError';
        this.code = 'HISTORICAL_DIRECT_AGGREGATE_INTEGRITY';
    }
}
const fail = message => { throw new HistoricalDirectAggregateError(message); };
function recordHeaderFor(value, family) {
    try { return readRecordHeader(value, family); }
    catch (error) { fail(`format header invalid: ${error.message}`); }
}
const validSha = value => SHA_RE.test(String(value || ''));
const clone = value => structuredClone(value);
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    return value;
}
const stableHash = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const prettyBytes = value => Buffer.from(`${JSON.stringify(canonical(value), null, 2)}\n`, 'utf8');
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function exact(value, fields, label) {
    if (!plain(value)) fail(`${label} must be an object`);
    const actual = Object.keys(value).sort(); const expected = [...fields].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        fail(`${label} has unknown or missing fields`);
    }
}
function text(value, label, maximum = 50000) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > maximum
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) fail(`${label} must be bounded trimmed text`);
    return value;
}
function safeRoot(value, label, create = false) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) fail(`${label} must be an absolute directory`);
    return conferencePageMappingsApi.safeDirectory(value, label, create);
}
function inside(root, target, label) {
    if (typeof target !== 'string' || !path.isAbsolute(target)) fail(`${label} must be an absolute path`);
    const resolved = path.resolve(target); const relative = path.relative(root, resolved);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) fail(`${label} escapes configured root`);
    return resolved;
}
function readJson(filename, label, maximum = 128 * 1024 * 1024) {
    try { return conferencePageMappingsApi.readStableJson(filename, label, maximum); }
    catch (error) {
        if (error instanceof HistoricalDirectAggregateError) throw error;
        fail(`${label} is unreadable: ${error.message}`);
    }
}
function validUrl(value, label) {
    if (value === null) return null;
    let url;
    try { url = new URL(value); } catch { fail(`${label} is invalid`); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail(`${label} is unsafe`);
    return url.href;
}
function internalUrl(value, label) {
    const href = validUrl(value, label);
    if (!href) fail(`${label} is required`);
    const url = new URL(href); return `${url.pathname}${url.pathname.endsWith('/') ? '' : '/'}`;
}
function uuidFromHash(value) {
    const bytes = Buffer.from(sha256(value).slice(0, 32), 'hex');
    bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function projectionOutputPage(page, label) {
    exact(page, ['pageKey', 'path', 'primaryUrl', 'previousContentSha256'], label);
    if (!PAGE_KEY_RE.test(page.pageKey) || typeof page.path !== 'string' || !/^content\/posts\/[A-Za-z0-9._/-]+\.md$/.test(page.path)
        || !validSha(page.previousContentSha256)) fail(`${label} is invalid`);
    return { pageKey: page.pageKey, path: page.path, primaryUrl: validUrl(page.primaryUrl, `${label}.primaryUrl`),
        previousContentSha256: page.previousContentSha256 };
}
function projectionConferenceTaskPage(page, label) {
    exact(page, ['pageKey', 'path', 'primaryUrl', 'previousContentSha256', 'conferenceKey', 'legacyTaskKey',
        'displayLabel', 'requiredPaperIds', 'requiredPageKeys', 'membershipEvidence', 'status',
        'rendererSupport', 'publicationDisposition', 'reason'], label);
    const output = projectionOutputPage({ pageKey: page.pageKey, path: page.path, primaryUrl: page.primaryUrl,
        previousContentSha256: page.previousContentSha256 }, label);
    if (output.primaryUrl === null || path.posix.normalize(output.path) !== output.path || output.path.split('/').includes('..')
        || !CONFERENCE_KEY_RE.test(String(page.conferenceKey || ''))
        || !CONFERENCE_TASK_KEY_RE.test(String(page.legacyTaskKey || ''))
        || text(page.displayLabel, `${label}.displayLabel`, 200) === ''
        || !Array.isArray(page.requiredPaperIds) || !page.requiredPaperIds.length
        || new Set(page.requiredPaperIds).size !== page.requiredPaperIds.length
        || page.requiredPaperIds.some(value => typeof value !== 'string' || !value)
        || !Array.isArray(page.requiredPageKeys) || !page.requiredPageKeys.length
        || new Set(page.requiredPageKeys).size !== page.requiredPageKeys.length
        || page.requiredPageKeys.some(value => !PAGE_KEY_RE.test(String(value || '')))
        || !plain(page.membershipEvidence)
        || Object.keys(page.membershipEvidence).sort().join('\0') !== [...Object.keys(recordHeaderFor(page.membershipEvidence,
            'frozen-conference-task-link-topology')), 'inventoryPageSha256', 'links', 'linkSetSha256'].sort().join('\0')
        || !validSha(page.membershipEvidence.inventoryPageSha256)
        || !validSha(page.membershipEvidence.linkSetSha256)
        || page.status !== 'planned' || !codec.isContract(page.rendererSupport, 'historical-conference-task-reader-facing')
        || page.publicationDisposition !== 'rewrite' || page.reason !== null) {
        fail(`${label} support state is invalid`);
    }
    if (!Array.isArray(page.membershipEvidence.links) || page.membershipEvidence.links.some(link => !plain(link)
        || Object.keys(link).sort().join('\0') !== ['ordinal', 'targetPageKey', 'targetRawSha256', 'targetRecordSha256'].sort().join('\0'))) {
        fail(`${label} membership evidence is invalid`);
    }
    return { ...output, conferenceKey: page.conferenceKey, legacyTaskKey: page.legacyTaskKey,
        displayLabel: page.displayLabel, requiredPaperIds: page.requiredPaperIds.slice().sort(),
        requiredPageKeys: page.requiredPageKeys.slice().sort(), membershipEvidence: clone(page.membershipEvidence),
        status: 'planned', rendererSupport: page.rendererSupport, publicationDisposition: 'rewrite', reason: null };
}
function conferenceTaskCoverageFor(taskPages, inventoryPageSetSha256) {
    if (!Array.isArray(taskPages) || !validSha(inventoryPageSetSha256)) fail('conference task coverage inputs are invalid');
    const conferences = [...new Set(taskPages.map(page => page.conferenceKey))].sort().map(conferenceKey => {
        const pages = taskPages.filter(page => page.conferenceKey === conferenceKey);
        return { conferenceKey, total: pages.length, planned: pages.length, supported: pages.length,
            taskPageSetSha256: stableHash(pages) };
    });
    return {
        status: 'complete',
        rendererSupport: taskPages.length ? taskPages[0].rendererSupport : 'not-required',
        publicationReady: true,
        reason: null,
        total: taskPages.length,
        pending: 0,
        unsupported: 0,
        planned: taskPages.length,
        supported: taskPages.length,
        inventoryPageSetSha256,
        taskPageSetSha256: stableHash(taskPages),
        conferences,
        conferenceSetSha256: stableHash(conferences)
    };
}
function projectionRetainedPage(page, label) {
    exact(page, ['pageKey', 'path', 'primaryUrl', 'previousContentSha256', 'kind', 'scope',
        'publicationDisposition', 'reason'], label);
    const output = projectionOutputPage({ pageKey: page.pageKey, path: page.path, primaryUrl: page.primaryUrl,
        previousContentSha256: page.previousContentSha256 }, label);
    if (page.kind !== 'daily-summary' || !plain(page.scope) || page.scope.type !== 'daily'
        || !DATE_RE.test(String(page.scope.key || '')) || page.publicationDisposition !== 'retain-unchanged'
        || page.reason !== RETAIN_UNCHANGED_REASON) fail(`${label} retain-unchanged disposition is invalid`);
    return { ...output, kind: page.kind, scope: clone(page.scope), publicationDisposition: 'retain-unchanged',
        reason: RETAIN_UNCHANGED_REASON };
}
function isValidInventoryScope(scope, { allowUnknownNullKey = false } = {}) {
    if (!plain(scope) || typeof scope.type !== 'string' || !scope.type) return false;
    if (allowUnknownNullKey && (scope.type === 'unknown' || scope.type === 'conflict')) {
        return scope.key === null || (typeof scope.key === 'string' && scope.key.length > 0);
    }
    return typeof scope.key === 'string' && scope.key.length > 0;
}
function projectionOutOfScopeRetainedPage(page, label) {
    exact(page, ['pageKey', 'path', 'primaryUrl', 'previousContentSha256', 'kind', 'scope',
        'publicationDisposition', 'reason'], label);
    const output = projectionOutputPage({ pageKey: page.pageKey, path: page.path, primaryUrl: page.primaryUrl,
        previousContentSha256: page.previousContentSha256 }, label);
    if (!VALID_SCOPED_INVENTORY_KINDS.has(page.kind)
        || !isValidInventoryScope(page.scope, { allowUnknownNullKey: true })
        || page.publicationDisposition !== 'retain-unchanged'
        || page.reason !== OUT_OF_SCOPE_RETAINED_REASON) {
        fail(`${label} out-of-scope retain-unchanged disposition is invalid`);
    }
    return { ...output, kind: page.kind, scope: { type: page.scope.type, key: page.scope.key },
        publicationDisposition: 'retain-unchanged', reason: OUT_OF_SCOPE_RETAINED_REASON };
}
function normalizeInventoryForAggregateProjection(value, plan, { allowScopedUnknown = false } = {}) {
    if (!plain(value) || !validSha(value.ledgerSha256) || !validSha(value.pageSetSha256) || !Array.isArray(value.pages)
        || stableHash(value.pages) !== value.pageSetSha256) {
        fail('aggregate projection inventory is invalid or page-set hash drifted');
    }
    if (value.ledgerSha256 !== plan.inventory.ledgerSha256 || value.pageSetSha256 !== plan.inventory.pageSetSha256) {
        fail('aggregate projection inventory differs from direct plan');
    }
    const allowedKinds = allowScopedUnknown
        ? VALID_SCOPED_INVENTORY_KINDS
        : new Set(['paper', 'daily-summary', 'conference-summary', 'conference-task']);
    const seen = new Set();
    return value.pages.map((page, index) => {
        if (!plain(page) || !PAGE_KEY_RE.test(String(page.pageId || '')) || seen.has(page.pageId)
            || typeof page.path !== 'string' || !/^content\/posts\/[A-Za-z0-9._/-]+\.md$/.test(page.path)
            || !validSha(page.contentSha256)
            || !isValidInventoryScope(page.scope, { allowUnknownNullKey: allowScopedUnknown })
            || typeof page.cohortDate !== 'string'
            || !allowedKinds.has(page.kind)) {
            fail(`aggregate projection inventory page ${index} is invalid`);
        }
        if (page.kind === 'conference-task' && !allowScopedUnknown && (page.scope.type !== 'conference'
            || !CONFERENCE_KEY_RE.test(page.scope.key) || !CONFERENCE_TASK_KEY_RE.test(String(page.legacyTaskKey || '')))) {
            fail(`aggregate projection inventory conference task page ${index} is invalid`);
        }
        seen.add(page.pageId);
        const isValidConferenceTask = page.kind === 'conference-task'
            && page.scope.type === 'conference'
            && CONFERENCE_KEY_RE.test(page.scope.key)
            && CONFERENCE_TASK_KEY_RE.test(String(page.legacyTaskKey || ''));
        const taskTags = isValidConferenceTask ? page.legacy?.tags : null;
        const taskLinks = isValidConferenceTask ? page.outboundPostLinks : null;
        if (page.kind === 'conference-task' && !allowScopedUnknown && (!Array.isArray(taskTags) || taskTags.length !== 1
            || !Array.isArray(taskLinks))) fail(`aggregate projection inventory conference task identity ${index} is invalid`);
        const hasCompleteTaskFields = isValidConferenceTask && Array.isArray(taskTags) && taskTags.length === 1 && Array.isArray(taskLinks);
        return { pageKey: page.pageId, path: page.path, primaryUrl: validUrl(page.primaryUrl, `inventory page ${page.pageId} URL`),
            previousContentSha256: page.contentSha256, kind: page.kind, scope: { type: page.scope.type, key: page.scope.key },
            cohortDate: page.cohortDate, ...(hasCompleteTaskFields ? {
                legacyTaskKey: page.legacyTaskKey, displayLabel: text(taskTags[0], `conference task ${index} label`, 200),
                outboundPostLinks: clone(taskLinks)
            } : {}) };
    });
}
function cohortEntries(plan, scope, key) {
    const papers = plan.queue.filter(item => item.pages.some(page => page.scope.type === scope && page.scope.key === key));
    if (!papers.length) fail(`${scope}:${key} has no projected direct papers`);
    const pageKeys = papers.flatMap(item => item.pages.filter(page => page.scope.type === scope && page.scope.key === key)
        .map(page => page.pageKey)).sort();
    if (!pageKeys.length || new Set(pageKeys).size !== pageKeys.length) fail(`${scope}:${key} projected pages are invalid`);
    return { requiredPaperIds: papers.map(item => item.paperId).sort(), requiredPageKeys: pageKeys };
}

// 新增的工作台身份只能补齐既有日更。不能把本轮新增论文单独当作全日成员。
function assertCompleteWorkbenchDays(plan) {
    const { WORKBENCH_MAPPING } = require('./historical-daily-primary-arxiv-binding');
    const dates = new Set(plan.projectedPages.filter(p => p.mapping === WORKBENCH_MAPPING).map(p => p.scope.key));
    if (dates.size && plan.uncoveredFrozenPaperPages.some(p => p.scope.type === 'daily' && dates.has(p.scope.key))) {
        fail('工作台增补计划仍缺少同日原成员，禁止单独汇总或发布');
    }
}

// 这里不读任何正文字节。只把冻结清单压缩成保留输出的
// 路由/SHA 元数据，动手前绑到直接计划上。
function buildAggregateProjection({ plan, inventory, scoped = false, arxivOnly = false, mode = null } = {}) {
    if (mode !== null && mode !== 'full-scope' && mode !== 'scoped-subset') {
        fail(`unsupported aggregate projection mode: ${mode}`);
    }
    const isScoped = scoped === true || arxivOnly === true || mode === 'scoped-subset';
    const normalizedPlan = planApi.normalizePlan(plan);
    assertCompleteWorkbenchDays(normalizedPlan);
    if (normalizedPlan.wholeConference && !isScoped) fail('整会计划必须使用 scoped 投影');
    if (normalizedPlan.selectedConferencePaperIds && (!isScoped || mode === 'full-scope')) {
        fail('选篇会议计划仅允许 scoped 投影，保留原会议汇总与任务页');
    }
    if (arxivOnly === true && normalizedPlan.queue.some(item => item.route.kind !== 'arxiv-fresh-fetch')) {
        fail('arxivOnly aggregate projection requires an arXiv-only direct rewrite plan');
    }
    const pages = normalizeInventoryForAggregateProjection(inventory, normalizedPlan, { allowScopedUnknown: isScoped });
    const dailyKeys = [...new Set(normalizedPlan.projectedPages.filter(page => page.scope.type === 'daily').map(page => page.scope.key))].sort();
    const conferenceKeys = normalizedPlan.selectedConferencePaperIds ? [] : [...new Set(normalizedPlan.projectedPages.filter(page => page.scope.type === 'conference').map(page => page.scope.key))].sort();
    const conferenceKeySet = new Set(conferenceKeys);
    const build = (scope, key, kind) => {
        const target = pages.filter(page => page.kind === kind && page.scope.type === scope && page.scope.key === key);
        if (target.length !== 1) fail(`${scope}:${key} must have exactly one retained aggregate output page`);
        if (scope === 'daily' && (!DATE_RE.test(key) || target[0].cohortDate !== key)) fail(`daily:${key} output projection date drifted`);
        const members = cohortEntries(normalizedPlan, scope, key);
        return { scope, key, outputPage: projectionOutputPage({ pageKey: target[0].pageKey, path: target[0].path, primaryUrl: target[0].primaryUrl, previousContentSha256: target[0].previousContentSha256 }, `${scope}:${key} output page`), ...members };
    };
    const daily = dailyKeys.map(key => build('daily', key, 'daily-summary'));
    const conference = conferenceKeys.map(key => build('conference', key, 'conference-summary'));
    const paperByPageKey = new Map(normalizedPlan.queue.flatMap(item => item.pages.map(page => [page.pageKey, item])));
    const eligibleTaskInventoryPages = pages.filter(page => page.kind === 'conference-task'
        && (!isScoped || conferenceKeySet.has(page.scope.key)));
    const conferenceTaskPages = eligibleTaskInventoryPages.map(page => {
        if (!Array.isArray(page.outboundPostLinks) || !page.legacyTaskKey || !page.displayLabel) {
            fail(`conference task ${page.pageKey} lacks valid identity or outbound links`);
        }
        const links = page.outboundPostLinks.filter(link => plain(link) && link.status === 'resolved'
            && PAGE_KEY_RE.test(String(link.targetPageId || '')) && paperByPageKey.has(link.targetPageId)
            && paperByPageKey.get(link.targetPageId).pages.some(projected => projected.pageKey === link.targetPageId
                && projected.scope.type === 'conference' && projected.scope.key === page.scope.key))
            .map(link => ({ ordinal: link.ordinal, targetPageKey: link.targetPageId,
                targetRecordSha256: link.targetRecordSha256, targetRawSha256: link.targetRawSha256 }))
            .sort((left, right) => left.ordinal - right.ordinal);
        const requiredPageKeys = [...new Set(links.map(link => link.targetPageKey))].sort();
        const requiredPaperIds = [...new Set(requiredPageKeys.map(pageKey => paperByPageKey.get(pageKey).paperId))].sort();
        if (!requiredPageKeys.length || links.some(link => !Number.isSafeInteger(link.ordinal) || link.ordinal < 1
            || !validSha(link.targetRecordSha256) || !validSha(link.targetRawSha256))) {
            fail(`conference task ${page.pageKey} has no complete frozen link-topology membership`);
        }
        return projectionConferenceTaskPage({ pageKey: page.pageKey, path: page.path, primaryUrl: page.primaryUrl,
            previousContentSha256: page.previousContentSha256, conferenceKey: page.scope.key,
            legacyTaskKey: page.legacyTaskKey, displayLabel: page.displayLabel, requiredPaperIds, requiredPageKeys,
            membershipEvidence: { ...codec.recordHeader(codec.contract('frozen-conference-task-link-topology'), 'frozen-conference-task-link-topology'),
                inventoryPageSha256: page.previousContentSha256, links,
                linkSetSha256: stableHash(links) }, status: 'planned', rendererSupport: TASK_RENDERER,
            publicationDisposition: 'rewrite', reason: null }, `conference task ${page.pageKey}`);
    }).sort((left, right) => left.pageKey.localeCompare(right.pageKey));
    const conferenceTaskCoverage = conferenceTaskCoverageFor(conferenceTaskPages, normalizedPlan.inventory.pageSetSha256);
    const inventoryPageKeys = pages.map(page => page.pageKey).sort();
    const inventoryPageKeySet = new Set(inventoryPageKeys);
    if (isScoped) {
        const plannedPaperKeys = normalizedPlan.projectedPages.map(page => page.pageKey);
        const missingPlannedPaperKeys = plannedPaperKeys.filter(pageKey => !inventoryPageKeySet.has(pageKey));
        if (missingPlannedPaperKeys.length) {
            fail(`scoped aggregate projection has planned paper pages missing from inventory: ${missingPlannedPaperKeys.join(', ')}`);
        }
        const inScopePageKeys = [...new Set([
            ...plannedPaperKeys,
            ...daily.map(item => item.outputPage.pageKey),
            ...conference.map(item => item.outputPage.pageKey),
            ...conferenceTaskPages.map(page => page.pageKey)
        ])].sort();
        const inScopeKeySet = new Set(inScopePageKeys);
        const retainedPages = [];
        const outOfScopeRetainedPages = pages
            .filter(page => !inScopeKeySet.has(page.pageKey))
            .map(page => projectionOutOfScopeRetainedPage({
                pageKey: page.pageKey,
                path: page.path,
                primaryUrl: page.primaryUrl,
                previousContentSha256: page.previousContentSha256,
                kind: page.kind,
                scope: page.scope,
                publicationDisposition: 'retain-unchanged',
                reason: OUT_OF_SCOPE_RETAINED_REASON
            }, `out-of-scope retained page ${page.pageKey}`))
            .sort((left, right) => left.pageKey.localeCompare(right.pageKey));
        if (normalizedPlan.selectedConferencePaperIds
            && planApi.retainedPageDigest(outOfScopeRetainedPages) !== normalizedPlan.selectedRetainedSha256) {
            fail('选篇会议计划保留范围与冻结清单不一致');
        }
        const coveredPageKeys = [...new Set([
            ...inScopePageKeys,
            ...outOfScopeRetainedPages.map(page => page.pageKey)
        ])].sort();
        const outOfScopeRetainedPageSetSha256 = stableHash(outOfScopeRetainedPages);
        const pageCoverage = {
            projectionMode: 'scoped-subset',
            inventoryPageCount: inventoryPageKeys.length,
            inScopePageCount: inScopePageKeys.length,
            outOfScopeRetainedPageCount: outOfScopeRetainedPages.length,
            coveredPageCount: coveredPageKeys.length,
            paperPageCount: normalizedPlan.projectedPages.length,
            aggregatePageCount: daily.length + conference.length,
            conferenceTaskPageCount: conferenceTaskPages.length,
            retainedUnchangedPageCount: retainedPages.length,
            uncoveredPageKeys: inventoryPageKeys.filter(pageKey => !coveredPageKeys.includes(pageKey)),
            inScopePageSetSha256: stableHash(inScopePageKeys),
            outOfScopeRetainedPageSetSha256,
            coveredPageSetSha256: stableHash(coveredPageKeys),
            publicationReady: false
        };
        pageCoverage.publicationReady = pageCoverage.uncoveredPageKeys.length === 0
            && pageCoverage.coveredPageCount === pageCoverage.inventoryPageCount
            && pageCoverage.inScopePageCount + pageCoverage.outOfScopeRetainedPageCount === pageCoverage.inventoryPageCount;
        const body = {
            contract: SCOPED_PROJECTION_CONTRACT,
            version: 1,
            projectionMode: 'scoped-subset',
            planSha256: normalizedPlan.planSha256,
            inventory: clone(normalizedPlan.inventory),
            daily,
            dailySetSha256: stableHash(daily),
            conference,
            conferenceSetSha256: stableHash(conference),
            conferenceTaskPages,
            conferenceTaskPageSetSha256: stableHash(conferenceTaskPages),
            conferenceTaskCoverage,
            conferenceTaskCoverageSha256: stableHash(conferenceTaskCoverage),
            retainedPages,
            retainedPageSetSha256: stableHash(retainedPages),
            outOfScopeRetainedPages,
            outOfScopeRetainedPageSetSha256,
            pageCoverage,
            pageCoverageSha256: stableHash(pageCoverage)
        };
        if (normalizedPlan.wholeConference) require('./historical-whole-conference').verifyProjection(normalizedPlan, body);
        return { ...body, projectionSha256: stableHash(body) };
    }
    const selectedAggregatePageKeys = new Set([...daily, ...conference].map(item => item.outputPage.pageKey));
    const retainedPages = pages.filter(page => ['daily-summary', 'conference-summary'].includes(page.kind)
        && !selectedAggregatePageKeys.has(page.pageKey)).map(page => projectionRetainedPage({
        pageKey: page.pageKey, path: page.path, primaryUrl: page.primaryUrl,
        previousContentSha256: page.previousContentSha256, kind: page.kind, scope: page.scope,
        publicationDisposition: 'retain-unchanged', reason: RETAIN_UNCHANGED_REASON
    }, `retained page ${page.pageKey}`)).sort((left, right) => left.pageKey.localeCompare(right.pageKey));
    const coveredPageKeys = [...new Set([...normalizedPlan.projectedPages.map(page => page.pageKey),
        ...daily.map(item => item.outputPage.pageKey), ...conference.map(item => item.outputPage.pageKey),
        ...conferenceTaskPages.map(page => page.pageKey), ...retainedPages.map(page => page.pageKey)])].sort();
    const pageCoverage = { inventoryPageCount: inventoryPageKeys.length, coveredPageCount: coveredPageKeys.length,
        paperPageCount: normalizedPlan.projectedPages.length, aggregatePageCount: daily.length + conference.length,
        conferenceTaskPageCount: conferenceTaskPages.length, retainedUnchangedPageCount: retainedPages.length,
        uncoveredPageKeys: inventoryPageKeys.filter(pageKey => !coveredPageKeys.includes(pageKey)),
        coveredPageSetSha256: stableHash(coveredPageKeys), publicationReady: false };
    pageCoverage.publicationReady = pageCoverage.uncoveredPageKeys.length === 0
        && pageCoverage.coveredPageCount === pageCoverage.inventoryPageCount;
    const body = { ...codec.recordHeader(PROJECTION_CONTRACT, 'historical-direct-aggregate-projection'), planSha256: normalizedPlan.planSha256,
        inventory: clone(normalizedPlan.inventory), daily, dailySetSha256: stableHash(daily),
        conference, conferenceSetSha256: stableHash(conference), conferenceTaskPages,
        conferenceTaskPageSetSha256: stableHash(conferenceTaskPages), conferenceTaskCoverage,
        conferenceTaskCoverageSha256: stableHash(conferenceTaskCoverage), retainedPages,
        retainedPageSetSha256: stableHash(retainedPages), pageCoverage,
        pageCoverageSha256: stableHash(pageCoverage) };
    return { ...body, projectionSha256: stableHash(body) };
}
function normalizeAggregateProjection(value, plan) {
    const normalizedPlan = planApi.normalizePlan(plan);
    assertCompleteWorkbenchDays(normalizedPlan);
    const isScoped = value?.contract === SCOPED_PROJECTION_CONTRACT;
    const header = isScoped
        ? { contract: SCOPED_PROJECTION_CONTRACT, version: 1 }
        : recordHeaderFor(value, 'historical-direct-aggregate-projection');
    if (isScoped) {
        if (value.version !== 1 || value.projectionMode !== 'scoped-subset') {
            fail('scoped direct aggregate projection header is invalid');
        }
        exact(value, ['contract', 'version', 'projectionMode', 'planSha256', 'inventory', 'daily', 'dailySetSha256',
            'conference', 'conferenceSetSha256', 'conferenceTaskPages', 'conferenceTaskPageSetSha256',
            'conferenceTaskCoverage', 'conferenceTaskCoverageSha256', 'retainedPages', 'retainedPageSetSha256',
            'outOfScopeRetainedPages', 'outOfScopeRetainedPageSetSha256',
            'pageCoverage', 'pageCoverageSha256', 'projectionSha256'], 'scoped direct aggregate projection');
    } else {
        exact(value, [...Object.keys(header), 'planSha256', 'inventory', 'daily', 'dailySetSha256',
            'conference', 'conferenceSetSha256', 'conferenceTaskPages', 'conferenceTaskPageSetSha256',
            'conferenceTaskCoverage', 'conferenceTaskCoverageSha256', 'retainedPages', 'retainedPageSetSha256',
            'pageCoverage', 'pageCoverageSha256', 'projectionSha256'], 'direct aggregate projection');
    }
    if (value.planSha256 !== normalizedPlan.planSha256
        || !plain(value.inventory) || Object.keys(value.inventory).sort().join('\0') !== ['ledgerSha256', 'pageSetSha256'].join('\0')
        || value.inventory.ledgerSha256 !== normalizedPlan.inventory.ledgerSha256
        || value.inventory.pageSetSha256 !== normalizedPlan.inventory.pageSetSha256 || !Array.isArray(value.daily)
        || !Array.isArray(value.conference) || !Array.isArray(value.conferenceTaskPages) || !Array.isArray(value.retainedPages)
        || (isScoped && (!Array.isArray(value.outOfScopeRetainedPages) || !validSha(value.outOfScopeRetainedPageSetSha256)))
        || !validSha(value.dailySetSha256) || !validSha(value.conferenceSetSha256)
        || !validSha(value.conferenceTaskPageSetSha256) || !validSha(value.conferenceTaskCoverageSha256)
        || !validSha(value.retainedPageSetSha256) || !validSha(value.pageCoverageSha256)
        || !validSha(value.projectionSha256)) fail('direct aggregate projection envelope is invalid');
    assertCompleteWorkbenchDays(normalizedPlan);
    if (normalizedPlan.wholeConference) require('./historical-whole-conference').verifyProjection(normalizedPlan, value);
    if (normalizedPlan.selectedConferencePaperIds && (!isScoped || value.conferenceTaskPages.length
        || value.retainedPages.length || value.daily.length || value.conference.length)) {
        fail('选篇会议投影不能改写汇总或任务页');
    }
    const seenPages = new Set();
    const normalizeCohort = (item, index, scope) => {
        exact(item, ['scope', 'key', 'outputPage', 'requiredPaperIds', 'requiredPageKeys'], `${scope}[${index}]`);
        if (item.scope !== scope || typeof item.key !== 'string' || (scope === 'daily' && !DATE_RE.test(item.key))
            || !Array.isArray(item.requiredPaperIds) || !item.requiredPaperIds.length || !Array.isArray(item.requiredPageKeys)
            || !item.requiredPageKeys.length) fail(`${scope}[${index}] is invalid`);
        const outputPage = projectionOutputPage(item.outputPage, `${scope}[${index}].outputPage`);
        if (seenPages.has(outputPage.pageKey)) fail('aggregate output page is duplicated');
        seenPages.add(outputPage.pageKey);
        const expected = cohortEntries(normalizedPlan, scope, item.key);
        const paperIds = item.requiredPaperIds.slice().sort(); const pageKeys = item.requiredPageKeys.slice().sort();
        if (new Set(paperIds).size !== paperIds.length || new Set(pageKeys).size !== pageKeys.length
            || paperIds.join('\0') !== expected.requiredPaperIds.join('\0') || pageKeys.join('\0') !== expected.requiredPageKeys.join('\0')) {
            fail(`${scope}:${item.key} membership differs from direct plan`);
        }
        return { scope, key: item.key, outputPage, requiredPaperIds: paperIds, requiredPageKeys: pageKeys };
    };
    const daily = value.daily.map((item, index) => normalizeCohort(item, index, 'daily')).sort((a, b) => a.key.localeCompare(b.key));
    const conference = value.conference.map((item, index) => normalizeCohort(item, index, 'conference')).sort((a, b) => a.key.localeCompare(b.key));
    const conferenceTaskPages = value.conferenceTaskPages.map((item, index) =>
        projectionConferenceTaskPage(item, `conferenceTaskPages[${index}]`));
    if (new Set(conferenceTaskPages.map(item => item.pageKey)).size !== conferenceTaskPages.length
        || new Set(conferenceTaskPages.map(item => item.path)).size !== conferenceTaskPages.length
        || conferenceTaskPages.some((item, index) => index && conferenceTaskPages[index - 1].pageKey.localeCompare(item.pageKey) >= 0)
        || stableHash(conferenceTaskPages) !== value.conferenceTaskPageSetSha256) {
        fail('conference task page coverage is duplicate, unsorted, or hash-drifted');
    }
    const expectedTaskCoverage = conferenceTaskCoverageFor(conferenceTaskPages, normalizedPlan.inventory.pageSetSha256);
    if (!plain(value.conferenceTaskCoverage)
        || stableHash(value.conferenceTaskCoverage) !== value.conferenceTaskCoverageSha256
        || stableHash(value.conferenceTaskCoverage) !== stableHash(expectedTaskCoverage)) {
        fail('conference task coverage report drifted');
    }
    for (const task of conferenceTaskPages) {
        const expectedPageKeys = [...new Set(normalizedPlan.queue.filter(item => task.requiredPaperIds.includes(item.paperId))
            .flatMap(item => item.pages.filter(page => page.scope.type === 'conference' && page.scope.key === task.conferenceKey)
                .map(page => page.pageKey)).filter(pageKey => task.requiredPageKeys.includes(pageKey)))].sort();
        const expectedPaperIds = [...new Set(task.requiredPageKeys.map(pageKey => normalizedPlan.queue.find(item =>
            item.pages.some(page => page.pageKey === pageKey && page.scope.type === 'conference'
                && page.scope.key === task.conferenceKey))?.paperId))].sort();
        if (expectedPageKeys.join('\0') !== task.requiredPageKeys.join('\0')
            || expectedPaperIds.some(value => !value) || expectedPaperIds.join('\0') !== task.requiredPaperIds.join('\0')
            || !codec.isContract(task.membershipEvidence.contract, 'frozen-conference-task-link-topology')
            || !Array.isArray(task.membershipEvidence.links)
            || stableHash(task.membershipEvidence.links) !== task.membershipEvidence.linkSetSha256
            || task.membershipEvidence.inventoryPageSha256 !== task.previousContentSha256) {
            fail(`conference task ${task.pageKey} membership differs from direct plan or frozen topology`);
        }
    }
    const retainedPages = value.retainedPages.map((item, index) => projectionRetainedPage(item, `retainedPages[${index}]`));
    if (new Set(retainedPages.map(item => item.pageKey)).size !== retainedPages.length
        || retainedPages.some((item, index) => index && retainedPages[index - 1].pageKey.localeCompare(item.pageKey) >= 0)
        || stableHash(retainedPages) !== value.retainedPageSetSha256) fail('retained page dispositions are duplicate, unsorted, or hash-drifted');
    const expectedDailyKeys = [...new Set(normalizedPlan.projectedPages.filter(page => page.scope.type === 'daily')
        .map(page => page.scope.key))].sort();
    const expectedConferenceKeys = normalizedPlan.selectedConferencePaperIds ? [] : [...new Set(normalizedPlan.projectedPages.filter(page => page.scope.type === 'conference')
        .map(page => page.scope.key))].sort();
    if (daily.some((item, index) => index && daily[index - 1].key >= item.key)
        || conference.some((item, index) => index && conference[index - 1].key >= item.key)
        || daily.map(item => item.key).join('\0') !== expectedDailyKeys.join('\0')
        || conference.map(item => item.key).join('\0') !== expectedConferenceKeys.join('\0')
        || stableHash(daily) !== value.dailySetSha256 || stableHash(conference) !== value.conferenceSetSha256) {
        fail('direct aggregate projection cohort coverage, ordering, or hash drifted');
    }
    if (isScoped) {
        const outOfScopeRetainedPages = value.outOfScopeRetainedPages.map((item, index) =>
            projectionOutOfScopeRetainedPage(item, `outOfScopeRetainedPages[${index}]`));
        if (normalizedPlan.selectedConferencePaperIds
            && planApi.retainedPageDigest(outOfScopeRetainedPages) !== normalizedPlan.selectedRetainedSha256) {
            fail('选篇会议投影的保留范围发生变化');
        }
        if (new Set(outOfScopeRetainedPages.map(item => item.pageKey)).size !== outOfScopeRetainedPages.length
            || outOfScopeRetainedPages.some((item, index) => index && outOfScopeRetainedPages[index - 1].pageKey.localeCompare(item.pageKey) >= 0)
            || stableHash(outOfScopeRetainedPages) !== value.outOfScopeRetainedPageSetSha256) {
            fail('out-of-scope retained page dispositions are duplicate, unsorted, or hash-drifted');
        }
        const inScopePageKeys = [...new Set([
            ...normalizedPlan.projectedPages.map(page => page.pageKey),
            ...daily.map(item => item.outputPage.pageKey),
            ...conference.map(item => item.outputPage.pageKey),
            ...conferenceTaskPages.map(page => page.pageKey)
        ])].sort();
        const inScopeKeySet = new Set(inScopePageKeys);
        if (outOfScopeRetainedPages.some(page => inScopeKeySet.has(page.pageKey))) {
            fail('out-of-scope retained pages overlap with in-scope planned or aggregate pages');
        }
        const coveredPageKeys = [...new Set([
            ...inScopePageKeys,
            ...retainedPages.map(page => page.pageKey),
            ...outOfScopeRetainedPages.map(page => page.pageKey)
        ])].sort();
        const expectedCoverage = {
            projectionMode: 'scoped-subset',
            inventoryPageCount: value.pageCoverage?.inventoryPageCount,
            inScopePageCount: inScopePageKeys.length,
            outOfScopeRetainedPageCount: outOfScopeRetainedPages.length,
            coveredPageCount: coveredPageKeys.length,
            paperPageCount: normalizedPlan.projectedPages.length,
            aggregatePageCount: daily.length + conference.length,
            conferenceTaskPageCount: conferenceTaskPages.length,
            retainedUnchangedPageCount: retainedPages.length,
            uncoveredPageKeys: [],
            inScopePageSetSha256: stableHash(inScopePageKeys),
            outOfScopeRetainedPageSetSha256: value.outOfScopeRetainedPageSetSha256,
            coveredPageSetSha256: stableHash(coveredPageKeys),
            publicationReady: true
        };
        if (!plain(value.pageCoverage)
            || value.pageCoverage.inventoryPageCount !== coveredPageKeys.length
            || value.pageCoverage.inScopePageCount + value.pageCoverage.outOfScopeRetainedPageCount !== coveredPageKeys.length
            || stableHash(value.pageCoverage) !== value.pageCoverageSha256
            || stableHash(value.pageCoverage) !== stableHash(expectedCoverage)) {
            fail('scoped aggregate projection page coverage drifted');
        }
        const body = {
            ...header,
            projectionMode: 'scoped-subset',
            planSha256: value.planSha256,
            inventory: clone(value.inventory),
            daily,
            dailySetSha256: value.dailySetSha256,
            conference,
            conferenceSetSha256: value.conferenceSetSha256,
            conferenceTaskPages,
            conferenceTaskPageSetSha256: value.conferenceTaskPageSetSha256,
            conferenceTaskCoverage: clone(value.conferenceTaskCoverage),
            conferenceTaskCoverageSha256: value.conferenceTaskCoverageSha256,
            retainedPages,
            retainedPageSetSha256: value.retainedPageSetSha256,
            outOfScopeRetainedPages,
            outOfScopeRetainedPageSetSha256: value.outOfScopeRetainedPageSetSha256,
            pageCoverage: clone(value.pageCoverage),
            pageCoverageSha256: value.pageCoverageSha256
        };
        if (stableHash(body) !== value.projectionSha256) fail('scoped direct aggregate projection self-SHA drifted');
        return { ...body, projectionSha256: value.projectionSha256 };
    }
    const coveredPageKeys = [...new Set([...normalizedPlan.projectedPages.map(page => page.pageKey),
        ...daily.map(item => item.outputPage.pageKey), ...conference.map(item => item.outputPage.pageKey),
        ...conferenceTaskPages.map(page => page.pageKey), ...retainedPages.map(page => page.pageKey)])].sort();
    const expectedCoverage = { inventoryPageCount: value.pageCoverage?.inventoryPageCount,
        coveredPageCount: coveredPageKeys.length, paperPageCount: normalizedPlan.projectedPages.length,
        aggregatePageCount: daily.length + conference.length, conferenceTaskPageCount: conferenceTaskPages.length,
        retainedUnchangedPageCount: retainedPages.length, uncoveredPageKeys: [],
        coveredPageSetSha256: stableHash(coveredPageKeys), publicationReady: true };
    if (!plain(value.pageCoverage) || value.pageCoverage.inventoryPageCount !== coveredPageKeys.length
        || stableHash(value.pageCoverage) !== value.pageCoverageSha256
        || stableHash(value.pageCoverage) !== stableHash(expectedCoverage)) fail('aggregate projection full-page coverage drifted');
    const body = { ...header, planSha256: value.planSha256,
        inventory: clone(value.inventory), daily, dailySetSha256: value.dailySetSha256,
        conference, conferenceSetSha256: value.conferenceSetSha256, conferenceTaskPages,
        conferenceTaskPageSetSha256: value.conferenceTaskPageSetSha256,
        conferenceTaskCoverage: clone(value.conferenceTaskCoverage),
        conferenceTaskCoverageSha256: value.conferenceTaskCoverageSha256,
        retainedPages, retainedPageSetSha256: value.retainedPageSetSha256,
        pageCoverage: clone(value.pageCoverage), pageCoverageSha256: value.pageCoverageSha256 };
    if (stableHash(body) !== value.projectionSha256) fail('direct aggregate projection self-SHA drifted');
    return { ...body, projectionSha256: value.projectionSha256 };
}
function writeAggregateProjection({ root, outputName, projection, plan } = {}) {
    if (!planApi.SAFE_NAME_RE.test(String(outputName || ''))) fail('direct aggregate projection output name is unsafe');
    const normalizedPlan = planApi.normalizePlan(plan);
    const normalized = normalizeAggregateProjection(projection, normalizedPlan);
    const directory = safeRoot(root, 'direct aggregate projection root', true);
    const filename = path.join(directory, outputName);
    const bytes = prettyBytes(normalized);
    const status = writeImmutableFile(filename, bytes, message => fail(`${message}: ${filename}`));
    const stored = conferencePageMappingsApi.readStableFile(filename, 'direct aggregate projection');
    if (!stored.bytes.equals(bytes)) fail(`写入后的汇总页面对应记录与预期字节不一致：${filename}`);
    return { status, filename, fileSha256: stored.fileSha256, projection: normalized };
}

function exactRegistryEntry(entry, item) {
    exact(entry, ['paperId', 'runId', 'route', 'projectionSha256', 'status', 'source', 'analysis', 'staging',
        'attempts', 'latestError', 'updatedAt', ...(Object.hasOwn(entry || {}, 'analysisRecovery') ? ['analysisRecovery'] : [])], `direct execution registry ${item.paperId}`);
    // 留下的恢复元数据必须和 readAnalysis 从磁盘重放的终局凭证一致；
    // 看不懂的凭证不许扔。
    if (Object.hasOwn(entry, 'analysisRecovery')) {
        exact(entry.analysisRecovery, ['filename', 'fileSha256', 'recoverySha256', 'recordSha256', 'updatedAt'], `${item.paperId} retained recovery receipt`);
        if (!entry.analysis?.recovery || stableHash(entry.analysisRecovery) !== stableHash(entry.analysis.recovery)) {
            fail(`${item.paperId} retained recovery receipt differs from completed analysis`);
        }
    }
    if (entry.paperId !== item.paperId || entry.runId !== item.runId || entry.route !== item.route.kind
        || entry.projectionSha256 !== item.projectionSha256 || !Number.isSafeInteger(entry.attempts) || entry.attempts < 0
        || typeof entry.updatedAt !== 'string' || Number.isNaN(Date.parse(entry.updatedAt))) fail(`${item.paperId} execution registry entry drifted`);
    return clone(entry);
}
function expectedSource(entry, item) {
    if (item.route.kind === 'arxiv-fresh-fetch') {
        const hasSourceVersion = Object.hasOwn(entry.source || {}, 'sourceVersion');
        exact(entry.source, ['kind', 'paperId', 'generation', 'sourceId', 'textSha256', 'structuredArtifactsSha256', 'pdfSha256', 'sourceManifestSha256',
            'sourceBinding', 'sourceRunIdentitySha256', 'sourceSnapshotSha256', ...(hasSourceVersion ? ['sourceVersion'] : [])], `${item.paperId} arXiv source`);
        if (entry.source.kind !== item.route.kind || entry.source.paperId !== item.paperId || !Number.isSafeInteger(entry.source.generation)
            || entry.source.generation < 1 || !validSha(entry.source.textSha256) || !validSha(entry.source.pdfSha256)
            || !validSha(entry.source.structuredArtifactsSha256) || typeof entry.source.sourceId !== 'string' || !entry.source.sourceId
            || !validSha(entry.source.sourceManifestSha256) || !validSha(entry.source.sourceRunIdentitySha256)
            || !validSha(entry.source.sourceSnapshotSha256)) fail(`${item.paperId} arXiv source descriptor is invalid`);
        const sourceBinding = planApi.normalizeFreshArxivSourceBinding(item, entry.source.sourceBinding);
        if (sourceBinding.generation !== entry.source.generation || sourceBinding.textSha256 !== entry.source.textSha256
            || sourceBinding.pdfSha256 !== entry.source.pdfSha256 || sourceBinding.sourceManifestSha256 !== entry.source.sourceManifestSha256
            || planApi.directSourceRunIdentity(item, sourceBinding) !== entry.source.sourceRunIdentitySha256) {
            fail(`${item.paperId} arXiv source descriptor drifted`);
        }
        if (/v[1-9]\d*$/i.test(entry.source.sourceId) !== hasSourceVersion) {
            fail(`${item.paperId} historical arXiv source ID/disclosure presence drifted`);
        }
        if (hasSourceVersion) {
            const normalized = freshArxiv.normalizeHistoricalVersionIdentity(entry.source.sourceVersion, item.route.arxivId);
            if (normalized.selectedSourceId !== entry.source.sourceId) {
                fail(`${item.paperId} historical arXiv version differs from the analyzed source ID`);
            }
            return { ...clone(entry.source), sourceVersion: normalized };
        }
        return clone(entry.source);
    }
    exact(entry.source, ['kind', 'paperId', 'sourceId', 'pdfSha256', 'textSha256', 'structuredArtifactsSha256', 'sourceSnapshotSha256'], `${item.paperId} conference source`);
    if (entry.source.kind !== item.route.kind || entry.source.paperId !== item.paperId || !validSha(entry.source.pdfSha256)
        || !validSha(entry.source.textSha256) || !validSha(entry.source.structuredArtifactsSha256)
        || typeof entry.source.sourceId !== 'string' || !entry.source.sourceId || !validSha(entry.source.sourceSnapshotSha256)) fail(`${item.paperId} conference source descriptor is invalid`);
    return clone(entry.source);
}
function expectedArtifact(entry, item, source) {
    const analysisFields = ['directory', 'analysisFileSha256', 'analysisRecordSha256', 'sourceSnapshotSha256'];
    if (Object.hasOwn(entry.analysis || {}, 'recovery')) analysisFields.push('recovery');
    exact(entry.analysis, analysisFields, `${item.paperId} analysis record`);
    exact(entry.staging, ['directory', 'stagingBindingSha256', 'analysisArtifact', 'pageStaging'], `${item.paperId} staging record`);
    if (typeof entry.analysis.directory !== 'string' || !validSha(entry.analysis.analysisFileSha256)
        || !validSha(entry.analysis.analysisRecordSha256) || entry.analysis.sourceSnapshotSha256 !== source.sourceSnapshotSha256
        || typeof entry.staging.directory !== 'string' || !validSha(entry.staging.stagingBindingSha256)
        || !plain(entry.staging.analysisArtifact)) fail(`${item.paperId} execution/staging record is invalid`);
    if (entry.analysis.recovery) {
        exact(entry.analysis.recovery, ['filename', 'fileSha256', 'recoverySha256', 'recordSha256', 'updatedAt'],
            `${item.paperId} analysis recovery receipt`);
        if (typeof entry.analysis.recovery.filename !== 'string' || !path.isAbsolute(entry.analysis.recovery.filename)
            || !validSha(entry.analysis.recovery.fileSha256) || !validSha(entry.analysis.recovery.recoverySha256)
            || !validSha(entry.analysis.recovery.recordSha256)
            || Number.isNaN(Date.parse(entry.analysis.recovery.updatedAt || ''))
            || new Date(entry.analysis.recovery.updatedAt).toISOString() !== entry.analysis.recovery.updatedAt) {
            fail(`${item.paperId} analysis recovery receipt is invalid`);
        }
    }
    const required = ['paperId', 'runId', 'route', 'analysisFileSha256', 'analysisRecordSha256', 'sourceSnapshotSha256'];
    if (item.route.kind === 'arxiv-fresh-fetch') required.push('sourceGeneration', 'sourceManifestSha256',
        'sourceTextSha256', 'sourcePdfSha256', 'sourceRunIdentitySha256');
    exact(entry.staging.analysisArtifact, required, `${item.paperId} staging analysis artifact`);
    const artifact = clone(entry.staging.analysisArtifact);
    if (artifact.paperId !== item.paperId || artifact.runId !== item.runId || artifact.route !== item.route.kind
        || artifact.analysisFileSha256 !== entry.analysis.analysisFileSha256 || artifact.analysisRecordSha256 !== entry.analysis.analysisRecordSha256
        || artifact.sourceSnapshotSha256 !== source.sourceSnapshotSha256) fail(`${item.paperId} staging analysis artifact drifted`);
    if (item.route.kind === 'arxiv-fresh-fetch' && (artifact.sourceGeneration !== source.generation
        || artifact.sourceManifestSha256 !== source.sourceManifestSha256 || artifact.sourceTextSha256 !== source.textSha256
        || artifact.sourcePdfSha256 !== source.pdfSha256 || artifact.sourceRunIdentitySha256 !== source.sourceRunIdentitySha256)) {
        fail(`${item.paperId} staging source generation drifted`);
    }
    exact(entry.staging.pageStaging, ['manifestSha256', 'rendererImplementationSha256', 'pageSetSha256', 'assetSetSha256'], `${item.paperId} page staging receipt`);
    if (!validSha(entry.staging.pageStaging.manifestSha256) || !validSha(entry.staging.pageStaging.rendererImplementationSha256)
        || !validSha(entry.staging.pageStaging.pageSetSha256) || !validSha(entry.staging.pageStaging.assetSetSha256)) {
        fail(`${item.paperId} page staging receipt is invalid`);
    }
    return artifact;
}
function readAnalysis(entry, item, artifact, executionRoot, source) {
    const directory = inside(executionRoot, entry.analysis.directory, `${item.paperId} analysis directory`);
    const sourceSegment = item.route.kind === 'arxiv-fresh-fetch' ? artifact.sourceRunIdentitySha256 : 'conference-local';
    if (directory !== path.join(executionRoot, item.runId, sourceSegment)) fail(`${item.paperId} analysis directory differs from direct route`);
    const loaded = readJson(path.join(directory, 'analysis.json'), `${item.paperId} direct analysis`);
    if (loaded.fileSha256 !== artifact.analysisFileSha256 || stableHash(loaded.value) !== artifact.analysisRecordSha256) {
        fail(`${item.paperId} direct analysis bytes drifted from staging artifact`);
    }
    if (entry.analysis.recovery) {
        const recovery = runnerApi.readAnalysisRecovery({ executionDirectory: directory, item, sourceDescriptor: source });
        const expected = entry.analysis.recovery;
        if (recovery.filename !== expected.filename || recovery.fileSha256 !== expected.fileSha256
            || recovery.recoverySha256 !== expected.recoverySha256 || recovery.recordSha256 !== expected.recordSha256
            || recovery.updatedAt !== expected.updatedAt) fail(`${item.paperId} analysis recovery receipt drifted`);
    }
    const analysis = loaded.value;
    if (!plain(analysis) || text(analysis.title, `${item.paperId} analysis title`, 2000) === ''
        || typeof analysis.analysis !== 'string' || !analysis.analysis.trim()
        || typeof analysis.apiReaderArticle !== 'string' || !analysis.apiReaderArticle.trim()
        || !validSha(analysis.apiReaderArticleSha256)
        || analysis.apiReaderArticleSha256 !== sha256(Buffer.from(analysis.apiReaderArticle, 'utf8'))) {
        fail(`${item.paperId} direct analysis/Reader proof is incomplete`);
    }
    const versionIdentitySha256 = source.sourceVersion?.identitySha256 || null;
    const analysisVersionSha256 = analysis.freshRewriteProvenance?.sourceVersionIdentitySha256 || null;
    const manifestVersionSha256 = analysis.analysisManifest?.freshRewriteProvenance?.sourceVersionIdentitySha256 || null;
    if (analysisVersionSha256 !== versionIdentitySha256 || manifestVersionSha256 !== versionIdentitySha256) {
        fail(`${item.paperId} analysis provenance does not bind its historical arXiv version identity`);
    }
    const parsed = parseAnalysis(analysis.analysis);
    const score = Number(parsed?.score); const labels = Array.isArray(parsed?.tags) ? parsed.tags.slice() : [];
    if (!Number.isFinite(score) || score < 0 || score > 10 || !text(String(parsed?.summary || '').trim(), `${item.paperId} core summary`, 20000)
        || !parsed?.tagValidation?.valid || !parsed.primaryTaskTag || !parsed.primaryMethodTag || labels.length < 3) {
        fail(`${item.paperId} direct canonical analysis cannot supply aggregate fields`);
    }
    const tagValidationResult = parsed.tagValidation;
    if (tagValidationResult.registryVersion !== tagRules.registryVersion
        || tagValidationResult.registrySha256 !== tagRules.registrySha256) {
        fail(`论文 ${item.paperId} 的分析所用标签词表版本或 SHA 与当前词表不一致。`);
    }
    const articleHeading = analysis.apiReaderArticle.match(/^#{1,6}\s+([^\n]+)$/m)?.[1]?.trim();
    const readerTitle = text(String(analysis.apiReaderPlan?.readerTitle || articleHeading || analysis.title).trim(),
        `${item.paperId} Reader title`, 500);
    const documentType = text(String(parsed.documentType || '').trim(), `${item.paperId} document type`, 100);
    const rankBucket = text(String(parsed.rankBucket || '').trim(), `${item.paperId} rank bucket`, 100);
    const authors = analysis.apiReaderAuthors?.authors;
    if (!Array.isArray(authors) || !authors.length || authors.some(author => !plain(author)
        || typeof author.name !== 'string' || !author.name.trim() || !Array.isArray(author.affiliations)
        || !author.affiliations.length || author.affiliations.some(value => typeof value !== 'string' || !value.trim()))) {
        fail(`${item.paperId} Reader author/affiliation projection is invalid`);
    }
    const resources = analysis.apiReaderResources?.resources;
    if (!Array.isArray(resources) || resources.some(resource => !plain(resource)
        || typeof resource.type !== 'string'
        || !(resource.status === null || typeof resource.status === 'string'
            || Number.isSafeInteger(resource.status))
        || typeof resource.availability !== 'string' || typeof (resource.finalUrl || resource.originalUrl) !== 'string')) {
        fail(`${item.paperId} Reader resource projection is invalid`);
    }
    const scoringRubric = require('./scoring-rubric.js');
    const isUnifiedRubric = scoringRubric.isUnifiedRubric(parsed.scoringRubricVersion);
    const dimDefs = isUnifiedRubric ? [
        ['创新性', parsed.innovationScore, 10], ['技术严谨性', parsed.technicalRigorScore, 10],
        ['实验充分性', parsed.experimentalSufficiencyScore, 10], ['清晰度', parsed.clarityScore, 10],
        ['影响力', parsed.impactScore, 10], ['开源', parsed.openSourceScore, 10],
        ['可复现性', parsed.reproducibilityScore, 10], ['工程/实践价值', parsed.engineeringScore, 10]
    ] : [
        ['创新性', parsed.innovationScore, 2], ['技术严谨性', parsed.technicalRigorScore, 1.5],
        ['实验充分性', parsed.experimentalSufficiencyScore, 1.5], ['清晰度', parsed.clarityScore, 1],
        ['影响力', parsed.impactScore, 1.5], ['开源', parsed.openSourceScore, 1.5],
        ['可复现性', parsed.reproducibilityScore, 0.5], ['工程/实践价值', parsed.engineeringScore, 1.5]
    ];
    const scoreDimensions = dimDefs.map(([label, value, max]) => ({ label, value: Number(value), max }));
    if (scoreDimensions.some(dimension => !Number.isFinite(dimension.value))) fail(`${item.paperId} eight-dimensional score is incomplete`);
    return { analysis, analysisFileSha256: loaded.fileSha256, analysisRecordSha256: stableHash(analysis),
        readerArticleSha256: analysis.apiReaderArticleSha256, title: analysis.title.trim(), readerTitle,
        summary: parsed.summary.trim(), score, scoringRubricVersion: parsed.scoringRubricVersion || null,
        documentType, rankBucket, scoreDimensions,
        labels: labels.map(label => label.replace(/^#/, '')).sort(), primaryTaskLabel: parsed.primaryTaskTag.replace(/^#/, ''),
        primaryMethodLabel: parsed.primaryMethodTag.replace(/^#/, ''),
        authors: authors.map(author => ({ name: author.name.trim(), affiliations: author.affiliations.map(value => value.trim()) })),
        resources: resources.map(resource => ({ type: resource.type,
            status: resource.status === null ? '未取得 HTTP 状态' : String(resource.status),
            availability: resource.availability, url: resource.finalUrl || resource.originalUrl })),
        tagMetadata: { selectionContract: tagRules.selectionContract,
            registryVersion: tagRules.registryVersion, registrySha256: tagRules.registrySha256 } };
}
function loadStagedMember(options) {
    return readStagedMember(options, planApi.replayDirectStagingBinding);
}
function readStagedMember({ plan, registryEntry, item, stagingRoot, executionRoot,
    freshArxivSourceRoot = null, publicationMetadataRoot = null, readPublicationMetadata = null,
    currentRendererImplementationSha256, pdfLayoutCache = null }, replayBinding) {
    const entry = exactRegistryEntry(registryEntry, item);
    require('./historical-review-obligation').requireCurrent(executionRoot, item.runId, item.paperId,
        entry.analysis?.analysisFileSha256);
    if (entry.status !== 'staged') fail(`${item.paperId} is not staged; aggregate requires complete cohort staging`);
    if (!validSha(currentRendererImplementationSha256)
        || entry.staging?.pageStaging?.rendererImplementationSha256 !== currentRendererImplementationSha256) {
        fail(`${item.paperId} staged renderer is not current; direct page restaging is required`);
    }
    const source = expectedSource(entry, item); const artifact = expectedArtifact(entry, item, source);
    const directory = inside(stagingRoot, entry.staging.directory, `${item.paperId} staging directory`);
    const { routeDirectory, rendererDirectory, analysisBoundDirectory } = directPages.stagingDirectories({
        stagingRoot, item, sourceDescriptor: source,
        rendererImplementationSha256: currentRendererImplementationSha256,
        analysisRecordSha256: artifact.analysisRecordSha256 });
    if (directory !== routeDirectory && directory !== rendererDirectory && directory !== analysisBoundDirectory) {
        fail(`${item.paperId} staging directory differs from direct route/renderer`);
    }
    const loaded = readJson(path.join(directory, 'staging-input.json'), `${item.paperId} staging input`);
    const stage = loaded.value;
    const stageHeader = require('./workflow-record-format').recordHeaderFor(stage, 'historical-direct-rewrite-staging');
    exact(stage, [...Object.keys(stageHeader), 'paperId', 'runId', 'analysisArtifact', 'publicationSource',
        'stagingBinding', 'stagingBindingSha256'], `${item.paperId} staging input`);
    if (stage.paperId !== item.paperId || stage.runId !== item.runId
        || stableHash(stage.analysisArtifact) !== stableHash(artifact) || !validSha(stage.stagingBindingSha256)
        || stage.stagingBindingSha256 !== stableHash(stage.stagingBinding) || entry.staging.stagingBindingSha256 !== stage.stagingBindingSha256) {
        fail(`${item.paperId} staging input drifted from execution registry`);
    }
    const expectedBinding = replayBinding({ plan, item, paperId: item.paperId, analysisArtifact: artifact,
        sourceBinding: item.route.kind === 'arxiv-fresh-fetch' ? source.sourceBinding : null, storedBinding: stage.stagingBinding });
    if (stableHash(stage.stagingBinding) !== stableHash(expectedBinding)) fail(`${item.paperId} staging binding cannot replay direct source contract`);
    const publicationSource = directPages.publicationSourceProof(item, source, stage.publicationSource);
    if (publicationSource?.metadataSidecar) {
        if (typeof freshArxivSourceRoot !== 'string' || !path.isAbsolute(freshArxivSourceRoot)
            || typeof publicationMetadataRoot !== 'string' || !path.isAbsolute(publicationMetadataRoot)) {
            fail(`${item.paperId} aggregate cannot replay its official metadata sidecar`);
        }
        const readSidecar = readPublicationMetadata
            || require('./historical-arxiv-publication-metadata.js').readPublicationMetadata;
        const replayed = readSidecar({ rootDir: publicationMetadataRoot, sourceRoot: freshArxivSourceRoot,
            arxivId: item.route.arxivId, generation: source.generation });
        if (stableHash(replayed.proof) !== stableHash(publicationSource.metadataSidecar)
            || replayed.abstract !== publicationSource.abstract
            || replayed.sourceManifestSha256 !== source.sourceManifestSha256
            || replayed.sourceSnapshotSha256 !== source.sourceSnapshotSha256
            || replayed.sourceTextSha256 !== source.textSha256) {
            fail(`${item.paperId} aggregate official metadata sidecar drifted from staging`);
        }
    }
    const canonical = readAnalysis(entry, item, artifact, executionRoot, source);
    const pageManifestFile = path.join(directory, 'page-staging-manifest.json');
    const pageManifest = directPages.validateManifest({
        value: readJson(pageManifestFile, `${item.paperId} direct page manifest`).value,
        item, sourceDescriptor: source, publicationSource, artifact, analysis: canonical.analysis,
        stagingInputSha256: loaded.fileSha256, stagingBindingSha256: stage.stagingBindingSha256,
        directory, rendererImplementationSha256: entry.staging.pageStaging.rendererImplementationSha256
    });
    if (stableHash(directPages.receipt(pageManifest)) !== stableHash(entry.staging.pageStaging)) {
        fail(`${item.paperId} direct page staging receipt drifted from execution registry`);
    }
    const sourceText = runnerApi.replayHistoricalReaderPdfSourceForStaging({ plan, item,
        sourceDescriptor: source, executionRoot, freshArxivSourceRoot, pdfLayoutCache }).sourceDetails.text;
    const title = directPages.publicationTitle(item, canonical.analysis, publicationSource, sourceText, publicationMetadataRoot);
    if (title !== canonical.analysis.title) {
        if (pageManifest.pages.some(page => page.paper?.title !== title)) fail(`${item.paperId} published title differs from staging`);
        canonical.title = title;
    }
    return { item, source, artifact, stageFileSha256: loaded.fileSha256, stagingBindingSha256: stage.stagingBindingSha256,
        pageStaging: pageManifest, canonical, sourceText };
}
// 两份计划只在同一天的汇总和发布阶段相遇，各自的注册表和执行身份始终独立。
const supplementFiles = {
    '--supplement-admission': 'admissionFile', '--supplement-plan-file': 'supplementPlanFile',
    '--supplement-registry-file': 'supplementRegistryFile', '--supplement-catalog-file': 'supplementCatalogFile',
    '--inventory-file': 'inventoryFile', '--receipt-file': 'receiptFile', '--catalog-file': 'catalogFile'
};
const supplementFlags = Object.freeze(Object.keys(supplementFiles));
function parseSupplement(values) {
    if (!supplementFlags.some(key => Object.hasOwn(values, key))) return null;
    const options = {};
    for (const [flag, field] of Object.entries(supplementFiles)) {
        const value = values[flag];
        if (!value || !path.isAbsolute(value) || value.includes('\0') || path.resolve(value) !== value) {
            fail('双计划日汇总缺少规范的绝对路径 ' + flag);
        }
        options[field] = value;
    }
    return options;
}

function assertCompleteDailyScope(plan, dates) {
    const unresolved = plan.uncoveredFrozenPaperPages.find(page =>
        page.scope.type === 'daily' && dates.has(page.scope.key));
    if (unresolved) fail(unresolved.scope.key + ' 仍有未覆盖的冻结单篇，禁止用部分论文替换日汇总');
}
function loadDailySupplement({ supplement, planFile, projectionFile, plan, planFileSha256,
    projection, projectionFileSha256, selectedDates, selectedPaperIds = null }) {
    const admission = require('./historical-daily-supplement').verifyAdmission({
        ...supplement, planFile, projectionFile, selectedDates
    });
    const child = readJson(supplement.supplementPlanFile, '增补计划');
    const extra = planApi.normalizeAggregateReplayPlan(child.value);
    if (projection.contract !== SCOPED_PROJECTION_CONTRACT || projection.conference.length
        || projection.conferenceTaskPages.length || !projection.pageCoverage.publicationReady
        || plan.planSha256 !== admission.parentPlanSha256 || planFileSha256 !== admission.parentPlanFileSha256
        || projectionFileSha256 !== admission.parentProjectionFileSha256
        || projection.projectionSha256 !== admission.parentProjectionSha256
        || child.fileSha256 !== admission.planFileSha256 || extra.planSha256 !== admission.planSha256
        || stableHash(extra.inventory) !== stableHash(plan.inventory)) fail('原计划、增补或投影与准入依据不一致');
    const loaded = readJson(supplement.supplementRegistryFile, '增补登记表');
    const base = runnerApi.normalizeRegistry(loaded.value, extra);
    const replay = runnerApi.replayRegistryJournal(supplement.supplementRegistryFile, base, extra);
    const byId = new Map(replay.registry.entries.map(entry => [entry.paperId, entry]));
    const dates = new Set(selectedDates);
    const days = admission.days.filter(day => dates.has(day.key));
    if (days.length !== dates.size || !dates.size) fail('增补日期不完整');
    if (selectedPaperIds && days.length !== admission.days.length) fail('双计划发布须一次覆盖准入记录中的所有日期');
    const cohorts = days.map(day => ({
        key: day.key, scope: 'daily', outputPage: day.aggregate,
        requiredPageKeys: [...day.originalPageKeys, ...day.supplementPageKeys].sort(),
        requiredPaperIds: [...day.originalPaperIds, ...day.supplementPaperIds].sort()
    }));
    const ids = new Set(cohorts.flatMap(day => day.requiredPaperIds));
    if (selectedPaperIds && stableHash(selectedPaperIds.slice().sort()) !== stableHash([...ids].sort())) {
        fail('必须同时选定增补日内全部原论文和补充论文');
    }
    const members = new Map();
    const originalIds = new Set(plan.queue.map(item => item.paperId));
    const originalRuns = new Set(plan.queue.map(item => item.runId));
    for (const item of extra.queue) {
        if (originalIds.has(item.paperId) || originalRuns.has(item.runId)) fail('增补与原有执行身份重复');
        if (ids.has(item.paperId)) members.set(item.paperId, { item, entry: byId.get(item.paperId), plan: extra });
    }
    const selected = [...plan.queue, ...extra.queue].filter(item => ids.has(item.paperId));
    const pages = selected.flatMap(item => item.pages);
    const pageKeys = pages.map(page => page.pageKey).sort();
    if (selected.length !== ids.size || new Set(pageKeys).size !== pages.length
        || new Set(pages.map(page => page.pagePath)).size !== pages.length
        || pages.some(page => page.scope.type !== 'daily' || !dates.has(page.scope.key))
        || stableHash(pageKeys) !== stableHash(cohorts.flatMap(day => day.requiredPageKeys).sort())) {
        fail('所选单篇跨日、重叠或与冻结页集合不一致');
    }
    const promoted = new Map(extra.projectedPages.filter(page => ids.has(page.paperId)).map(p => [p.pageKey, p]));
    const remaining = projection.outOfScopeRetainedPages.filter(old => {
        const page = promoted.get(old.pageKey);
        if (!page) return true;
        if (old.kind !== 'paper' || old.path !== page.pagePath || old.previousContentSha256 !== page.pageContentSha256
            || old.primaryUrl !== page.primaryUrl || stableHash(old.scope) !== stableHash(page.scope)) {
            fail('增补页不符合冻结保留页的身份');
        }
        return false;
    });
    if (remaining.length + promoted.size !== projection.outOfScopeRetainedPages.length) fail('保留页未完整对应增补集合');
    const inScope = [...plan.projectedPages.map(p => p.pageKey), ...projection.daily.map(d => d.outputPage.pageKey),
        ...promoted.keys()].sort();
    const covered = [...inScope, ...remaining.map(p => p.pageKey)].sort();
    if (stableHash(covered) !== projection.pageCoverage.coveredPageSetSha256
        || covered.length !== new Set(covered).size) fail('增补后冻结页面总体覆盖范围变化');
    const outOfScopeRetainedPageSetSha256 = stableHash(remaining);
    const pageCoverage = { ...projection.pageCoverage,
        inScopePageCount: inScope.length, inScopePageSetSha256: stableHash(inScope),
        paperPageCount: plan.projectedPages.length + promoted.size,
        outOfScopeRetainedPageCount: remaining.length, outOfScopeRetainedPageSetSha256 };
    const coverage = { outOfScopeRetainedPages: remaining, outOfScopeRetainedPageSetSha256,
        pageCoverage, pageCoverageSha256: stableHash(pageCoverage) };
    const proof = { admissionSha256: admission.admissionSha256, planSha256: extra.planSha256,
        planFileSha256: child.fileSha256, registryFileSha256: loaded.fileSha256,
        registrySha256: replay.registry.registrySha256, catalogFileSha256: admission.catalogFileSha256,
        ...(replay.replayedCount ? { journalReplayedCount: replay.replayedCount,
            journalFileSha256: conferencePageMappingsApi.readStableFile(replay.journalFile, '增补登记日志').fileSha256 } : {}) };
    return { members, cohorts, coverage, proof, days };
}


function loadDirectAggregateInputs({ planFile, registryFile, projectionFile, stagingRoot, executionRoot,
    freshArxivSourceRoot = null, publicationMetadataRoot = null, readPublicationMetadata = null,
    currentRendererImplementationSha256 = null, supplement = null, selectedDates = null, selectedPaperIds = null } = {}) {
    if (typeof planFile !== 'string' || typeof registryFile !== 'string' || typeof projectionFile !== 'string') {
        fail('plan, registry, and aggregate projection files are required');
    }
    const planLoaded = readJson(planFile, 'direct aggregate plan'); const plan = planApi.normalizeAggregateReplayPlan(planLoaded.value);
    const registryLoaded = readJson(registryFile, 'direct execution registry');
    const registryBase = runnerApi.normalizeRegistry(registryLoaded.value, plan);
    const registry = typeof runnerApi.replayRegistryJournal === 'function'
        ? runnerApi.replayRegistryJournal(registryFile, registryBase, plan).registry
        : registryBase;
    const projectionLoaded = readJson(projectionFile, 'direct aggregate projection');
    const projection = normalizeAggregateProjection(projectionLoaded.value, plan);
    const rendererSha256 = currentRendererImplementationSha256
        || directPages.currentRendererImplementationSha256();
    if (!validSha(rendererSha256)) fail('current direct renderer implementation SHA is invalid');
    const staging = safeRoot(stagingRoot, 'direct staging root'); const executions = safeRoot(executionRoot, 'direct execution root');
    const byId = new Map(registry.entries.map(entry => [entry.paperId, entry]));
    if (byId.size !== registry.entries.length) fail('direct execution registry has duplicate paper IDs');
    const members = new Map();
    for (const item of plan.queue) {
        const entry = byId.get(item.paperId); if (!entry) fail(`${item.paperId} is missing from direct execution registry`);
        // 只在选定分组里再加载已暂存成员，
        // 不相干的未完工作挡不住已完工的分组。
        members.set(item.paperId, { item, entry });
    }
    const joined = supplement ? loadDailySupplement({ supplement, planFile, projectionFile, plan,
        planFileSha256: planLoaded.fileSha256, projection, projectionFileSha256: projectionLoaded.fileSha256,
        selectedDates, selectedPaperIds }) : null;
    if (joined) for (const [id, member] of joined.members) members.set(id, member);
    return { ...(joined ? { joined } : {}), plan, planFileSha256: planLoaded.fileSha256, registry, registryFileSha256: registryLoaded.fileSha256,
        projection, projectionFileSha256: projectionLoaded.fileSha256, stagingRoot: staging, executionRoot: executions,
        freshArxivSourceRoot, publicationMetadataRoot, readPublicationMetadata,
        currentRendererImplementationSha256: rendererSha256, members };
}

function md(value) { return String(value).replace(/([\\`*_[\]<>|$])/g, '\\$1').replace(/\s+/g, ' ').trim(); }
function publicHttps(value, label) {
    let url;
    try { url = new URL(value); } catch { fail(`${label} is invalid`); }
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) fail(`${label} is not public HTTPS`);
    return url.href;
}
function formatMedal(rank) {
    if (rank === 1) return '🥇';
    if (rank === 2) return '🥈';
    if (rank === 3) return '🥉';
    return String(rank);
}

function memberResourceBadges(member) {
    const resources = Array.isArray(member.canonical?.resources) ? member.canonical.resources : [];
    const available = resources.filter(r => r && r.availability === 'available');
    const hasCode = available.some(r => r.type === 'code' || r.type === 'reproduction');
    const hasModelOrData = available.some(r => r.type === 'model' || r.type === 'dataset');
    const hasDemo = available.some(r => r.type === 'demo');
    const icons = [];
    if (hasCode) icons.push('💻');
    if (hasModelOrData) icons.push('🤗');
    if (hasDemo) icons.push('🔊');
    return { hasCode, hasModelOrData, hasDemo, text: icons.length ? icons.join(' ') : '-' };
}

function sanitizeAggregateMarkdownForPublish(markdown) {
    const raw = String(markdown || '');
    const fmMatch = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
    const prefix = fmMatch ? fmMatch[0] : '';
    let body = fmMatch ? raw.slice(prefix.length) : raw;
    // 清理可能泄漏的内部评分证据锚点
    body = body.replace(/\[(?:A|SCORING_SOURCE)_[A-Z0-9_/-]+\]/g, '');
    // 剥离非代码区块内的裸 <b>/<i>/<u> 内联 HTML 标签
    body = body.replace(/<(b|i|u)(?:\s+[^>\n]*)?>([^\n]*?)<\/\1>/gi, '$2');
    const { repairCurrencyDollars, repairDollarMath, repairFormulaDelimiters } = require('./conference-postprocess.js');
    // 货币单位 Cost ($) 不参与公式配对。先隔离完整公式和代码，再在每段内配对剩余的美元符。
    const protectedSpans = /((?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|\\\[[\s\S]*?\\\]|\\\([^\n]*?\\\)|```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\[[^\]\n]*\]\([^\n]*?\)|\r?\n[ \t]*\r?\n)/g;
    body = body.split(protectedSpans).map((part, index) => {
        if (index % 2) return part.startsWith('$$') ? repairDollarMath(part) : part;
        const units = part.replace(/(\b(?:Cost|Price|Fees?|Budget)[ \t]*\([ \t]*(?:US)?)\$(?=[ \t]*\))/gi, '$1\\$');
        // Hugo 会移除正文里的 Markdown 转义。以 KaTeX 的字面美元显示金额和单位，数字及符号位置不变。
        return repairDollarMath(repairCurrencyDollars(units))
            .replace(/\\\([\s\S]*?\\\)|(?<!\\)\\\$(?=[ \t]*(?:[+\-]?\d|\)))/g,
                token => token === '\\$' ? '\\(\\$\\)' : token);
    }).join('');
    body = repairFormulaDelimiters(body);
    // 规范化多余空行，保持单行尾换行
    body = body.replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n';
    return prefix + body;
}

function aggregateSummaryDate(scope, key, members, options = {}) {
    if (scope === 'daily' && DATE_RE.test(String(key || ''))) return key;
    if (DATE_RE.test(String(options.cohortDate || ''))) return options.cohortDate;
    const memberDates = members
        .flatMap(member => (member.pages || []).map(page => page?.cohortDate))
        .filter(value => DATE_RE.test(String(value || '')))
        .sort();
    if (memberDates.length) return memberDates[memberDates.length - 1];
    if (DATE_RE.test(String(key || ''))) return key;
    return '2026-01-01';
}

function renderAggregate(scope, key, members, options = {}) {
    const isDaily = scope === 'daily';
    const display = isDaily ? `音频研究日报 ${key}`
        : scope === 'conference-task' ? `${options.conferenceKey.toUpperCase()} · ${options.displayLabel}`
            : `${key.toUpperCase()} 论文汇总`;
    const summaryDate = aggregateSummaryDate(scope, key, members, options);
    const categories = isDaily
        ? ['论文速递']
        : [`${String(options.conferenceKey || key).toUpperCase()} 论文`];
    const tags = [...new Set(members.flatMap(item => item.canonical.labels))].sort();
    const directionCounts = [...members.reduce((counts, item) => counts.set(item.canonical.primaryTaskLabel,
        (counts.get(item.canonical.primaryTaskLabel) || 0) + 1), new Map()).entries()]
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], 'zh-CN'));
    const classificationMetadata = members[0]?.canonical.tagMetadata;
    if (!classificationMetadata || members.some(item => stableHash(item.canonical.tagMetadata) !== stableHash(classificationMetadata))) {
        fail(`汇总 ${scope}:${key} 的标签元数据缺失，或各篇论文的标签元数据不一致。`);
    }
    const catalog = tagRules.tagCatalog;
    if (classificationMetadata.registrySha256 !== catalog.registrySha256
        || classificationMetadata.registryVersion !== tagCatalogIdentity(catalog)) {
        fail(`汇总 ${scope}:${key} 的标签未绑定当前受控词表。`);
    }
    const byLabel = new Map(catalog.concepts.filter(concept => concept.status === 'active')
        .map(concept => [concept.preferredLabel.zh, concept]));
    const selectedConcept = label => {
        const concept = byLabel.get(label);
        if (!concept) fail(`汇总 ${scope}:${key} 包含当前词表外的标签：${label}`);
        return { id: concept.id, facet: concept.facet, label: concept.preferredLabel.zh };
    };
    const configuredBasePath = String(require('../config.js').PUBLISH_CONFIG?.basePath || '/audio-research-portal')
        .replace(/^\/+|\/+$/g, '');
    const normalizedBasePath = configuredBasePath ? `/${configuredBasePath}` : '';
    const conceptLink = concept => `[#${md(concept.label)}](${normalizedBasePath}/papers/?concept=${encodeURIComponent(concept.id)})`;
    const records = members.map(member => ({ registryVersion: tagCatalogIdentity(catalog),
        registrySha256: catalog.registrySha256, concepts: member.canonical.labels.map(selectedConcept) }));
    // 优先复用跨分组批处理好的 tag_presentation 结果；独立调用时退回单分组一次投影。
    const precomputedMap = options.precomputedTagPresentations instanceof Map ? options.precomputedTagPresentations : null;
    let tagPresentations;
    if (precomputedMap && members.every(member => precomputedMap.has(member.canonical.labels.join('\0')))) {
        tagPresentations = members.map(member => precomputedMap.get(member.canonical.labels.join('\0')));
    } else {
        const rendered = require('./conference-postprocess.js').render({ tagPresentationBatch: { catalog, records } });
        tagPresentations = rendered?.tagPresentations;
    }
    if (!Array.isArray(tagPresentations) || tagPresentations.length !== members.length
        || tagPresentations.some(value => typeof value !== 'string' || !value.trim())) {
        fail(`汇总 ${scope}:${key} 的逐篇多级标签展示不完整。`);
    }
    const rendered = { tagPresentations };
    const readerDisplays = require('./reader-aggregate-presentation.js').renderReaderAggregatePresentations(
        members.map(member => {
            // Preserve this workflow's independent HTTPS gate before display.
            const resources = member.canonical.analysis?.apiReaderResources?.resources;
            if (!Array.isArray(resources)) fail(`${member.item.paperId} aggregate Reader resources missing`);
            for (const resource of resources) {
                publicHttps(resource.originalUrl, `${member.item.paperId} original resource URL`);
                publicHttps(resource.finalUrl, `${member.item.paperId} final resource URL`);
            }
            return { paperKey: member.item.paperId, paper: member.canonical.analysis,
                sourceText: member.sourceText, resources };
        }));
    const directionConcepts = directionCounts.map(([label]) => {
        const concept = selectedConcept(label);
        if (concept.facet !== 'task') fail(`汇总 ${scope}:${key} 的主任务不属于研究任务维度。`);
        return concept;
    });
    const conceptByLabel = new Map(directionConcepts.map(concept => [concept.label, concept]));
    const tagsSchemaFingerprint = codec.schemaFingerprint('paper-tag-flat-tags');
    let output = `---\ntitle: ${JSON.stringify(display)}\ndate: ${summaryDate}\ndraft: false\n`;
    output += `tags: ${JSON.stringify(tags)}\ncategories: ${JSON.stringify(categories)}\n`;
    output += `description: ${JSON.stringify(`共分析 ${members.length} 篇语音/AI 论文`)}\n`;
    output += 'layout: "posts"\n';
    output += 'paper_digest_pipeline_owned: true\npaper_digest_page_type: index\n';
    output += `paper_digest_reader_quality: "${codec.contract('reader-facing-page')}"\n`;
    output += `paper_digest_reader_quality_schema_fingerprint: "${codec.schemaFingerprint('reader-facing-page')}"\n`;
    output += `paper_digest_tags_contract: "${tagRules.flatCompatContract}"\n`;
    output += `paper_digest_tags_schema_fingerprint: "${tagsSchemaFingerprint}"\n`;
    output += `paper_digest_tags_selection_contract: "${classificationMetadata.selectionContract}"\n`;
    output += `paper_digest_tags_registry_version: "${classificationMetadata.registryVersion}"\n`;
    output += `paper_digest_tags_registry_sha256: "${classificationMetadata.registrySha256}"\n`;
    output += `paper_digest_tags_concepts: ${JSON.stringify(directionConcepts)}\n`;
    output += 'paper_digest_tags_scope: "aggregate-primary-task-counts"\n---\n\n';
    output += `# ${display}\n\n`;
    output += `本期共收录 **${members.length}** 篇论文，每篇导读均依据原文重新撰写。\n\n`;
    output += '🏷️ 标签说明：本期标签来自新版词表；站点标签页同时显示历史标签与新标签。\n\n';
    output += `## ⚡ ${isDaily ? '今日概览' : '会议概览'}\n\n`;

    // Studio Monograph 2.0：研究脉络简报
    const tierMust = members.filter(m => m.canonical.score >= 8.0);
    const tierFocus = members.filter(m => m.canonical.score >= 7.0 && m.canonical.score < 8.0);
    const tierSkim = members.filter(m => m.canonical.score < 7.0);
    const badgeRecords = members.map(memberResourceBadges);
    const codeCnt = badgeRecords.filter(b => b.hasCode).length;
    const modelCnt = badgeRecords.filter(b => b.hasModelOrData).length;
    const demoCnt = badgeRecords.filter(b => b.hasDemo).length;
    const clusterBits = directionCounts.slice(0, 4).map(([label, count]) => {
        const concept = conceptByLabel.get(label);
        const topScore = Math.max(...members.filter(m => m.canonical.primaryTaskLabel === label).map(m => m.canonical.score));
        return `${conceptLink(concept)}（${count} 篇，最高 ${topScore.toFixed(1)} 分）`;
    });
    output += `### 🧭 ${isDaily ? '今日研究脉络' : '会议研究脉络'}\n\n`;
    if (clusterBits.length) {
        output += `- **焦点方向**：${clusterBits.join('、')}。\n`;
    }
    output += `- **阅读与开源快照**：共 ${members.length} 篇完成评分（精读必看 ${tierMust.length} 篇 · 重点关注 ${tierFocus.length} 篇 · 速览参考 ${tierSkim.length} 篇）；资源覆盖 💻 代码 ${codeCnt} 篇、🤗 模型或数据 ${modelCnt} 篇、🔊 试听演示 ${demoCnt} 篇。\n\n`;

    // 热门方向（条形分布 + 概念链接）
    output += '### 🏷️ 热门方向\n\n| 方向（仅主任务） | 数量 | 分布 |\n|---|---:|---|\n';
    for (const [label, count] of directionCounts) {
        const concept = conceptByLabel.get(label);
        const bar = '█'.repeat(Math.min(count, 15));
        output += `| ${conceptLink(concept)} | ${count} 篇 | ${bar} |\n`;
    }

    // 8 列论文评分排行榜（奖牌 + 资源图标）
    output += `\n### 📊 论文评分排行榜（${members.length} 篇，按分数降序）\n\n`;
    output += '| 排名 | 论文 | 中文导览 | 总分 | 分档 | 文档类型 | 主任务 | 资源 |\n|---:|---|---|---:|---|---|---|---|\n';
    for (const [index, member] of members.entries()) {
        const version = member.source.sourceVersion;
        const visibleVersion = version
            ? ` · ⚠️ 当前稿不可用；分析官方历史版本 [${md(version.selectedSourceId)}](${publicHttps(version.selectedPdfUrl, `${member.item.paperId} historical PDF URL`)})`
            : '';
        const url = internalUrl(member.renderedPages[0].primaryUrl, `${member.item.paperId} page URL`);
        const taskConcept = conceptByLabel.get(member.canonical.primaryTaskLabel) || selectedConcept(member.canonical.primaryTaskLabel);
        const badges = badgeRecords[index].text;
        output += `| ${formatMedal(member.rank)} | [${md(member.canonical.title)}](${url})${visibleVersion} | ${md(member.canonical.readerTitle)} | ${member.canonical.score.toFixed(1)} | ${md(member.canonical.rankBucket)} | ${md(member.canonical.documentType)} | ${conceptLink(taskConcept)} | ${badges} |\n`;
    }

    // 三档阅读分级
    const readingTiers = [
        ['🔥 精读必看（8.0 分及以上）', tierMust],
        ['📌 重点关注（7.0–7.9 分）', tierFocus],
        ['⚡ 速览参考（7.0 分以下）', tierSkim]
    ];
    output += '\n### 🎯 三档阅读分级\n\n';
    for (const [tierLabel, tierMembers] of readingTiers) {
        if (!tierMembers.length) continue;
        const entries = tierMembers.map(member => {
            const url = internalUrl(member.renderedPages[0].primaryUrl, `${member.item.paperId} page URL`);
            const badges = memberResourceBadges(member).text;
            const badgeStr = badges !== '-' ? ` ${badges}` : '';
            return `[${md(member.canonical.readerTitle)}](${url})（${member.canonical.score.toFixed(1)} 分${badgeStr}）`;
        });
        for (let offset = 0; offset < entries.length; offset += 3) {
            const chunk = entries.slice(offset, offset + 3);
            const prefix = offset === 0 ? `**${tierLabel}**（共 ${tierMembers.length} 篇）：` : `**${tierLabel}**（续）：`;
            output += `- ${prefix}${chunk.join('、')}\n`;
        }
    }

    // 精选焦点 Spotlight 卡片
    if (members.length > 0) {
        const top = members[0];
        const topUrl = internalUrl(top.renderedPages[0].primaryUrl, `${top.item.paperId} page URL`);
        const topTask = conceptByLabel.get(top.canonical.primaryTaskLabel) || selectedConcept(top.canonical.primaryTaskLabel);
        const topBadges = badgeRecords[0].text;
        const metaBits = [md(top.canonical.rankBucket), md(top.canonical.documentType), conceptLink(topTask)].filter(Boolean);
        const metaTail = metaBits.length ? `（${metaBits.join(' · ')}）` : '';
        const badgeTail = topBadges !== '-' ? ` · 资源 ${topBadges}` : '';
        output += `\n### 🌟 ${isDaily ? '今日精选焦点' : '会议精选焦点'}\n\n`;
        output += `> 🥇 **[${md(top.canonical.readerTitle)}](${topUrl})** · 总分 **${top.canonical.score.toFixed(1)}**/10${metaTail}${badgeTail}\n`;
        const scoringRubric = require('./scoring-rubric.js');
        const LEGACY_MAX_BY_LABEL = {
            '创新性': 2, '创新': 2, '技术严谨性': 1.5, '技术严谨': 1.5,
            '实验充分性': 1.5, '实验充分': 1.5, '清晰度': 1, '影响力': 1.5,
            '开源': 1.5, '可复现性': 0.5, '可复现': 0.5, '工程/实践价值': 1.5, '工程/实践': 1.5
        };
        const rawDims = (top.canonical.scoreDimensions || [])
            .filter(d => d && Number.isFinite(d.value));
        const hasDeclaredRubric = typeof top.canonical.scoringRubricVersion === 'string'
            && top.canonical.scoringRubricVersion.trim() !== '';
        const isUnified = hasDeclaredRubric
            ? scoringRubric.isUnifiedRubric(top.canonical.scoringRubricVersion)
            : rawDims.some(d => d.max === 10 || d.value > 2);
        const topDims = rawDims
            .map(d => {
                const max = (Number.isFinite(d.max) && d.max > 0)
                    ? d.max
                    : (isUnified ? 10 : (LEGACY_MAX_BY_LABEL[d.label] || 10));
                return { label: d.label, value: d.value, max, ratio: d.value / max };
            })
            .sort((a, b) => (b.ratio - a.ratio) || (b.max - a.max))
            .slice(0, 3)
            .map(d => `${md(d.label)} ${isUnified ? d.value.toFixed(1) : d.value}/${d.max}`);
        if (topDims.length) {
            output += `>\n> 突出维度：${topDims.join(' · ')}\n`;
        }
    }

    output += '\n---\n\n## 📋 论文列表\n';
    for (const [index, member] of members.entries()) {
        const blogUrl = internalUrl(member.renderedPages[0].primaryUrl, `${member.item.paperId} page URL`);
        output += `\n### ${formatMedal(member.rank)} [${md(member.canonical.readerTitle)}](${blogUrl})\n\n`;
        output += `> 英文题目：*[${md(member.canonical.title)}](${blogUrl})*\n\n`;
        const version = member.source.sourceVersion;
        if (version) {
            output += `> ⚠️ **当前稿不可用**：本条目只封存并分析官方历史版本 **[${md(version.selectedSourceId)}](${publicHttps(version.selectedPdfUrl, `${member.item.paperId} historical PDF URL`)})**，不得暗示当前稿仍有效。\n\n`;
        }
        output += rendered.tagPresentations[index].trimEnd() + '\n\n';
        output += `评分：${readerDisplays[index].scoreLine}\n\n`;
        const source = member.item.route.kind === 'arxiv-fresh-fetch'
            ? version
                ? ` | [arXiv 当前条目](https://arxiv.org/abs/${member.item.route.arxivId}) | [分析所用官方历史版本 ${md(version.selectedSourceId)}](${publicHttps(version.selectedPdfUrl, `${member.item.paperId} historical PDF URL`)})`
                : ` | [arXiv 原文](https://arxiv.org/abs/${member.item.route.arxivId})`
            : '';
        output += `排名：${md(member.canonical.rankBucket)} | 文档类型：${md(member.canonical.documentType)}${source}\n\n`;
        output += '👥 **作者与机构**\n\n';
        for (const author of member.canonical.authors) output += `- ${md(author.name)}：${author.affiliations.map(md).join('；')}\n`;
        output += `\n📌 **核心摘要**\n\n${readerDisplays[index].summary}\n\n`;
        output += `⚖️ **评分说明**\n\n${readerDisplays[index].scoringBlock}\n\n`;
        output += `🔗 **开源资源**\n\n${readerDisplays[index].resourceBlock}\n`;
        output += '\n---\n';
    }
    return sanitizeAggregateMarkdownForPublish(output);
}
function sourceGenerationFor(scope, key, staged) {
    const arxiv = staged.filter(member => member.item.route.kind === 'arxiv-fresh-fetch');
    const conference = staged.filter(member => member.item.route.kind === 'conference-local-pdf');
    if (arxiv.length + conference.length !== staged.length) fail(`${scope}:${key} has an unsupported source route`);
    if (['conference', 'conference-task'].includes(scope) && (arxiv.length || !conference.length)) {
        fail(`${scope}:${key} must use retained local conference PDFs`);
    }
    if (scope === 'daily' && !arxiv.length && !conference.length) fail(`${scope}:${key} has no source-bound members`);
    const generations = new Set(arxiv.map(member => member.source.generation));
    if (generations.size > 1) fail(`${scope}:${key} has mixed arXiv source generations`);
    const historicalVersions = arxiv.filter(member => member.source.sourceVersion).map(member => ({
        paperId: member.item.paperId, identitySha256: member.source.sourceVersion.identitySha256,
        selectedSourceId: member.source.sourceVersion.selectedSourceId,
        selectedPdfUrl: member.source.sourceVersion.selectedPdfUrl
    })).sort((left, right) => left.paperId.localeCompare(right.paperId));
    const arxivBinding = arxiv.length ? {
        ...codec.recordHeader(codec.contract('fresh-arxiv-generation'), 'fresh-arxiv-generation'), generation: [...generations][0],
        sourceManifestSetSha256: stableHash(arxiv.map(member => member.source.sourceManifestSha256).sort()),
        ...(historicalVersions.length ? { historicalVersions,
            historicalVersionSetSha256: stableHash(historicalVersions) } : {})
    } : null;
    const conferenceBinding = conference.length ? {
        ...codec.recordHeader(codec.contract('retained-local-conference-pdf'), 'retained-local-conference-pdf'), generation: null,
        sourcePdfSetSha256: stableHash(conference.map(member => member.source.pdfSha256).sort())
    } : null;
    if (!arxivBinding) return conferenceBinding;
    if (!conferenceBinding) return arxivBinding;
    const arxivSources = arxiv.map(member => ({ paperId: member.item.paperId,
        sourceManifestSha256: member.source.sourceManifestSha256,
        ...(member.source.sourceVersion ? { sourceVersionIdentitySha256: member.source.sourceVersion.identitySha256,
            selectedSourceId: member.source.sourceVersion.selectedSourceId,
            selectedPdfUrl: member.source.sourceVersion.selectedPdfUrl } : {})
    })).sort((left, right) => left.paperId.localeCompare(right.paperId));
    const conferenceSources = conference.map(member => ({ paperId: member.item.paperId,
        pdfSha256: member.source.pdfSha256 })).sort((left, right) => left.paperId.localeCompare(right.paperId));
    const body = { ...codec.recordHeader(codec.contract('historical-direct-mixed-source'), 'historical-direct-mixed-source'),
        arxiv: { ...arxivBinding, sources: arxivSources, sourceSetSha256: stableHash(arxivSources) },
        conference: { ...conferenceBinding, sources: conferenceSources, sourceSetSha256: stableHash(conferenceSources) } };
    return { ...body, bindingSha256: stableHash(body) };
}
function batchTagPresentationsForMembers(stagedMembers, renderTagBatch = null) {
    const catalog = tagRules.tagCatalog;
    const registryVersion = tagCatalogIdentity(catalog);
    const byLabel = new Map(catalog.concepts.filter(concept => concept.status === 'active')
        .map(concept => [concept.preferredLabel.zh, concept]));
    const uniqueKeys = [];
    const uniqueRecords = [];
    const seen = new Set();
    for (const member of stagedMembers) {
        const labels = member?.canonical?.labels;
        if (!Array.isArray(labels) || !labels.length) continue;
        const key = labels.join('\0');
        if (seen.has(key)) continue;
        const concepts = [];
        let allValid = true;
        for (const label of labels) {
            const concept = byLabel.get(label);
            if (!concept) { allValid = false; break; }
            concepts.push({ id: concept.id, facet: concept.facet, label: concept.preferredLabel.zh });
        }
        if (!allValid) continue;
        seen.add(key);
        uniqueKeys.push(key);
        uniqueRecords.push({ registryVersion, registrySha256: catalog.registrySha256, concepts });
    }
    const map = new Map();
    if (!uniqueRecords.length) return map;
    const renderFn = renderTagBatch || (payload => require('./conference-postprocess.js').render(payload));
    const rendered = renderFn({ tagPresentationBatch: { catalog, records: uniqueRecords } });
    if (!Array.isArray(rendered?.tagPresentations) || rendered.tagPresentations.length !== uniqueRecords.length
        || rendered.tagPresentations.some(value => typeof value !== 'string' || !value.trim())) {
        fail('跨分组批处理的多级标签展示结果不完整。');
    }
    for (let i = 0; i < uniqueKeys.length; i += 1) {
        map.set(uniqueKeys[i], rendered.tagPresentations[i]);
    }
    return map;
}
function buildCohort(inputs, cohort, sharedState = {}) {
    const selected = cohort.requiredPaperIds.map(paperId => inputs.members.get(paperId));
    if (selected.some(item => !item)) fail(`${cohort.scope}:${cohort.key} is missing a direct plan member`);
    const stagedMemberCache = sharedState.stagedMemberCache instanceof Map ? sharedState.stagedMemberCache : null;
    const pdfLayoutCache = sharedState.pdfLayoutCache instanceof Map ? sharedState.pdfLayoutCache : null;
    const staged = selected.map(({ item, entry }) => {
        if (stagedMemberCache && stagedMemberCache.has(item.paperId)) {
            return stagedMemberCache.get(item.paperId);
        }
        const loaded = loadStagedMember({ plan: inputs.joined?.members.get(item.paperId)?.plan || inputs.plan, registryEntry: entry, item,
            stagingRoot: inputs.stagingRoot, executionRoot: inputs.executionRoot,
            freshArxivSourceRoot: inputs.freshArxivSourceRoot,
            publicationMetadataRoot: inputs.publicationMetadataRoot,
            readPublicationMetadata: inputs.readPublicationMetadata,
            currentRendererImplementationSha256: inputs.currentRendererImplementationSha256,
            pdfLayoutCache });
        if (stagedMemberCache) stagedMemberCache.set(item.paperId, loaded);
        return loaded;
    });
    const memberScope = cohort.scope === 'conference-task' ? 'conference' : cohort.scope;
    const memberKey = cohort.scope === 'conference-task' ? cohort.conferenceKey : cohort.key;
    const pages = staged.flatMap(member => member.item.pages.filter(page => page.scope.type === memberScope
        && page.scope.key === memberKey && cohort.requiredPageKeys.includes(page.pageKey)));
    const actualKeys = pages.map(page => page.pageKey).sort();
    if (actualKeys.join('\0') !== cohort.requiredPageKeys.join('\0')) fail(`${cohort.scope}:${cohort.key} staging does not exactly cover the complete cohort`);
    const sourceGeneration = sourceGenerationFor(cohort.scope, cohort.key, staged);
    const members = staged.map(member => {
        const pages = member.item.pages.filter(page => page.scope.type === memberScope && page.scope.key === memberKey
            && cohort.requiredPageKeys.includes(page.pageKey));
        const rendered = new Map(member.pageStaging.pages.map(page => [page.pageKey, page]));
        const renderedPages = pages.map(page => rendered.get(page.pageKey));
        if (renderedPages.some(page => !page)) fail(`${member.item.paperId} aggregate member has an unrendered projected page`);
        return { ...member, pages, renderedPages };
    })
        .sort((left, right) => right.canonical.score - left.canonical.score || left.item.paperId.localeCompare(right.item.paperId))
        .map((member, index) => ({ rank: index + 1, ...member }));
    const markdown = renderAggregate(cohort.scope, cohort.key, members, {
        ...cohort,
        ...(sharedState.precomputedTagPresentations ? { precomputedTagPresentations: sharedState.precomputedTagPresentations } : {})
    });
    if (inputs.joined) {
        for (const member of members) {
            for (const page of member.renderedPages) {
                const href = internalUrl(page.primaryUrl, '增补日单篇地址');
                if (!markdown.includes('](' + href + ')')) fail('合并日汇总缺少已核实的单篇链接：' + href);
            }
        }
    }
    const memberRecords = members.map(member => ({ rank: member.rank, paperId: member.item.paperId, runId: member.item.runId, route: member.item.route.kind,
        pageKeys: member.pages.map(page => page.pageKey).sort(), pagePaths: member.pages.map(page => page.pagePath).sort(),
        renderedPages: member.renderedPages.map(page => ({ pageKey: page.pageKey, stagedPath: page.stagedPath,
            contentSha256: page.contentSha256, primaryUrl: page.primaryUrl })).sort((left, right) => left.pageKey.localeCompare(right.pageKey)),
        sourceSnapshotSha256: member.artifact.sourceSnapshotSha256, sourceGeneration: member.item.route.kind === 'arxiv-fresh-fetch'
            ? member.source.generation : null, sourceManifestSha256: member.item.route.kind === 'arxiv-fresh-fetch'
            ? member.source.sourceManifestSha256 : null, analysisFileSha256: member.canonical.analysisFileSha256,
        analysisRecordSha256: member.canonical.analysisRecordSha256, readerArticleSha256: member.canonical.readerArticleSha256,
        stagingBindingSha256: member.stagingBindingSha256, score: member.canonical.score, title: member.canonical.title, summary: member.canonical.summary,
        labels: member.canonical.labels, primaryTaskLabel: member.canonical.primaryTaskLabel,
        primaryMethodLabel: member.canonical.primaryMethodLabel, readerTitle: member.canonical.readerTitle,
        documentType: member.canonical.documentType, rankBucket: member.canonical.rankBucket,
        scoreDimensions: member.canonical.scoreDimensions, authors: member.canonical.authors,
        resources: member.canonical.resources,
        ...(member.source.sourceVersion ? { sourceVersion: clone(member.source.sourceVersion) } : {}) }));
    const outputPage = { ...cohort.outputPage, stagedPath: path.posix.join('pages', cohort.outputPage.path),
        contentSha256: sha256(Buffer.from(markdown, 'utf8')) };
    const body = { ...codec.recordHeader(CONTRACT, 'historical-direct-aggregate'), status: 'complete', scope: cohort.scope, key: cohort.key,
        ...(cohort.scope === 'conference-task' ? { conferenceKey: cohort.conferenceKey,
            legacyTaskKey: cohort.legacyTaskKey, displayLabel: cohort.displayLabel,
            membershipEvidence: clone(cohort.membershipEvidence) } : {}),
        outputPage, source: { planSha256: inputs.plan.planSha256, planFileSha256: inputs.planFileSha256,
            ...(inputs.joined ? { supplement: inputs.joined.proof,
                dailyBinding: inputs.joined.days.find(day => day.key === cohort.key) } : {}),
            registrySha256: inputs.registry.registrySha256, registryFileSha256: inputs.registryFileSha256,
            aggregateProjectionSha256: inputs.projection.projectionSha256, aggregateProjectionFileSha256: inputs.projectionFileSha256,
            conferenceTaskCoverageSha256: inputs.projection.conferenceTaskCoverageSha256,
            conferenceTaskPublicationReady: inputs.projection.conferenceTaskCoverage.publicationReady,
            sourceGeneration }, members: memberRecords, memberSetSha256: stableHash(memberRecords), markdown,
        markdownSha256: sha256(Buffer.from(markdown, 'utf8')) };
    return { ...body, manifestSha256: stableHash(body) };
}
function buildDirectAggregates({ inputs, daily = null, conference = null, pdfLayoutCache = null, renderTagBatch = null } = {}) {
    if (!inputs || !inputs.plan || !inputs.projection) fail('loaded direct aggregate inputs are required');
    const pick = (entries, key, label) => {
        if (key === null) return entries;
        if (typeof key !== 'string' || !key) fail(`${label} key is invalid`);
        const value = entries.filter(item => item.key === key); if (value.length !== 1) fail(`${label}:${key} is absent from aggregate projection`);
        return value;
    };
    if (daily !== null && conference !== null) fail('select either one daily or one conference cohort per aggregate run');
    if (inputs.joined && (conference !== null || daily === null)) fail('双计划汇总须指定一个增补日');
    const dailyCohorts = conference !== null ? [] : pick(inputs.joined?.cohorts || inputs.projection.daily, daily, 'daily');
    if (!inputs.joined && dailyCohorts.length) assertCompleteDailyScope(inputs.plan, new Set(dailyCohorts.map(d => d.key)));
    const conferenceCohorts = daily !== null ? [] : pick(inputs.projection.conference, conference, 'conference');
    const taskCohorts = daily !== null ? [] : inputs.projection.conferenceTaskPages
        .filter(task => conference === null || task.conferenceKey === conference)
        .map(task => ({ ...task, scope: 'conference-task', key: `${task.conferenceKey}-${task.legacyTaskKey}`,
            outputPage: projectionOutputPage({ pageKey: task.pageKey, path: task.path, primaryUrl: task.primaryUrl,
                previousContentSha256: task.previousContentSha256 }, `conference task ${task.pageKey} output page`) }));
    if (!dailyCohorts.length && !conferenceCohorts.length) fail('direct aggregate projection has no selected cohort');
    const cohorts = [...dailyCohorts, ...taskCohorts, ...conferenceCohorts];
    const plans = [inputs.plan, ...new Set([...(inputs.joined?.members.values() || [])].map(row => row.plan))];
    return planApi.withStagingBindingReplay(plans, replay => withReaderProofReadScope(() => {
        const layoutCache = pdfLayoutCache instanceof Map ? pdfLayoutCache : new Map();
        const stagedMemberCache = new Map();
        // 跨分组一次性加载唯一成员（复用 PyMuPDF 布局缓存），再一次性批量渲染 tag_presentation.py。
        for (const cohort of cohorts) {
            for (const paperId of cohort.requiredPaperIds) {
                if (stagedMemberCache.has(paperId)) continue;
                const found = inputs.members.get(paperId);
                if (!found) fail(`${cohort.scope}:${cohort.key} is missing a direct plan member`);
                stagedMemberCache.set(paperId, readStagedMember({
                    plan: inputs.joined?.members.get(paperId)?.plan || inputs.plan,
                    registryEntry: found.entry,
                    item: found.item,
                    stagingRoot: inputs.stagingRoot,
                    executionRoot: inputs.executionRoot,
                    freshArxivSourceRoot: inputs.freshArxivSourceRoot,
                    publicationMetadataRoot: inputs.publicationMetadataRoot,
                    readPublicationMetadata: inputs.readPublicationMetadata,
                    currentRendererImplementationSha256: inputs.currentRendererImplementationSha256,
                    pdfLayoutCache: layoutCache
                }, replay));
            }
        }
        const precomputedTagPresentations = batchTagPresentationsForMembers([...stagedMemberCache.values()], renderTagBatch);
        // 会议任务页清单排在会议汇总之前，保存流程按此顺序处理。
        return cohorts.map(cohort => buildCohort(inputs, cohort, {
            stagedMemberCache,
            pdfLayoutCache: layoutCache,
            precomputedTagPresentations
        }));
    }));
}
function aggregateRunIdFor(aggregates) {
    if (!Array.isArray(aggregates) || !aggregates.length || aggregates.some(item => !validSha(item?.manifestSha256))) fail('complete aggregate manifests are required');
    return uuidFromHash(aggregates.map(item => item.manifestSha256).sort().join('\0'));
}
function writeExactAggregateFile(filename, bytes, label) {
    safeRoot(path.dirname(filename), `${label} directory`, true);
    const payload = Buffer.from(bytes);
    writeImmutableFile(filename, payload, message => fail(`${message}: ${filename}`));
    const stored = conferencePageMappingsApi.readStableFile(filename, label);
    if (!stored.bytes.equals(payload)) fail(`${label} write verification failed`);
    return stored.fileSha256;
}
function writeDirectAggregates({ outputRoot, aggregateRunId, aggregates } = {}) {
    if (!UUID_RE.test(String(aggregateRunId || '')) || !Array.isArray(aggregates) || !aggregates.length) fail('aggregate run ID and manifests are required');
    const root = safeRoot(outputRoot, 'direct aggregate output root', true); const runRoot = safeRoot(path.join(root, aggregateRunId), 'direct aggregate run root', true);
    const outputs = [];
    for (const aggregate of aggregates) {
        const expected = { ...aggregate }; const manifestSha256 = expected.manifestSha256; delete expected.manifestSha256;
        recordHeaderFor(aggregate, 'historical-direct-aggregate');
        if (aggregate.status !== 'complete'
            || !['daily', 'conference', 'conference-task'].includes(aggregate.scope) || !validSha(manifestSha256) || stableHash(expected) !== manifestSha256) {
            fail('refuses to write an invalid direct aggregate manifest');
        }
        const name = aggregate.source?.supplement ? 'joined-daily-' + aggregate.key + '.json'
            : aggregate.scope + '-' + aggregate.key + '.json';
        if (!/^(?:joined-daily|daily|conference|conference-task)-[a-z0-9-]{1,160}\.json$/.test(name)
            || (aggregate.source?.supplement && (aggregate.scope !== 'daily' || !DATE_RE.test(aggregate.key)
                || !validSha(aggregate.source.supplement.admissionSha256)))) fail('direct aggregate output name is unsafe');
        if (typeof aggregate.outputPage?.stagedPath !== 'string' || !aggregate.outputPage.stagedPath.startsWith('pages/content/posts/')
            || !validSha(aggregate.outputPage.contentSha256) || aggregate.outputPage.contentSha256 !== aggregate.markdownSha256) {
            fail(`direct aggregate ${aggregate.scope}:${aggregate.key} output-page staging binding is invalid`);
        }
        const pageFilename = path.resolve(runRoot, ...aggregate.outputPage.stagedPath.split('/'));
        if (!pageFilename.startsWith(`${path.join(runRoot, 'pages')}${path.sep}`)) fail('direct aggregate output page escapes run');
        const pageBytes = Buffer.from(aggregate.markdown, 'utf8');
        if (writeExactAggregateFile(pageFilename, pageBytes, `direct aggregate page ${aggregate.scope}:${aggregate.key}`) !== aggregate.outputPage.contentSha256) {
            fail(`direct aggregate ${aggregate.scope}:${aggregate.key} output-page SHA drifted`);
        }
        const filename = path.join(runRoot, name); const bytes = prettyBytes(aggregate);
        const fileSha256 = writeExactAggregateFile(filename, bytes, `direct aggregate ${aggregate.scope}:${aggregate.key}`);
        outputs.push({ scope: aggregate.scope, key: aggregate.key, filename, fileSha256, pageFilename,
            pageSha256: aggregate.outputPage.contentSha256 });
    }
    return outputs;
}

module.exports = { CONTRACT, PROJECTION_CONTRACT, SCOPED_PROJECTION_CONTRACT,
    RETAIN_UNCHANGED_REASON, OUT_OF_SCOPE_RETAINED_REASON, HistoricalDirectAggregateError,
    stableHash, assertCompleteWorkbenchDays, assertCompleteDailyScope, parseSupplement, supplementFlags, buildAggregateProjection, normalizeAggregateProjection, writeAggregateProjection, loadDirectAggregateInputs, loadStagedMember,
    batchTagPresentationsForMembers, buildDirectAggregates, aggregateRunIdFor, writeDirectAggregates, renderAggregate, sanitizeAggregateMarkdownForPublish };
