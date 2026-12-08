'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { setImmediate } = require('node:timers/promises');

function harness() {
    const snapshot = { stateFileSha256: 'exact state', registryPresent: true,
        batches: [1, 3, 6, 1, 1, 3, 9, 2].map((children, i) => ({ locator: { batchId: 'batch-' + i }, children })) };
    const context = { module: { exports: {} }, require: name => name === 'node:util' ? require(name) :
        { snapshotPublicationMaintenanceRegistry: () => structuredClone(snapshot) } };
    const script = require.resolve('../scripts/lib/conference-publication-maintenance-pool.js');
    vm.runInNewContext(fs.readFileSync(script, 'utf8'), context, { filename: script });
    return { snapshot, run: context.module.exports.checkPublicationMaintenanceInParallel };
}

test('bounded deterministic lanes cover each canonical batch once and join after finishing', async () => {
    const { snapshot, run } = harness(), active = new Set(), covered = [], load = [];
    let maxActive = 0;
    assert.equal(await run({}, async ({ batchIds, registry }) => {
        assert.deepEqual(registry, snapshot);
        const id = batchIds[0]; active.add(id); maxActive = Math.max(active.size, maxActive);
        await setImmediate();
        load.push(batchIds.reduce((n, batchId) => n + snapshot.batches.find(batch => batch.locator.batchId === batchId).children, 0));
        covered.push(...batchIds); active.delete(id);
        return { batchIds };
    }, 4), true);
    assert.equal(maxActive, 4);
    assert.deepEqual(covered.sort(), snapshot.batches.map(batch => batch.locator.batchId));
    assert.deepEqual(load.sort((a,b)=>a-b), [5, 6, 6, 9]);
    assert.equal(active.size, 0);
});

test('a missing worker result or altered registry cannot produce a pass', async () => {
    const { snapshot, run } = harness();
    await assert.rejects(run({}, async () => ({ batchIds: [] }), 2), /does not match assigned batches/);
    await assert.rejects(run({}, async ({ batchIds }) => {
        snapshot.stateFileSha256 = 'changed during qualification'; return { batchIds };
    }, 3), /changed before joining/);
    await assert.rejects(run({}, async () => { throw new Error('worker qualification failed'); }, 4), /worker qualification failed/);
    await assert.rejects(run({}, async () => ({ batchIds: [] }), 5), /worker count/);
});
