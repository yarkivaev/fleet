import { createHash } from 'node:crypto';

export function checkId(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(id)) {
        throw new TypeError('Invalid node id');
    }
}

function validate(value, ancestors) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
    if (typeof value !== 'object' || ancestors.has(value) || typeof value.toJSON === 'function' ||
        (!Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value)))) {
        throw new TypeError('Targets must be JSON data');
    }
    ancestors.add(value);
    for (const child of Array.isArray(value) ? value : Object.values(value)) validate(child, ancestors);
    ancestors.delete(value);
}

export function revision(nodes) {
    if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) {
        throw new TypeError('Expected a map of node ids to targets');
    }
    for (const id of Object.keys(nodes)) checkId(id);
    validate(nodes, new Set());
    const json = JSON.stringify(nodes);
    return { nodes: JSON.parse(json), revision: createHash('sha256').update(json).digest('hex') };
}
