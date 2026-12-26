import { revision } from './target.js';
import { etcdStore } from './etcd.js';
import { transport } from './kube.js';
import { readFileSync } from 'node:fs';

export function remoteStore({ endpoint, prefix }, dir) {
    const request = transport(endpoint, () => ({
        ca: readFileSync(dir + '/ca.crt'), cert: readFileSync(dir + '/tls.crt'), key: readFileSync(dir + '/tls.key')
    }));
    return etcdStore((path, body) => request(path, 'POST', body), { prefix });
}

// One Recreate agent in one cluster. A Secret holds intent, a ConfigMap holds observations.
export function localStore({ namespace, node }, call) {
    const base = '/api/v1/namespaces/' + namespace;
    const desiredPath = base + '/secrets/fleet-desired';
    const reportPath = base + '/configmaps/fleet-report';
    return {
        async read() {
            const value = await call(desiredPath);
            const target = JSON.parse(Buffer.from(value.data.target, 'base64').toString());
            const report = await call(reportPath);
            const row = JSON.parse(report.data?.report ?? 'null');
            return { desired: revision({ [node]: target }), generation: value.metadata.resourceVersion,
                reportVersion: report.metadata.resourceVersion, reports: row ? { [node]: row } : {} };
        },
        async commit(view, id, row) {
            if (id !== node || (await call(desiredPath)).metadata.resourceVersion !== view.generation) return false;
            try {
                const result = await call(reportPath, 'PATCH', {
                    metadata: { resourceVersion: view.reportVersion }, data: { report: JSON.stringify(row) }
                }, 'application/merge-patch+json');
                view.reportVersion = result.metadata.resourceVersion;
                return view.reportVersion;
            } catch (error) {
                if (error.status === 409) return false;
                throw error;
            }
        }
    };
}
