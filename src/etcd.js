import { revision, checkId } from './target.js';

const encode = data => Buffer.from(data).toString('base64');
const decode = data => Buffer.from(data, 'base64').toString('utf8');

function unpack(row) {
    if (!row) return undefined;
    const value = JSON.parse(decode(row.value));
    if (revision(value.nodes).revision !== value.revision) throw new Error('Invalid stored revision');
    return value;
}

// call(path, json) provides authenticated access to an etcd v3 JSON gateway.
// Keep all 64-bit ids and revisions as decimal strings.
export function etcdStore(call, { prefix = '/fleet/v1/', leaseSeconds = 180 } = {}) {
    if (typeof prefix !== 'string' || !/^\/(?:[\w.-]+\/)+$/.test(prefix)) throw new TypeError('Invalid prefix');
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1) throw new RangeError('Invalid lease');
    const key = name => encode(prefix + name);
    const compare = (name, mod) => ({
        key: key(name), target: 'MOD', result: 'EQUAL', mod_revision: mod ?? '0'
    });
    const put = (name, value, lease) => ({ request_put: { key: key(name), value: encode(value), lease } });
    const range = name => ({ request_range: { key: key(name) } });
    const txn = (compare, success) => call('/v3/kv/txn', { compare, success, failure: [] });

    return {
        async publish(nodes, expected) {
            const next = revision(nodes);
            const raw = JSON.stringify(next);
            if (Buffer.byteLength(raw) > 1000000) throw new RangeError('Target exceeds 1 MB');
            const current = (await call('/v3/kv/range', { key: key('desired') })).kvs?.[0];
            const previous = unpack(current)?.revision;
            if (previous === next.revision) return previous;
            if (expected !== undefined && expected !== (previous ?? 'initial')) {
                throw new Error('Unexpected previous revision');
            }
            const result = await txn([compare('desired', current?.mod_revision)], [put('desired', raw)]);
            if (!result.succeeded) throw new Error('Concurrent publication');
            return next.revision;
        },
        async read(node) {
            if (node !== undefined) checkId(node);
            const reports = range('reports/' + (node ?? ''));
            if (!node) reports.request_range.range_end = key('reports0');
            const { responses } = await txn([], [range('desired'), range('turn'), reports]);
            const [target, turn, rows] = responses.map(r => r.response_range.kvs ?? []);
            return {
                desired: unpack(target[0]), generation: target[0]?.mod_revision,
                owner: turn.length ? decode(turn[0].value) : undefined, turn: turn[0]?.mod_revision,
                reports: Object.fromEntries(rows.map(r => [decode(r.key).split('/').pop(), JSON.parse(decode(r.value))]))
            };
        },
        async commit(view, node, row, operation) {
            checkId(node);
            const tests = [compare('desired', view.generation), compare('turn', view.turn)];
            const writes = [put('reports/' + node, JSON.stringify(row))];
            if (operation === 'claim') {
                if (view.owner && view.owner !== node) return false;
                const { ID } = await call('/v3/lease/grant', { TTL: String(leaseSeconds) });
                if (!ID || ID === '0') throw new Error('Missing lease');
                writes.push(put('turn', node, ID));
            } else if (operation === 'release') {
                if (view.owner !== node) return false;
                writes.push({ request_delete_range: { key: key('turn') } });
            }
            const result = await txn(tests, writes);
            return result.succeeded ? result.header.revision : false;
        }
    };
}
