import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { etcdStore } from '../src/etcd.js';
import { reconcile } from '../src/index.js';
import { contracts } from './contracts.js';

const url = process.env.TEST_ETCD_URL;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('Set TEST_ETCD_URL to a disposable loopback server');

async function call(path, request) {
    const response = await fetch(url + path, {
        method: 'POST', body: JSON.stringify(request), signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
}

const create = () => etcdStore(call, { prefix: '/test/' + randomUUID() + '/', leaseSeconds: 2 });
contracts(create);

test('lease expires on the server when its owner disappears', async () => {
    const db = create();
    await db.publish({ a: 1, b: 2 });
    const adapter = { inspect: () => ({}), apply() {} };
    assert.equal(await reconcile('a', db, adapter), 'Updating');
    for (let i = 0; i < 30 && (await db.read()).owner; i++) await sleep(200);
    assert.equal(await reconcile('b', db, adapter), 'Updating');
});
