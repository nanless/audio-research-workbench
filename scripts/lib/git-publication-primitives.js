'use strict';

// Shared Git publication primitives for Daily / Conference / History JS workflows:
// - Single-source portal repo rename aliases (loaded from config/portal-remote-aliases.json)
// - Bounded chunked `git cat-file --batch` blob reader

const childProcess = require('node:child_process');
const portalConfig = require('../../config/portal-remote-aliases.json');
const { buildChildProcessEnv, VCS_CHILD_ENV_KEYS } = require('../env-loader.js');

const PORTAL_RENAME_SLUGS = Object.freeze([...(portalConfig.renamePair || [])]);
const CANONICAL_PORTAL_SLUG = String(portalConfig.canonicalSlug || 'nanless/audio-research-portal');
const DEFAULT_BATCH_CHUNK_SIZE = 200;

function portalRenameUrlAliases(pushUrl) {
    if (typeof pushUrl !== 'string' || !pushUrl) return [];
    const aliases = new Set([pushUrl]);
    const scpMatch = /^((?:[^@/\s]+@)?[^:/\s]+:)([^/\s]+\/[^/\s]+?)(\.git)?$/.exec(pushUrl);
    if (scpMatch) {
        const [, prefix, repoSlug, gitSuffix = ''] = scpMatch;
        const pairIdx = PORTAL_RENAME_SLUGS.indexOf(repoSlug);
        if (pairIdx !== -1 && PORTAL_RENAME_SLUGS.length === 2) {
            aliases.add(`${prefix}${PORTAL_RENAME_SLUGS[1 - pairIdx]}${gitSuffix}`);
        }
        return [...aliases];
    }
    try {
        const parsed = new URL(pushUrl);
        if (['https:', 'http:', 'ssh:'].includes(parsed.protocol) && parsed.host && !parsed.search && !parsed.hash) {
            const pathMatch = /^\/([^/\s]+\/[^/\s]+?)(\.git)?$/.exec(parsed.pathname);
            if (pathMatch) {
                const [, repoSlug, gitSuffix = ''] = pathMatch;
                const pairIdx = PORTAL_RENAME_SLUGS.indexOf(repoSlug);
                if (pairIdx !== -1 && PORTAL_RENAME_SLUGS.length === 2) {
                    const base = pushUrl.slice(0, pushUrl.length - parsed.pathname.length);
                    aliases.add(`${base}/${PORTAL_RENAME_SLUGS[1 - pairIdx]}${gitSuffix}`);
                }
            }
        }
    } catch {
        // Strict segment-bounded fallback for local bare repo paths ending with `<owner>/<repo>(.git)?`.
        const localMatch = /^(.*\/)?([^/\s]+\/[^/\s]+?)(\.git)?$/.exec(pushUrl);
        if (localMatch) {
            const [, prefix = '', repoSlug, gitSuffix = ''] = localMatch;
            const pairIdx = PORTAL_RENAME_SLUGS.indexOf(repoSlug);
            if (pairIdx !== -1 && PORTAL_RENAME_SLUGS.length === 2) {
                aliases.add(`${prefix}${PORTAL_RENAME_SLUGS[1 - pairIdx]}${gitSuffix}`);
            }
        }
    }
    return [...aliases];
}

function liveRemoteIdentityMatches(live, expectedIdentity, remoteName, stableHashFn) {
    if (!live || typeof expectedIdentity !== 'string') return false;
    if (live.remoteIdentitySha256 === expectedIdentity) return true;
    const pushUrl = typeof live.pushUrl === 'string' ? live.pushUrl : null;
    if (!pushUrl || typeof stableHashFn !== 'function') return false;
    const remote = live.remoteName || remoteName || 'origin';
    return portalRenameUrlAliases(pushUrl).some(aliasUrl => stableHashFn({ remote, pushUrl: aliasUrl }) === expectedIdentity);
}

function readGitBlobsBatch(blogRepo, items, options = {}) {
    if (!Array.isArray(items) || items.length === 0) return new Map();
    const {
        commitOid = undefined,
        chunkSize = DEFAULT_BATCH_CHUNK_SIZE,
        spawnSyncImpl = childProcess.spawnSync,
        timeout = 60000,
        maxBuffer = 256 * 1024 * 1024,
        env = undefined,
        onError = message => { throw new Error(message); }
    } = options;
    const failWith = message => {
        onError(message);
        throw new Error(message);
    };
    const usePrefixMode = commitOid !== undefined;
    const prefix = commitOid === null || commitOid === undefined ? '' : String(commitOid);
    const label = prefix || 'index';
    const resolvedEnv = env === undefined
        ? buildChildProcessEnv(
            { LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
            VCS_CHILD_ENV_KEYS
        )
        : env;
    const out = new Map();
    const effectiveChunk = Number.isInteger(chunkSize) && chunkSize > 0 ? chunkSize : items.length;
    for (let start = 0; start < items.length; start += effectiveChunk) {
        const chunk = items.slice(start, start + effectiveChunk);
        for (const item of chunk) {
            if (typeof item !== 'string' || !item || /[\r\n\0]/.test(item)) {
                failWith(`git cat-file --batch 路径无效：${String(item)}`);
            }
        }
        const input = usePrefixMode
            ? chunk.map(filePath => `${prefix}:${filePath}\n`).join('')
            : `${chunk.join('\n')}\n`;
        const spawnOpts = {
            input,
            encoding: null,
            timeout,
            maxBuffer,
            ...(resolvedEnv ? { env: resolvedEnv } : {})
        };
        const result = spawnSyncImpl('git', ['-C', blogRepo, 'cat-file', '--batch'], spawnOpts);
        if (!result || result.error || result.status !== 0) {
            failWith(
                usePrefixMode
                    ? `无法通过 git cat-file --batch 核验提交 ${label} 的文件字节`
                    : `git cat-file --batch 执行失败：${result?.error?.message || result?.status}`
            );
        }
        const buf = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout || ''), 'utf8');
        let offset = 0;
        for (const item of chunk) {
            const nl = buf.indexOf(0x0a, offset);
            if (nl === -1) failWith(`git cat-file --batch 输出提前截断：${item}`);
            const header = buf.subarray(offset, nl).toString('utf8');
            offset = nl + 1;
            if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
                out.set(item, null);
                continue;
            }
            const parts = header.split(' ');
            const type = parts[1];
            const sizeToken = parts[2];
            const size = /^\d+$/.test(sizeToken || '') ? Number.parseInt(sizeToken, 10) : -1;
            if (parts.length !== 3 || type !== 'blob' || !Number.isInteger(size) || size < 0 || offset + size + 1 > buf.length) {
                failWith(`git cat-file --batch 返回非法对象头：${item}`);
            }
            if (buf[offset + size] !== 0x0a) {
                failWith(`git cat-file --batch 对象尾换行缺失：${item}`);
            }
            out.set(item, buf.subarray(offset, offset + size));
            offset += size + 1;
        }
    }
    return out;
}

module.exports = {
    PORTAL_RENAME_SLUGS,
    CANONICAL_PORTAL_SLUG,
    DEFAULT_BATCH_CHUNK_SIZE,
    portalRenameUrlAliases,
    liveRemoteIdentityMatches,
    readGitBlobsBatch
};
