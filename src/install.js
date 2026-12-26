import { readFileSync } from 'node:fs';
import { checks, digest, identity, validate } from './policy.js';
import { bundleMap } from './kubernetes.js';

export function release(image) {
    const files = ['agent', 'index', 'memory', 'target', 'etcd', 'store', 'kube', 'kubernetes', 'policy'];
    const data = { 'package.json': '{"type":"module"}' };
    for (const file of files) data[file + '.js'] = readFileSync(new URL('./' + file + '.js', import.meta.url), 'utf8');
    return { data, sha256: digest(data), image };
}

export function desired(config, target) {
    validate(config, target);
    return { apiVersion: 'v1', kind: 'Secret', metadata: { namespace: config.namespace, name: 'fleet-desired' },
        data: { target: Buffer.from(JSON.stringify(target)).toString('base64') } };
}

export function install(config, target = { resources: [] }) {
    const { namespace } = identity(config);
    const name = 'fleet-agent';
    const labels = { app: name };
    const metadata = { namespace, name };
    const apiGroup = 'rbac.authorization.k8s.io';
    const rbac = apiGroup + '/v1';
    const items = [
        { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } },
        { apiVersion: 'v1', kind: 'ServiceAccount', metadata }
    ];
    const roles = new Map();
    for (const row of checks(config)) {
        if (!roles.has(row.namespace)) roles.set(row.namespace, []);
        roles.get(row.namespace).push({ apiGroups: [row.group], resources: [row.resource],
            verbs: [row.verb], ...(row.name && { resourceNames: [row.name] }) });
    }
    for (const [ns, rules] of roles) {
        const role = { name: name + '-' + namespace, namespace: ns };
        items.push({ apiVersion: rbac, kind: 'Role', metadata: role, rules },
            { apiVersion: rbac, kind: 'RoleBinding', metadata: role,
                roleRef: { apiGroup, kind: 'Role', name: role.name },
                subjects: [{ kind: 'ServiceAccount', name, namespace }] });
    }
    const code = bundleMap(namespace, release(config.image ?? 'node:22-alpine'));
    const settings = { apiVersion: 'v1', kind: 'ConfigMap', metadata: {
        namespace, name: 'fleet-settings-' + digest(config).slice(0, 40)
    }, immutable: true, data: { 'config.json': JSON.stringify(config) } };
    const volumes = [
        { name: 'code', configMap: { name: code.metadata.name } },
        { name: 'settings', configMap: { name: settings.metadata.name } }
    ];
    const volumeMounts = [
        { name: 'code', mountPath: '/fleet', readOnly: true },
        { name: 'settings', mountPath: '/etc/fleet', readOnly: true }
    ];
    if (config.etcd) {
        if (config.etcd.endpoint?.startsWith('https://') !== true) throw new Error('Expected HTTPS etcd gateway');
        volumes.push({ name: 'credentials', secret: { secretName: 'fleet-etcd' } });
        volumeMounts.push({ name: 'credentials', mountPath: '/etc/credentials', readOnly: true });
    } else {
        items.push(desired(config, target), { apiVersion: 'v1', kind: 'ConfigMap',
            metadata: { namespace, name: 'fleet-report' } });
    }
    const container = {
        name: 'agent', image: config.image ?? 'node:22-alpine', command: ['node', '/fleet/agent.js'],
        volumeMounts, securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] } },
        readinessProbe: { httpGet: { path: '/ready', port: 8080 }, periodSeconds: 5 },
        resources: { requests: { cpu: '25m', memory: '64Mi' }, limits: { memory: '256Mi' } }
    };
    items.push(code, settings, { apiVersion: 'apps/v1', kind: 'Deployment', metadata,
        spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels },
            template: { metadata: { labels }, spec: { serviceAccountName: name,
                securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } },
                containers: [container], volumes } } } });
    return { apiVersion: 'v1', kind: 'List', items };
}
