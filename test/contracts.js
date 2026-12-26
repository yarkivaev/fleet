import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, status } from '../src/index.js';

export function contracts(create) {
    test('publish is idempotent and rejects stale expectations', async () => {
        const db = create();
        assert.deepEqual(status(await db.read()), []);
        const id = await db.publish({ a: 1 }, 'initial');
        const first = await db.read();
        assert.equal(await db.publish({ a: 1 }, 'initial'), id);
        assert.equal((await db.read()).generation, first.generation);
        await assert.rejects(db.publish({ b: 2 }, 'initial'));
        await db.publish({ b: 2 }, id);
        assert.equal(await reconcile('a', db, {}), 'Unmanaged');
    });

    test('two agents inspecting the same revision cannot both acquire the turn', async () => {
        const db = create();
        await db.publish({ a: 1, b: 2 });
        const barrier = Promise.withResolvers();
        let count = 0;
        const writes = [];
        const adapter = {
            async inspect(size) {
                if (++count === 2) barrier.resolve();
                await barrier.promise;
                return { size };
            },
            apply(action, { node, token }) {
                assert.ok(BigInt(token) > 0n);
                writes.push(node);
            }
        };
        const results = await Promise.all(['a', 'b'].map(node => reconcile(node, db, adapter)));
        assert.deepEqual(results.sort(), ['Conflict', 'Updating']);
        assert.equal(writes.length, 1);
        const owner = writes[0];
        const other = owner === 'a' ? 'b' : 'a';
        assert.equal(await reconcile(other, db, adapter), 'Pending');
        const before = await db.read();
        assert.equal(await reconcile(owner, db, { inspect: () => ({ wait: true }) }), 'Waiting');
        assert.notEqual((await db.read()).turn, before.turn);
        assert.equal(await db.commit(before, owner, {}, 'release'), false);
        assert.equal(await reconcile(owner, db, { inspect: () => null }), 'Ready');
        assert.equal((await db.read()).owner, undefined);
        assert.equal(await reconcile(other, db, adapter), 'Updating');
        assert.deepEqual(status(await db.read()).map(r => r.phase).sort(), ['Ready', 'Updating']);
    });

    test('an intervening publication invalidates an action even after rollback', async () => {
        const db = create();
        await db.publish({ a: 1 });
        const result = await reconcile('a', db, {
            async inspect() {
                await db.publish({ a: 2 });
                await db.publish({ a: 1 });
                return { size: 1 };
            },
            apply: assert.fail
        });
        assert.equal(result, 'Conflict');
    });

    test('a failed apply keeps its turn, redacts errors and recovers by inspection', async () => {
        const db = create();
        await db.publish({ a: 1 });
        await assert.rejects(reconcile('a', db, {
            inspect: () => ({}), apply() { throw new Error('sensitive'); }
        }), /sensitive/);
        const view = await db.read();
        assert.equal(view.owner, 'a');
        assert.equal(view.reports.a.phase, 'Error');
        assert.ok(!JSON.stringify(view).includes('sensitive'));
        await reconcile('a', db, { inspect: () => null });
        assert.equal(status(await db.read())[0].phase, 'Ready');
        await db.publish({ a: 2 });
        assert.equal(status(await db.read())[0].phase, 'Pending');
    });
}
