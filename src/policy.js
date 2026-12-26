import { createHash } from 'node:crypto';
import { name, resource } from './kube.js';
import { checkId } from './target.js';

export function digest(data) {
    return createHash('sha256').update(JSON.stringify(Object.entries(data).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0))).digest('hex');
}

export function identity(config) {
    checkId(config.node);
    const namespace = name(config.namespace, true);
    const agent = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { namespace, name: 'fleet-agent' } };
    const scopes = new Map();
    for (const { kind, apiVersion, metadata, create = false } of config.allow) {
        const row = resource({ kind, apiVersion, metadata });
        if (row.namespace === namespace || scopes.has(row.path) || typeof create !== 'boolean') {
            throw new Error('Invalid or duplicate scope. Reserve a dedicated agent namespace');
        }
        scopes.set(row.path, { ...row, create });
    }
    return { namespace, agent, scopes };
}

export function checks(config) {
    const { namespace, agent, scopes } = identity(config);
    const result = [];
    function add({ group, namespace, resource, name }, ...verbs) {
        for (const verb of verbs) result.push({ group, namespace, resource, verb, ...(verb === 'create' || !name ? {} : { name }) });
    }
    add(resource(agent), 'get', 'patch');
    const maps = { namespace, group: '', resource: 'configmaps' };
    add(maps, 'create', 'get');
    if (!config.etcd) {
        add({ ...maps, resource: 'secrets', name: 'fleet-desired' }, 'get');
        add({ ...maps, name: 'fleet-report' }, 'patch');
    }
    for (const row of scopes.values()) {
        add(row, 'get', 'patch');
        if (row.create) add(row, 'create');
    }
    return result;
}

export function validate(config, target) {
    const { scopes } = identity(config);
    const seen = new Set();
    if (!Array.isArray(target.resources) || Object.keys(target).some(k => !['resources', 'agent'].includes(k))) {
        throw new Error('Expected resources and optional agent');
    }
    for (const manifest of target.resources) {
        const { path } = resource(manifest);
        if (seen.has(path) || !scopes.has(path)) throw new Error('Duplicate or unauthorized resource ' + path);
        if ('status' in manifest || Object.keys(manifest.metadata).some(k =>
            !['namespace', 'name', 'labels', 'annotations'].includes(k))) throw new Error('Use declarative metadata');
        if (manifest.kind === 'Secret' && manifest.stringData) throw new Error('Use base64 Secret data');
        seen.add(path);
    }
    if (target.agent) {
        const { data, sha256, image } = target.agent;
        if (!data?.['agent.js'] || !data['package.json'] || digest(data) !== sha256 ||
            Object.values(data).some(v => typeof v !== 'string') ||
            !/^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Invalid agent release');
    }
}
