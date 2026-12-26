import { readFileSync } from 'node:fs';
import { run } from './index.js';
import { kubernetes, inCluster } from './kubernetes.js';
import { localStore, remoteStore } from './store.js';
import { createServer } from 'node:http';

const config = JSON.parse(readFileSync('/etc/fleet/config.json', 'utf8'));
const call = inCluster();
const store = config.etcd ? remoteStore(config.etcd, '/etc/credentials') : localStore(config, call);
const adapter = kubernetes(config, call);
let connected = 0;
const server = createServer((req, res) => {
    res.writeHead(Date.now() - connected < 60000 ? 200 : 503).end();
});
server.listen(8080);
const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
const read = store.read;
store.read = async node => {
    const result = await read(node);
    connected = Date.now();
    return result;
};
try {
    await run(config.node, store, adapter, {
        signal: controller.signal,
        onError(error) { console.error('Reconciliation failed', error.status ?? error.code ?? error.name); }
    });
} finally {
    server.close();
}
