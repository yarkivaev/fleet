import { revision } from './target.js';

// Single-process reference implementation. All comparisons and writes are synchronous.
export function memoryStore({ ttl = 180000, now = Date.now } = {}) {
    if (!Number.isSafeInteger(ttl) || ttl < 1) throw new RangeError('Invalid TTL');
    let desired, generation, owner, turn, expires;
    let sequence = 0;
    const reports = new Map();
    function expire() {
        if (now() >= expires) owner = turn = expires = undefined;
    }
    return {
        async publish(nodes, expected) {
            const next = revision(nodes);
            if (desired?.revision === next.revision) return next.revision;
            if (expected !== undefined && expected !== (desired?.revision ?? 'initial')) {
                throw new Error('Unexpected previous revision');
            }
            desired = next;
            generation = String(++sequence);
            return next.revision;
        },
        async read() {
            expire();
            return structuredClone({ desired, generation, owner, turn, reports: Object.fromEntries(reports) });
        },
        async commit(view, node, row, operation) {
            expire();
            if (generation !== view.generation || turn !== view.turn) return false;
            if (operation === 'claim') {
                if (owner && owner !== node) return false;
                owner = node;
                expires = now() + ttl;
                turn = String(++sequence);
            } else if (operation === 'release') {
                if (owner !== node) return false;
                owner = turn = expires = undefined;
            }
            reports.set(node, structuredClone(row));
            return turn ?? true;
        }
    };
}
