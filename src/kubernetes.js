import { isDeepStrictEqual } from 'node:util';
import { checks, identity, validate } from './policy.js';
import { denied, inCluster, inspectResource, ready, resource } from './kube.js';
export { inCluster, ready } from './kube.js';
export { checks, validate } from './policy.js';

export function bundleMap(namespace, release) {
    return { apiVersion: 'v1', kind: 'ConfigMap', immutable: true,
        metadata: { namespace, name: 'fleet-code-' + release.sha256.slice(0, 48) }, data: release.data };
}

async function self(call, agent, release) {
    const path = resource(agent).path;
    const live = await call(path);
    if (!ready(live)) return { wait: true };
    if (!release) return null;
    const pod = live.spec.template.spec;
    const container = pod.containers.findIndex(c => c.name === 'agent');
    const volume = pod.volumes.findIndex(v => v.name === 'code');
    if (container < 0 || !pod.volumes[volume]?.configMap) throw new Error('Unexpected agent layout');
    const bundle = bundleMap(agent.metadata.namespace, release);
    if (pod.containers[container].image === release.image &&
        pod.volumes[volume].configMap.name === bundle.metadata.name) return null;
    return { bundle, path, method: 'PATCH', type: 'application/json-patch+json', body: [
        { op: 'test', path: '/metadata/resourceVersion', value: live.metadata.resourceVersion },
        { op: 'replace', path: '/spec/template/spec/containers/' + container + '/image', value: release.image },
        { op: 'replace', path: '/spec/template/spec/volumes/' + volume + '/configMap/name', value: bundle.metadata.name }
    ] };
}

export function kubernetes(config, call = inCluster()) {
    const { agent, scopes } = identity(config);
    const permissions = checks(config);
    return {
        async inspect(target) {
            validate(config, target);
            const missing = await denied(call, permissions);
            if (missing) return { denied: missing };
            const upgrade = await self(call, agent, target.agent);
            if (upgrade) return upgrade;
            let waiting = false;
            for (const manifest of target.resources) {
                const action = await inspectResource(call, manifest, scopes.get(resource(manifest).path).create);
                if (action?.wait) {
                    if (manifest.kind === 'PersistentVolumeClaim') waiting = true;
                    else return action;
                } else if (action) return action;
            }
            return waiting ? { wait: true } : null;
        },
        async apply({ bundle, path, method, body, type }) {
            if (bundle) {
                try { await call(resource(bundle).base, 'POST', bundle); }
                catch (error) {
                    if (error.status !== 409) throw error;
                    const existing = await call(resource(bundle).path);
                    if (!existing.immutable || !isDeepStrictEqual(existing.data, bundle.data) ||
                        existing.binaryData || existing.metadata.deletionTimestamp) throw new Error('Bundle conflict');
                }
            }
            return call(path, method, body, type);
        }
    };
}
