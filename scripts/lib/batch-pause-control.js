'use strict';

// Reusable graceful `.pause` sentinel control primitives for long-running
// Daily / Conference / History batch workflows.
// Workers check the pause boundary between papers so the in-flight paper always
// finishes its atomic persistence cleanly before the queue stops dispatching.

const fs = require('node:fs');
const { writeImmutableFile, recoverImmutableFileLink } = require('./immutable-file.js');

const DEFAULT_MAX_PAUSE_BYTES = 1024 * 1024;

function isPauseRequested(pauseFile) {
    if (typeof pauseFile !== 'string' || !pauseFile) return false;
    const stat = fs.lstatSync(pauseFile, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        throw new Error(`暂停标记文件不安全（须为单硬链接普通文件）：${pauseFile}`);
    }
    return true;
}

function writePauseSentinel(pauseFile, payloadBytes, options = {}) {
    const {
        onError = message => { throw new Error(message); },
        onReadExisting = null,
        maxBytes = DEFAULT_MAX_PAUSE_BYTES
    } = options;
    recoverImmutableFileLink(pauseFile, onError, maxBytes);
    if (typeof onReadExisting === 'function') {
        const existing = onReadExisting(pauseFile);
        if (existing) {
            return { status: 'already-pause-requested', existing };
        }
    }
    const rejectWrite = (message, details) => {
        try {
            onError(message, details);
        } catch (err) {
            if (details?.code === 'IMMUTABLE_FILE_CONTENT_CONFLICT' && !err.code) {
                err.code = details.code;
            }
            throw err;
        }
    };
    try {
        const status = writeImmutableFile(pauseFile, payloadBytes, rejectWrite);
        return { status: status === 'created' ? 'pause-requested' : 'already-pause-requested', existing: null };
    } catch (error) {
        if (error?.code !== 'IMMUTABLE_FILE_CONTENT_CONFLICT' || typeof onReadExisting !== 'function') {
            throw error;
        }
        const winner = onReadExisting(pauseFile);
        if (!winner) throw error;
        return { status: 'already-pause-requested', existing: winner };
    }
}

function clearPauseSentinel(pauseFile, options = {}) {
    const { onError = message => { throw new Error(message); } } = options;
    const stat = fs.lstatSync(pauseFile, { throwIfNoEntry: false });
    if (!stat) return { status: 'already-running' };
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        onError(`暂停标记文件不安全（须为单硬链接普通文件）：${pauseFile}`);
        throw new Error(`暂停标记文件不安全（须为单硬链接普通文件）：${pauseFile}`);
    }
    fs.unlinkSync(pauseFile);
    return { status: 'resumed' };
}

function checkPauseBoundary(pauseFile, onPaused = null) {
    if (!isPauseRequested(pauseFile)) return false;
    if (typeof onPaused === 'function') onPaused(pauseFile);
    return true;
}

module.exports = {
    DEFAULT_MAX_PAUSE_BYTES,
    isPauseRequested,
    writePauseSentinel,
    clearPauseSentinel,
    checkPauseBoundary
};
