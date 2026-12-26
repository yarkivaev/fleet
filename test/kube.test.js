import test from 'node:test';
import assert from 'node:assert/strict';
import { install, release } from '../src/install.js';
import { checks, kubernetes, ready, validate } from '../src/kubernetes.js';
import { memoryStore, reconcile, status } from '../src/index.js';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(new URL('../examples/cluster.json', import.meta.url)));
const target = JSON.parse(readFileSync(new URL('../examples/target.json', import.meta.url)));
const agent = release('node@sha256:' + 'a'.repeat(64));
const granted = { status: { allowed: true } };
function live() {
    const object = install(config).items.at(-1);
    Object.assign(object.metadata, { generation: 2, resourceVersion: '42' });
    object.status = { observedGeneration: 2, updatedReplicas: 1, availableReplicas: 1, readyReplicas: 1, replicas: 1 };
    return object;
}

test('installation uses scoped roles and a single non-overlapping agent', () => {
    const { items } = install(config, target);
    assert.ok(items.every(item => !item.kind.startsWith('Cluster')));
    assert.equal(items.at(-1).spec.strategy.type, 'Recreate');
    assert.ok(items.find(o => o.metadata.name === 'fleet-desired').data.target);
    for (const check of checks(config)) {
        const role = items.find(o => o.kind === 'Role' && o.metadata.namespace === check.namespace);
        assert.ok(role.rules.some(r => r.verbs.includes(check.verb) && r.resources.includes(check.resource) &&
            r.apiGroups.includes(check.group) && r.resourceNames?.[0] === check.name));
    }
    const remote = install({ ...config, etcd: { endpoint: 'https://example.org' } });
    assert.ok(!remote.items.some(o => o.kind === 'Secret'));
});

test('reject unauthorized namespaces, invalid types, duplicate manifests and altered code', () => {
    const m = target.resources[0];
    assert.throws(() => validate(config, { resources: [m, m] }));
    assert.throws(() => validate(config, { resources: [{ ...m, kind: 'Node' }] }));
    assert.throws(() => validate(config, { resources: [{ ...m, metadata: { ...m.metadata, name: 'other' } }] }));
    assert.throws(() => validate(config, { ...target, agent: { ...agent, sha256: 'x' } }));
    assert.throws(() => validate(config, { ...target, agent: { ...agent, image: 'node:latest' } }));
    assert.throws(() => install({ ...config, namespace: 'default' }));
});

test('lost patch permission forbids Ready even without drift', async () => {
    const db = memoryStore();
    await db.publish({ west: target });
    const adapter = kubernetes(config, async (path, method, body) => {
        assert.equal(method, 'POST');
        const attr = body.spec.resourceAttributes;
        return attr.name === 'greeting' && attr.verb === 'patch' ? { status: { allowed: false } } : granted;
    });
    assert.equal(await reconcile('west', db, adapter), 'InsufficientPermissions');
    assert.equal(status(await db.read())[0].denied.name, 'greeting');
    assert.equal((await db.read()).owner, undefined);
});

test('self update stages immutable code before optimistic image and volume replacement', async () => {
    const writes = [];
    const current = live();
    const adapter = kubernetes(config, async (path, method, body) => {
        if (path.includes('selfsubject')) return granted;
        if (!method) return current;
        writes.push({ path, method, body });
    });
    const action = await adapter.inspect({ ...target, agent });
    await adapter.apply(action);
    assert.equal(writes[0].body.immutable, true);
    const [testVersion, image, volume] = writes[1].body;
    assert.equal(testVersion.value, '42');
    assert.equal(image.value, agent.image);
    assert.equal(volume.value, writes[0].body.metadata.name);
    current.metadata.generation++;
    assert.deepEqual(await adapter.inspect({ ...target, agent }), { wait: true });
});

test('a conflicting code bundle cannot be mounted', async () => {
    const adapter = kubernetes(config, async (path, method) => {
        if (path.includes('selfsubject')) return granted;
        if (path.includes('deployments')) return live();
        if (method === 'POST') throw Object.assign(new Error(), { status: 409 });
        return { immutable: true, data: {} };
    });
    await assert.rejects(adapter.apply(await adapter.inspect({ ...target, agent })), /Bundle conflict/);
});

test('readiness checks generations, stopped replicas, StatefulSet revisions, DaemonSet coverage and PVC binding', () => {
    const item = live();
    assert.ok(ready(item));
    item.status.observedGeneration--;
    assert.ok(!ready(item));
    item.status = { observedGeneration: 2 };
    item.spec.replicas = 0;
    assert.ok(ready(item));
    const stateful = live();
    stateful.kind = 'StatefulSet';
    stateful.status.currentRevision = 'v1';
    assert.ok(!ready(stateful));
    stateful.status.updateRevision = 'v1';
    assert.ok(ready(stateful));
    item.kind = 'DaemonSet';
    Object.assign(item.status, { desiredNumberScheduled: 2, numberAvailable: 2, updatedNumberScheduled: 1 });
    assert.ok(!ready(item));
    item.status.updatedNumberScheduled++;
    assert.ok(ready(item));
    item.kind = 'PersistentVolumeClaim';
    assert.ok(!ready(item));
    item.status.phase = 'Bound';
    assert.ok(ready(item));
});

test('server dry-run ignores bookkeeping and preserves the version guard on changes', async () => {
    const manifest = target.resources[0];
    const calls = [];
    let changed = false;
    const adapter = kubernetes(config, async (path, method, body, type) => {
        if (path.includes('selfsubject')) return granted;
        if (path.includes('deployments')) return live();
        if (!method) return { ...manifest, metadata: { ...manifest.metadata, resourceVersion: '31' } };
        if (path.includes('dryRun=All')) return { ...body, ...(changed && { data: { message: 'new' } }) };
        calls.push({ path, method, body, type });
    });
    assert.equal(await adapter.inspect(target), null);
    changed = true;
    await adapter.apply(await adapter.inspect(target));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.metadata.resourceVersion, '31');
    assert.equal(calls[0].type, 'application/apply-patch+yaml');
});
