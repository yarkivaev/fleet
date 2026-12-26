import { checkId } from './target.js';
import { setTimeout as sleep } from 'node:timers/promises';

export function status(view, { now = Date.now(), ttl = 60000 } = {}) {
    return Object.keys(view.desired?.nodes ?? {}).map(node => {
        const row = Object.hasOwn(view.reports, node) ? view.reports[node] : undefined;
        let phase = row?.generation === view.generation ? row.phase : 'Pending';
        if (!Number.isFinite(row?.at) || now - row.at >= ttl || row.at > now + 5000) phase = 'Offline';
        return { node, phase, lastSeen: row?.at, revision: view.desired.revision,
            denied: phase === 'InsufficientPermissions' ? row.denied : undefined, applied: row?.applied, owner: view.owner === node };
    });
}

// Read live state on every pass. A previous report never authorizes a write.
export async function reconcile(node, store, adapter) {
    checkId(node);
    let view = await store.read(node);
    if (!view.desired || !Object.hasOwn(view.desired.nodes, node)) return 'Unmanaged';
    const { desired, generation, owner } = view;
    const context = { node, generation, revision: desired.revision };
    const target = desired.nodes[node];
    const previous = view.reports[node]?.applied;
    function report(phase, turn = 'keep', denied) {
        const row = { phase, ...(denied && { denied }), generation, at: Date.now(),
            applied: phase === 'Ready' ? desired.revision : previous ?? null };
        return store.commit(view, node, row, turn);
    }
    async function finish(phase, turn) {
        return await report(phase, turn) ? phase : 'Conflict';
    }

    try {
        const action = await adapter.inspect(target, context);
        if (action === null) return finish('Ready', owner === node ? 'release' : 'keep');
        if (!action || typeof action !== 'object') throw new TypeError('Invalid action');
        if (action.denied) {
            return await report('InsufficientPermissions', 'keep', action.denied) ? 'InsufficientPermissions' : 'Conflict';
        }
        if (owner && owner !== node) return finish('Pending');
        if (action.wait === true) return finish('Waiting', owner === node ? 'claim' : 'keep');
        if (adapter.safe && await adapter.safe(action, context) !== true) return finish('Blocked');
        const token = await report('Updating', 'claim');
        if (!token) return 'Conflict';
        view = { ...view, turn: token, owner: node };
        await adapter.apply(action, { ...context, token });
        return 'Updating';
    } catch (error) {
        // Preserve the original exception locally. Never persist adapter error text.
        await report('Error').catch(() => {});
        throw error;
    }
}

export async function run(node, store, adapter, { signal, interval = 10000, onError } = {}) {
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2147483647) {
        throw new RangeError('Invalid interval');
    }
    while (!signal?.aborted) {
        try {
            await reconcile(node, store, adapter);
        } catch (error) {
            if (!onError) throw error;
            await onError(error);
        }
        try {
            await sleep(interval, undefined, { signal });
        } catch (error) {
            if (!signal?.aborted) throw error;
        }
    }
}

export { memoryStore } from './memory.js';
