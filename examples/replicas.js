import assert from 'node:assert/strict';
import { memoryStore, reconcile, status } from '@yarkivaev/fleet';

const store = memoryStore();
const live = { east: 1, west: 0 };
const adapter = {
    inspect(target, { node }) {
        return live[node] === target ? null : { size: target };
    },
    apply({ size }, { node }) {
        live[node] = size;
    }
};

await store.publish({ east: 3, west: 2 }, 'initial');
for (let pass = 0; pass < 4; pass++) {
    for (const node of Object.keys(live)) await reconcile(node, store, adapter);
}
console.table(status(await store.read()).map(({ node, phase }) => ({ node, phase, size: live[node] })));
assert.deepEqual(live, { east: 3, west: 2 });
