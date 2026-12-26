import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';

const types = {
    Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets',
    ConfigMap: 'configmaps', Secret: 'secrets', Service: 'services', PersistentVolumeClaim: 'persistentvolumeclaims'
};

export function name(value, namespace = false) {
    if (typeof value !== 'string' || value.length > (namespace ? 63 : 253) ||
        (namespace && value.includes('.')) || !value.split('.').every(part =>
            /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(part))) throw new Error('Invalid Kubernetes name');
    return value;
}

export function resource({ kind, metadata, apiVersion }) {
    if (!Object.hasOwn(types, kind)) throw new Error('Unsupported kind');
    const group = ['Deployment', 'StatefulSet', 'DaemonSet'].includes(kind) ? 'apps' : '';
    const version = group ? 'apps/v1' : 'v1';
    if (apiVersion !== version) throw new Error('Invalid apiVersion');
    const namespace = name(metadata.namespace, true);
    const resource = types[kind];
    const base = (group ? '/apis/apps/v1' : '/api/v1') + '/namespaces/' + namespace + '/' + resource;
    return { group, namespace, resource, name: name(metadata.name), base, path: base + '/' + metadata.name };
}

export function transport(endpoint, credentials) {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('Expected HTTPS origin');
    }
    return (path, method = 'GET', body, type = 'application/json') => new Promise((resolve, reject) => {
        const options = credentials();
        const req = request(url, { ...options, path, method, signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': type, ...options.headers } }, res => {
            const chunks = [];
            res.on('error', reject);
            res.on('data', b => chunks.push(b));
            res.on('end', () => {
                if (res.statusCode >= 300) {
                    reject(Object.assign(new Error('HTTP ' + res.statusCode), { status: res.statusCode, method, path }));
                    return;
                }
                try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
                catch (error) { reject(error); }
            });
        });
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

export function inCluster(dir = '/var/run/secrets/kubernetes.io/serviceaccount', endpoint = 'https://kubernetes.default.svc') {
    return transport(endpoint, () => ({
        ca: readFileSync(dir + '/ca.crt'),
        headers: { Authorization: 'Bearer ' + readFileSync(dir + '/token', 'utf8').trim() }
    }));
}

export function ready({ kind, metadata, spec, status: s = {} }) {
    if (metadata.deletionTimestamp) return false;
    if (kind === 'PersistentVolumeClaim') return s.phase === 'Bound';
    if (!['Deployment', 'StatefulSet', 'DaemonSet'].includes(kind)) return true;
    if (!(s.observedGeneration >= metadata.generation)) return false;
    if (s.conditions?.some(c => c.type === 'Progressing' && c.status === 'False' &&
        c.reason === 'ProgressDeadlineExceeded')) throw new Error('Rollout deadline exceeded');
    if (kind === 'DaemonSet') return s.desiredNumberScheduled > 0 &&
        s.numberAvailable === s.desiredNumberScheduled && s.updatedNumberScheduled === s.desiredNumberScheduled &&
        !s.numberMisscheduled && !s.numberUnavailable;
    const count = spec.replicas ?? 1;
    if ([s.replicas, s.updatedReplicas, s.readyReplicas].some(n => (n ?? 0) !== count)) return false;
    if (!count) return true;
    return kind === 'Deployment' ? s.availableReplicas === count :
        Boolean(s.currentRevision) && s.currentRevision === s.updateRevision;
}

export async function denied(call, checks) {
    for (const attributes of checks) {
        const result = await call('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', 'POST', {
            apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
            spec: { resourceAttributes: attributes }
        });
        if (result.status?.allowed !== true || result.status.denied) return attributes;
    }
}

function comparable({ status, metadata, ...object }) {
    const { managedFields, resourceVersion, generation, ...fields } = metadata;
    return { ...object, metadata: fields };
}

export async function inspectResource(call, manifest, create) {
    const { base, path } = resource(manifest);
    let live;
    try { live = await call(path); }
    catch (error) {
        if (error.status !== 404 || !create) throw error;
        return { path: base + '?fieldManager=fleet', method: 'POST', body: manifest };
    }
    if (live.metadata.deletionTimestamp) return { wait: true };
    const action = {
        path: path + '?fieldManager=fleet&force=true', method: 'PATCH', type: 'application/apply-patch+yaml',
        body: { ...manifest, metadata: { ...manifest.metadata, resourceVersion: live.metadata.resourceVersion } }
    };
    const preview = await call(action.path + '&dryRun=All', action.method, action.body, action.type);
    if (!isDeepStrictEqual(comparable(live), comparable(preview))) return action;
    return ready(live) ? null : { wait: true };
}
