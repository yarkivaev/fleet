import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inCluster, kubernetes } from '../src/kubernetes.js';
import { localStore } from '../src/store.js';
import { reconcile, status } from '../src/index.js';

const [dir, endpoint, ...phases] = process.argv.slice(2);
const config = JSON.parse(readFileSync('examples/cluster.json'));
const call = inCluster(dir, endpoint);
const db = localStore(config, call);
for (const expected of phases) {
    const phase = await reconcile(config.node, db, kubernetes(config, call));
    console.log(phase);
    assert.equal(phase, expected);
    const [row] = status(await db.read());
    assert.equal(row.phase, expected);
    if (phase === 'InsufficientPermissions') assert.equal(row.denied.verb, 'patch');
}
