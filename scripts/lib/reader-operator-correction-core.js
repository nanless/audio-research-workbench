'use strict';

// Shared zero-network local operator-correction primitives for Daily, Conference,
// and History workflows:
// - Bounded private regular file reading (O_RDONLY | O_NOFOLLOW | O_NONBLOCK, 0o600, nlink=1)
//   with optional pre/post lstat/fstat identity verification against TOCTOU swaps
// - Controlled runtime path containment with repo-rename relocation support
// - SHA-256 hashing, deep freeze, and anchored near-fingerprint Levenshtein check

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { relocatePathWithinRoot } = require('./repo-rename-path');

const sha256Bytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) deepFreeze(child);
        Object.freeze(value);
    }
    return value;
}

function sameFileIdentity(statA, statB) {
    return ['dev', 'ino', 'size', 'mode', 'nlink', 'mtimeNs', 'ctimeNs']
        .every(key => statA[key] === statB[key]);
}

function readBoundedPrivateFile(filename, options = {}) {
    const {
        maxBytes = 20 * 1024 * 1024,
        parseJson = true,
        verifyIdentity = false,
        onError = message => { throw new Error(message); },
        invalidMessage = 'Operator correction requires a bounded private regular file',
        changedMessage = '文件打开身份变化'
    } = options;
    const failWith = message => {
        onError(message);
        throw new Error(message);
    };
    const file = path.resolve(filename);
    let named = null;
    if (verifyIdentity) {
        named = fs.lstatSync(file, { bigint: true });
        if (
            !named.isFile() || named.isSymbolicLink()
            || named.nlink !== 1n
            || (named.mode & 0o777n) !== 0o600n
            || named.size > BigInt(maxBytes)
        ) {
            failWith(invalidMessage);
        }
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        let opened = null;
        if (verifyIdentity) {
            opened = fs.fstatSync(fd, { bigint: true });
            if (!opened.isFile() || !sameFileIdentity(opened, named)) {
                failWith(changedMessage);
            }
        } else {
            opened = fs.fstatSync(fd);
            if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o777) !== 0o600 || opened.size > maxBytes) {
                failWith(invalidMessage);
            }
        }
        const bytes = fs.readFileSync(fd);
        if (verifyIdentity) {
            const after = fs.fstatSync(fd, { bigint: true });
            const last = fs.lstatSync(file, { bigint: true });
            if (
                !last.isFile() || last.isSymbolicLink()
                || !sameFileIdentity(opened, after)
                || !sameFileIdentity(after, last)
                || BigInt(bytes.length) !== opened.size
            ) {
                failWith(options.readChangedMessage || '文件读取期间变化');
            }
        } else if (bytes.length > maxBytes) {
            failWith(invalidMessage);
        }
        return {
            file,
            bytes,
            sha256: sha256Bytes(bytes),
            ...(parseJson ? { value: JSON.parse(bytes.toString('utf8')) } : {})
        };
    } finally {
        fs.closeSync(fd);
    }
}

function resolveWithinControlledRoot(file, root, options = {}) {
    const {
        onError = message => { throw new Error(message); },
        outsideMessage = 'Operator file outside controlled runtime',
        assertSafeDirectory = null
    } = options;
    const failWith = message => {
        onError(message);
        throw new Error(message);
    };
    if (typeof file !== 'string' || !file || file.split(/[\\/]/).includes('..')) {
        failWith(outsideMessage);
    }
    const candidatePath = path.isAbsolute(file) ? file : path.resolve(file);
    const resolved = relocatePathWithinRoot(candidatePath, root);
    if (!resolved) failWith(outsideMessage);
    if (typeof assertSafeDirectory === 'function') {
        assertSafeDirectory(path.dirname(resolved));
    }
    return resolved;
}

function isAnchoredNearFingerprint(before, expected, maxDistance = 2) {
    if (typeof before !== 'string' || typeof expected !== 'string') return false;
    if (!/^[a-f0-9]{48,63}$/.test(before) || !/^[a-f0-9]{64}$/.test(expected)) return false;
    const anchored = (before.slice(0, 16) === expected.slice(0, 16) && before.slice(-16) === expected.slice(-16))
        || before.slice(0, 32) === expected.slice(0, 32)
        || before.slice(-32) === expected.slice(-32);
    if (!anchored) return false;
    let previous = Array.from({ length: expected.length + 1 }, (_, index) => index);
    for (let row = 1; row <= before.length; row += 1) {
        const current = [row];
        for (let col = 1; col <= expected.length; col += 1) {
            const cost = before[row - 1] === expected[col - 1] ? 0 : 1;
            current[col] = Math.min(previous[col] + 1, current[col - 1] + 1, previous[col - 1] + cost);
        }
        previous = current;
    }
    return previous[expected.length] <= maxDistance;
}

module.exports = {
    sha256Bytes,
    deepFreeze,
    sameFileIdentity,
    readBoundedPrivateFile,
    resolveWithinControlledRoot,
    isAnchoredNearFingerprint
};
