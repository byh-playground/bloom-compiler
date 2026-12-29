'use strict';
const { walk } = require('../ast.cjs');
const { specialize, indexPlan } = require('./specialize.cjs');
const { MethodFacts } = require('./facts.cjs');
const { guardedHeads } = require('./indices.cjs');

function planIntegers(ir, table, abi, schema, options, typeOf) {
    const facts = new Map();
    for (const { entry } of table.values()) if (!facts.has(entry)) facts.set(entry, new MethodFacts(entry));
    const storage = specialize(ir, schema, options, facts);
    const { precision, lifetime, counters } = storage;
    const loops = indexPlan(
        ir,
        table,
        abi,
        schema,
        { ...options, denseRead: (spec, n) => typeOf(spec, n.object) === 'grid' },
        precision,
        lifetime,
        facts,
    );
    const { linkReads, links, limits, ranges, reverse, zeroExit, gridType } = loops;
    const infer = precision && gridType === 'i32' && options.indexFlow !== false;
    const indices = new Set();
    for (const f of facts.values())
        for (const loop of f.loops) {
            const d = f.induction(loop, '++');
            if (d?.init?.value === 0 && loop.test.operator === '<') indices.add(d);
        }
    if (infer) for (const entry of facts.keys()) guardedHeads(entry, indices, linkReads);
    // Follow the declared index contract only into pure address expressions
    // stored directly in an integer field and used for computed indexing.
    const addresses = new Set();
    if (infer)
        for (const { entry } of table.values())
            walk(entry.node.value.body, (block) => {
                if (block.type !== 'BlockStatement') return;
                block.body.forEach((decl, i) => {
                    if (!['let', 'const'].includes(decl.kind)) return;
                    const store = block.body[i + 1]?.expression;
                    if (
                        store?.operator !== '=' ||
                        store.right.type !== 'Identifier' ||
                        schema[ir.operations.get(store.left)?.field] !== 'i32'
                    )
                        return;
                    const d = decl.declarations.find((v) => v.id.name === store.right.name);
                    if (!d?.init || !facts.get(entry).lexical(d) || d.init.type !== 'BinaryExpression') return;
                    let indexed = false;
                    const safe = facts
                        .get(entry)
                        .uses.get(d)
                        .every((v) => {
                            if (v === store.right) return true;
                            const p = entry.parents.get(v);
                            if (p.type !== 'MemberExpression' || !p.computed || p.property !== v) return false;
                            indexed = true;
                            return true;
                        });
                    if (indexed && safe) addresses.add(d);
                });
            });

    const forced = new Set([...limits, ...reverse, ...indices, ...ranges.keys(), ...links, ...counters]);
    for (const spec of table.values()) {
        const f = facts.get(spec.entry);
        if (!precision || spec.shared) continue;
        for (const d of f.uses.keys()) {
            if (
                f.cursor(
                    d,
                    (obj) => typeOf(spec, obj)?.startsWith('own_'),
                    (p) => p.type === 'BinaryExpression' && ['<', '<=', '>', '>='].includes(p.operator),
                )
            )
                forced.add(d);
        }
    }
    const narrow = new Set();
    if (infer) propagate();
    return {
        ...storage,
        ...loops,
        indices,
        addresses,
        infer,
        narrow,
        facts,
        localType(d, t, stable) {
            if (forced.has(d) || narrow.has(d)) return 'i32';
            return t === 'i32' && !stable && !zeroExit.has(d.init?.expression) ? 'f64' : t;
        },
    };

    // Solve only monotone integer proofs. Each successful proof is removed
    // from the pending set. Cycles without a proven seed stay at JS precision.
    function propagate() {
        const proven = new Set(forced),
            pending = new Map(),
            mutable = new Set();
        const exposed = new Set(abi.exports.map((e) => e.key));
        for (const spec of table.values()) {
            if (spec.shared) continue;
            const f = facts.get(spec.entry);
            function integer(n) {
                if (!n) return false;
                switch (n.type) {
                    case 'Literal':
                        return Number.isInteger(n.value) && n.value >= 0 && n.value <= 2147483647;
                    case 'Identifier': {
                        const d = f.bindings.get(n);
                        return d ? proven.has(d) : spec.signature[spec.params.indexOf(n.name)] === 'i32';
                    }
                    case 'UnaryExpression':
                        return n.operator === '-' && n.argument.value > 0 && integer(n.argument);
                    case 'MemberExpression': {
                        if (n.optional) return false;
                        if (n.computed) return linkReads.has(n) && typeOf(spec, n.object) === 'grid';
                        if (!spec.entry.entity && n.object.type === 'ThisExpression')
                            return abi.state[n.property.name] === 'i32';
                        const field = ir.operations.get(n)?.field;
                        return field !== undefined && ['i32', 'u8'].includes(schema[field]);
                    }
                    case 'CallExpression':
                        return spec.targets?.get(n)?.result === 'i32';
                    case 'ConditionalExpression':
                        return integer(n.consequent) && integer(n.alternate);
                    case 'AssignmentExpression':
                        return (
                            n.operator === '=' &&
                            n.left.type === 'MemberExpression' &&
                            !n.left.computed &&
                            integer(n.right)
                        );
                    case 'BinaryExpression':
                        return n.operator === '|' || n.operator === '&' || loops.indexOps.has(n);
                    default:
                        return false;
                }
            }
            for (const [d, writes] of f.writes) {
                if (f.lexical(d) && !proven.has(d) && d.init && writes.every((w) => w.operator === '=')) {
                    if (writes.length) mutable.add(d);
                    pending.set(d, () => integer(d.init) && writes.every((w) => integer(w.right)));
                }
            }
            if (
                !exposed.has(spec.key) &&
                spec.result === 'f64' &&
                spec.entry.node.value.body.body.at(-1)?.type === 'ReturnStatement'
            )
                pending.set(spec, () => spec.returns.every(integer));
        }
        for (let before = Infinity; pending.size < before;) {
            before = pending.size;
            for (const [node, prove] of pending) {
                if (!prove()) continue;
                pending.delete(node);
                if (node.entry) node.result = 'i32';
                else {
                    proven.add(node);
                    if (mutable.has(node)) narrow.add(node);
                }
            }
        }
    }
}
module.exports = { planIntegers };
