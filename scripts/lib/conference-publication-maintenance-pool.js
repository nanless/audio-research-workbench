'use strict';

// 有界并行重放已采纳的会议 Reader 维护批次，按真实注册集合核对全部结果。
const { isDeepStrictEqual } = require('node:util');
const { snapshotPublicationMaintenanceRegistry } = require('./conference-reader-review-maintenance');
const MAX_LANES = 4;

// runLane is the fixed private author bridge's worker dispatcher. Every lane
// independently verifies its full canonical registry and runs the ordinary
// adoption/qualification code for exactly the IDs in that lane.
async function checkPublicationMaintenanceInParallel(maintenanceInput, runLane, maxLanes) {
    if (typeof runLane !== 'function' || !Number.isInteger(maxLanes) || maxLanes < 1 || maxLanes > MAX_LANES) {
        throw new Error('Publication maintenance worker count must be from 1 to ' + MAX_LANES);
    }
    const registry = snapshotPublicationMaintenanceRegistry(maintenanceInput);
    const lanes = Array.from({ length: Math.min(maxLanes, registry.batches.length) }, () => ({ weight: 0, batchIds: [] }));
    // Use child counts only for scheduling. They grant no review authority.
    const sorted = registry.batches.slice().sort((a, b) => b.children - a.children || a.locator.batchId.localeCompare(b.locator.batchId));
    for (const batch of sorted) {
        const lane = lanes.reduce((best, entry) => entry.weight < best.weight ? entry : best);
        lane.batchIds.push(batch.locator.batchId);
        lane.weight += Math.max(1, batch.children);
    }
    const results = await Promise.allSettled(lanes.map(async ({ batchIds }) => {
        const result = await runLane({ maintenanceInput, registry, batchIds });
        if (!result || Object.keys(result).length !== 1 || !Array.isArray(result.batchIds)
                || result.batchIds.length !== batchIds.length || batchIds.some((id, index) => id !== result.batchIds[index])) {
            throw new Error('Publication maintenance worker result does not match assigned batches');
        }
    }));
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
    if (!isDeepStrictEqual(snapshotPublicationMaintenanceRegistry(maintenanceInput), registry)) {
        throw new Error('Publication maintenance registry changed before joining workers');
    }
    return true;
}

module.exports = { checkPublicationMaintenanceInParallel };
