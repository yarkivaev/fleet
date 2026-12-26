import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore, reconcile, run, status } from '../src/index.js';
import { contracts } from './contracts.js';

contracts(memoryStore);

test('a lost agent stops blocking others after expiry', async () => {
    let time = 0;
    const db = memoryStore({ now: () => time, ttl: 20 });
    const adapter = { inspect: () => ({}), apply() {} };
    await db.publish({ a: 1, b: 2 });
    await reconcile('a', db, adapter);
    const stale = await db.read();
    time = 20;
    assert.equal(await reconcile('b', db, adapter), 'Updating');
    assert.equal(await db.commit(stale, 'a', {}, 'release'), false);
    assert.equal((await db.read()).owner, 'b');
});

test('unsafe changes are blocked, old heartbeats go offline', async () => {
    const db = memoryStore();
    await db.publish({ a: false });
    const phase = await reconcile('a', db, { inspect: () => ({}), safe: () => false, apply: assert.fail });
    assert.equal(phase, 'Blocked');
    const view = await db.read();
    assert.equal(view.owner, undefined);
    assert.equal(status(view, { now: view.reports.a.at + 60000 })[0].phase, 'Offline');
});

test('reject invalid keys and malformed targets', async () => {
    const db = memoryStore();
    for (const invalid of [null, [], { 'a/b': 1 }, { a: undefined }, { a: NaN }]) {
        await assert.rejects(db.publish(invalid));
    }
});

test('loop retries transient errors and stops without overlapping passes', async () => {
    const db = memoryStore();
    const stop = new AbortController();
    let attempts = 0, failures = 0;
    await db.publish({ a: 1 });
    await run('a', db, {
        inspect() {
            if (++attempts === 1) throw new Error('temporary');
            stop.abort();
            return null;
        }
    }, { interval: 1, signal: stop.signal, onError() { failures++; } });
    assert.equal(attempts, 2);
    assert.equal(failures, 1);
});

test('corrects new drift on an already applied generation and ignores removed nodes', async () => {
    const db = memoryStore();
    const nodes = { a: { version: 3 } };
    await db.publish(nodes);
    nodes.a.version = 4;
    let live = 3;
    const adapter = {
        inspect({ version }) { return live === version ? null : { version }; },
        apply({ version }) { live = version; }
    };
    assert.equal(await reconcile('a', db, adapter), 'Ready');
    live = 0;
    assert.equal(await reconcile('a', db, adapter), 'Updating');
    assert.equal(live, 3);
    await db.publish({});
    assert.equal(await reconcile('a', db, adapter), 'Unmanaged');
    assert.equal(live, 3);
});
