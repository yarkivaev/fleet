// Run in separate working directories for each agent. Use only with a disposable local server.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { run, status } from '@yarkivaev/fleet';
import { etcdStore } from '@yarkivaev/fleet/etcd';

const endpoint = process.env.TEST_ETCD_URL ?? 'http://127.0.0.1:2379';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) throw new Error('Use a local test server');

const store = etcdStore(async (path, body) => {
    const response = await fetch(endpoint + path, {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) throw new Error('Gateway error ' + response.status);
    return response.json();
}, { prefix: '/examples/files/' });

const [command, arg] = process.argv.slice(2);
if (command === 'publish') {
    console.log(await store.publish({ east: arg, west: arg }));
} else if (command === 'status') {
    console.table(status(await store.read()));
} else if (command === 'agent' && ['east', 'west'].includes(arg)) {
    const file = arg + '.txt';
    await run(arg, store, {
        async inspect(text) {
            if (typeof text !== 'string') throw new TypeError('Expected text');
            try {
                if (await readFile(file, 'utf8') === text) return null;
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
            return { text };
        },
        async apply({ text }) {
            const temp = file + '.' + randomUUID();
            await writeFile(temp, text, { flag: 'wx' });
            await rename(temp, file);
        }
    }, { interval: 1000, onError: console.error });
} else {
    throw new Error('Expected publish <text>, status or agent <east|west>');
}
