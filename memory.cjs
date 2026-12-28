'use strict';
const { walk } = require('./ast.cjs');
// Constructor syntax supplies hints only. The actual owner decides the storage,
// offsets and lengths, including views formed by branches and local aliases.
function arrayMemory(owner, selected) {
    const locals = new Map(),
        fields = new Map(),
        used = new Set();
    const field = (n) =>
        n?.type === 'MemberExpression' &&
        !n.computed &&
        n.object.type === 'ThisExpression' &&
        n.property.type === 'Identifier'
            ? n.property.name
            : undefined;
    function describe(n) {
        if (!n) return;
        if (n.type === 'Identifier') return locals.get(n.name);
        if (field(n)) return fields.get(field(n));
        if (
            n.type === 'NewExpression' &&
            /^(?:Uint(?:8|16|32)|Int(?:8|16|32)|Float(?:32|64)|Uint8Clamped)Array$/.test(n.callee.name)
        ) {
            const arg = n.arguments[0],
                source =
                    arg?.property?.name === 'buffer'
                        ? describe(arg.object)
                        : (arg?.type === 'Identifier' || field(arg)) && describe(arg)?.type === 'ArrayBuffer'
                          ? describe(arg)
                          : undefined;
            return { type: n.callee.name, storage: source?.storage ?? n.start };
        }
        if (n.type === 'NewExpression' && n.callee.name === 'ArrayBuffer')
            return { type: 'ArrayBuffer', storage: n.start };
        if (n.type === 'CallExpression' && ['subarray', 'fill'].includes(n.callee.property?.name))
            return describe(n.callee.object);
    }
    for (const m of owner.body.body) {
        if (m.type === 'PropertyDefinition' && m.key.type === 'Identifier') fields.set(m.key.name, describe(m.value));
        if (m.type !== 'MethodDefinition' || !selected.has(m)) continue;
        walk(m.value.body, (n) => {
            if (m.kind === 'constructor') {
                if (n.type === 'VariableDeclarator') locals.set(n.id.name, describe(n.init));
                if (n.type === 'AssignmentExpression' && field(n.left)) fields.set(field(n.left), describe(n.right));
            } else if (field(n)) used.add(field(n));
        });
    }
    return [...fields]
        .filter(([name, d]) => used.has(name) && d && d.type !== 'ArrayBuffer')
        .map(([name, d]) => ({ name, ...d }));
}
// This function is also serialized into standalone adapters. One region per
// backing buffer, one identity per view object. Never copy unrelated bytes.
function bindMemory(owner, names, arrayTypes = {}) {
    const kinds = [
        'Int8Array',
        'Uint8Array',
        'Uint8ClampedArray',
        'Int16Array',
        'Uint16Array',
        'Int32Array',
        'Uint32Array',
        'Float32Array',
        'Float64Array',
    ];
    const regions = [],
        views = [],
        buffers = new Map(),
        objects = new Map();
    for (const name of names) {
        const value = owner[name];
        const plain = Array.isArray(value);
        const declared = Object.hasOwn(arrayTypes, name) ? arrayTypes[name] : null;
        const expected = declared === 'i32' ? 'Int32Array' : 'Float64Array';
        const type = plain ? expected : value?.constructor?.name;
        if (declared && type !== expected) return null;
        if (objects.has(value) && views[objects.get(value)].type !== type) return null;
        if (
            !plain &&
            (!ArrayBuffer.isView(value) ||
                !(value.buffer instanceof ArrayBuffer) ||
                value.buffer.resizable ||
                value.buffer.detached ||
                !kinds.includes(type) ||
                value.constructor !== globalThis[type])
        )
            return null;
        if (plain)
            for (let i = 0; i < value.length; i++)
                if (
                    !Object.hasOwn(value, i) ||
                    typeof value[i] !== 'number' ||
                    (declared === 'i32' && !Object.is(value[i] | 0, value[i]))
                )
                    return null;
        const buffer = plain ? value : value.buffer,
            offset = plain ? 0 : value.byteOffset,
            bytes = plain ? value.length * (declared === 'i32' ? 4 : 8) : value.byteLength;
        if (!buffers.has(buffer)) {
            buffers.set(buffer, regions.length);
            regions.push({ start: offset, end: offset + bytes, source: name, spans: [] });
        }
        const storage = buffers.get(buffer),
            region = regions[storage];
        if (!plain && bytes) region.spans.push([offset, offset + bytes]);
        region.start = Math.min(region.start, offset);
        region.end = Math.max(region.end, offset + bytes);
        if (!objects.has(value)) objects.set(value, views.length);
        views.push({
            name,
            type,
            kind: kinds.indexOf(type),
            storage,
            offset,
            length: value.length,
            identity: objects.get(value),
            plain,
        });
    }
    for (const region of regions) {
        // Coalesce aliases without copying gaps between disjoint views.
        const merged = [];
        for (const span of region.spans.sort((a, b) => a[0] - b[0])) {
            const last = merged.at(-1);
            if (last && last[1] >= span[0]) last[1] = Math.max(last[1], span[1]);
            else merged.push(span);
        }
        region.spans = merged;
        region.start -= region.start % 8;
        region.bytes = region.end - region.start;
        if (region.bytes > 2147483639) return null;
    }
    return { regions, views };
}
module.exports = { arrayMemory, bindMemory };
