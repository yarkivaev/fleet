#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { install, desired, release } from './install.js';
import { checks, validate } from './policy.js';
import { status } from './index.js';
import { execFileSync } from 'node:child_process';
import { remoteStore } from './store.js';

const [command, file, arg, expected] = process.argv.slice(2);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
function main() {
    if (command === 'release') {
        const agent = release(file);
        validate({ namespace: 'fleet', node: 'local', allow: [] }, { resources: [], agent });
        return agent;
    }
    if (!file) throw new Error('Usage: fleet install|desired|permissions|publish|status CONFIG [TARGET] or fleet release IMAGE');
    const config = json(file);
    if (command === 'install') return install(config, arg ? json(arg) : undefined);
    if (command === 'permissions') return checks(config);
    if (command === 'desired' && !config.etcd) return desired(config, json(arg));
    if (command === 'status' && !config.etcd && arg) {
        const get = resource => JSON.parse(execFileSync('kubectl', ['--context=' + arg,
            '--namespace=' + config.namespace, 'get', resource, '-o', 'json'], { maxBuffer: 2000000 }));
        const row = JSON.parse(get('configmap/fleet-report').data?.report ?? 'null');
        const generation = get('secret/fleet-desired').metadata.resourceVersion;
        const phase = !row || Date.now() - row.at >= 60000 ? 'Offline' :
            row.generation === generation ? row.phase : 'Pending';
        return { node: config.node, phase, lastSeen: row?.at, applied: row?.applied,
            denied: phase === 'InsufficientPermissions' ? row.denied : undefined };
    }
    if (config.etcd && process.env.FLEET_TLS_DIR) {
        const store = remoteStore(config.etcd, process.env.FLEET_TLS_DIR);
        if (command === 'status') return store.read().then(status);
        if (command === 'publish') return store.publish(json(arg), expected);
    }
    throw new Error('Invalid command, mode or missing FLEET_TLS_DIR');
}
console.log(JSON.stringify(await main(), null, 2));
