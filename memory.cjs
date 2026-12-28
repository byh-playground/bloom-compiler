'use strict';
const { formats } = require('./formats.cjs');
const { walk } = require('./ast.cjs');
// Element formats are static. Only byte ranges and object identities are bound later.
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
    function merge(a, b, node) {
        if (!a && !b) return;
        if (a?.type !== b?.type) return { type: 'ambiguous', storage: node.start };
        return { ...a, fresh: false };
    }
    function assign(map, key, expr, node) {
        const value = describe(expr);
        map.set(key, map.has(key) ? merge(map.get(key), value, node) : value);
    }
    function describe(n) {
        if (!n) return;
        if (n.type === 'ConditionalExpression') return merge(describe(n.consequent), describe(n.alternate), n);
        if (n.type === 'Identifier') return locals.get(n.name);
        if (field(n)) return fields.get(field(n));
        if (n.type === 'NewExpression' && Object.hasOwn(formats, n.callee.name)) {
            const arg = n.arguments[0],
                source =
                    arg?.property?.name === 'buffer'
                        ? describe(arg.object)
                        : (arg?.type === 'Identifier' || field(arg)) && describe(arg)?.type === 'ArrayBuffer'
                          ? describe(arg)
                          : undefined;
            // An opaque argument may be an ArrayBuffer. Only numeric lengths and
            // array literals unconditionally allocate a fresh backing store.
            const fresh =
                n.arguments.length === 1 &&
                (arg.type === 'ArrayExpression' ||
                    (arg.type === 'Literal' && typeof arg.value === 'number') ||
                    (arg.type === 'BinaryExpression' && ['*', '-', '>>>', '|'].includes(arg.operator)));
            return { type: n.callee.name, storage: source?.storage ?? n.start, ...(fresh ? { fresh: true } : {}) };
        }
        if (n.type === 'NewExpression' && n.callee.name === 'ArrayBuffer')
            return { type: 'ArrayBuffer', storage: n.start };
        if (n.type === 'CallExpression' && ['subarray', 'fill'].includes(n.callee.property?.name)) {
            const desc = describe(n.callee.object);
            return desc && n.callee.property.name === 'subarray' ? { ...desc, fresh: false } : desc;
        }
    }
    for (const m of owner.body.body) {
        if (m.type === 'PropertyDefinition' && m.key.type === 'Identifier')
            m.value && assign(fields, m.key.name, m.value, m);
        if (m.type !== 'MethodDefinition' || !selected.has(m)) continue;
        walk(m.value.body, (n) => {
            if (m.kind === 'constructor') {
                if (n.type === 'VariableDeclarator' && n.init) assign(locals, n.id.name, n.init, n);
                if (n.type === 'AssignmentExpression' && field(n.left)) assign(fields, field(n.left), n.right, n);
                if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier')
                    assign(locals, n.left.name, n.right, n);
            } else if (field(n)) used.add(field(n));
        });
    }
    return [...fields]
        .filter(([name, d]) => used.has(name) && d && d.type !== 'ArrayBuffer')
        .map(([name, d]) => ({ name, ...d }));
}
// This function is also serialized into standalone adapters. One region per
// backing buffer, one identity per view object. Never copy unrelated bytes.
function bindMemory(owner, names, arrayTypes = {}, formats = {}, byCode = require('./formats.cjs').byCode) {
    const regions = [],
        views = [],
        buffers = new Map(),
        objects = new Map();
    for (const name of names) {
        const value = owner[name];
        const plain = Array.isArray(value);
        const declared = Object.hasOwn(arrayTypes, name) ? arrayTypes[name] : null;
        const expected = declared ? byCode[declared] : null;
        const type = formats[name] ?? (declared ? expected : null);
        if (!type) return null;
        if (plain && ((!declared && formats[name]) || (declared && type !== expected))) return null;
        if (declared && type !== expected) return null;
        if (objects.has(value) && views[objects.get(value)].type !== type) return null;
        if (
            !plain &&
            (!ArrayBuffer.isView(value) ||
                !(value.buffer instanceof ArrayBuffer) ||
                value.buffer.resizable ||
                value.buffer.detached ||
                value.constructor !== globalThis[type])
        )
            return null;
        const probe = plain ? new globalThis[type](1) : null;
        if (plain)
            for (let i = 0; i < value.length; i++)
                if (
                    !Object.hasOwn(value, i) ||
                    typeof value[i] !== 'number' ||
                    !Object.is(((probe[0] = value[i]), probe[0]), value[i])
                )
                    return null;
        const buffer = plain ? value : value.buffer,
            offset = plain ? 0 : value.byteOffset,
            bytes = plain ? value.length * globalThis[type].BYTES_PER_ELEMENT : value.byteLength;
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
