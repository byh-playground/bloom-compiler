const { bounds, fits } = require('../ranges.cjs');
const { walk } = require('../ast.cjs');

// Prove a byte invariant by induction over every store to the field. Only an
// immediate, side-effect-free read of the same row can guard a decrement.
function byteParam(ir, m, n, options) {
    if (!options.entryPoints || m.entity || options.entryPoints.includes(m.name) || n.type !== 'Identifier')
        return false;
    const i = m.node.value.params.findIndex((p) => p.name === n.name);
    if (i < 0) return false;
    let count = 0,
        valid = true;
    walk(m.node.value.body, (v) => {
        if (
            (v.type === 'AssignmentExpression' && v.left.name === n.name) ||
            (v.type === 'VariableDeclarator' && v.id.name === n.name) ||
            (v.type === 'UpdateExpression' && v.argument.name === n.name)
        )
            valid = false;
    });
    for (const q of ir.methods.values())
        if (!q.entity)
            walk(q.node.value.body, (v) => {
                if (
                    v.type === 'CallExpression' &&
                    v.callee.object?.type === 'ThisExpression' &&
                    v.callee.property.name === m.name
                ) {
                    count++;
                    if (!fits(bounds(v.arguments[i]), 'Uint8Array')) valid = false;
                }
            });
    return count && valid;
}
function byteInvariant(field, ir, options) {
    const byte = (r) => fits(r, 'Uint8Array');
    if (!byte(bounds(field.initial))) return false;
    for (const m of ir.methods.values())
        for (const op of m.ops) {
            if (op.op !== 'store' || op.field !== field.name) continue;
            const n = m.parents.get(op.node);
            if (n.operator === '=') {
                let v = n.right;
                while (v.type === 'AssignmentExpression' && v.operator === '=') v = v.right;
                if (!byte(op.range ?? bounds(v)) && !byteParam(ir, m, v, options)) return false;
            } else if (n.operator === '--') {
                const stmt = m.parents.get(n),
                    guard = m.parents.get(stmt);
                if (
                    stmt.type !== 'ExpressionStatement' ||
                    guard?.type !== 'IfStatement' ||
                    guard.consequent !== stmt ||
                    !['Identifier', 'ThisExpression'].includes(op.receiver.type) ||
                    ir.layout.text(guard.test) !== ir.layout.text(op.node)
                )
                    return false;
            } else return false;
        }
    return true;
}
function specialize(ir, schema, options) {
    const precision = options.precision !== false && !ir.constants;
    const lifetime = options.lifetime !== false && !ir.constants;
    const bytes = [],
        tombstones = new Set(),
        counters = new Set();
    if (precision)
        for (const f of ir.fields.values()) {
            if (schema[f.name] === 'f64' && byteInvariant(f, ir, options)) {
                schema[f.name] = 'u8';
                bytes.push(f.name);
            }
        }
    // Optional numeric reads already use NaN for a missing row. Keep that value
    // in the column from allocation/erase until the next create, avoiding a
    // second unrelated memory load. The live bitmap still owns identity.
    if (lifetime)
        for (const m of ir.methods.values())
            for (const o of m.ops) {
                if (o.op === 'load' && o.optional && ['f64', 'u8'].includes(schema[o.field])) tombstones.add(o.field);
            }
    // Output cursors that only advance once per indexed store are bounded by
    // the output view length. The adapter checks that it fits signed i32.
    if (lifetime)
        for (const m of ir.methods.values()) {
            if (m.entity || !options.outputs?.[m.name]) continue;
            const output = m.node.value.params[0].name;
            for (const s of m.node.value.body.body) {
                if (s.type !== 'VariableDeclaration') continue;
                for (const d of s.declarations) {
                    if (d.init?.value !== 0 || !d.id.name) continue;
                    let safe = true,
                        stores = 0;
                    walk(m.node.value.body, (n, p) => {
                        if (n.type !== 'Identifier' || n.name !== d.id.name || n === d.id) return;
                        if (p.type === 'UpdateExpression' && p.operator === '++' && !p.prefix) {
                            const ref = m.parents.get(p),
                                assignment = m.parents.get(ref);
                            if (
                                ref?.computed &&
                                ref.property === p &&
                                ref.object.name === output &&
                                assignment?.left === ref &&
                                assignment.operator === '='
                            ) {
                                stores++;
                                return;
                            }
                        }
                        if (p.type !== 'BinaryExpression' && p.type !== 'ReturnStatement') safe = false;
                    });
                    if (safe && stores) counters.add(d);
                }
            }
        }
    return { bytes, tombstones: [...tombstones], counters, lifetime, precision };
}
function indexPlan(ir, table, abi, schema, options, precision, lifetime) {
    // A declared index table has integral elements. Keep configuration
    // vectors at f64 unless the complete array ABI is integral.
    const integral = precision && options.indexArrays === true && abi.arrays.length > 0;
    if (precision) {
        for (const name of options.indexFields ?? []) {
            if (!Object.hasOwn(schema, name) || ir.fields.get(name).storage.type !== 'Int32Array')
                throw Error('Unsupported index field ' + name);
            schema[name] = 'i32';
        }
        for (const name of options.indexState ?? []) {
            if (abi.state[name] !== 'f64') throw Error('Unsupported index state ' + name);
            abi.state[name] = 'i32';
        }
    }
    const fixed = lifetime && abi.arrays.length > 0;
    const gridType = integral ? 'i32' : 'f64';
    const reverse = new Set(),
        zeroExit = new Set();
    if (lifetime)
        for (const { entry } of table.values())
            walk(entry.node.value.body, (n, p) => {
                if (
                    n.type === 'VariableDeclarator' &&
                    n.init?.type === 'ChainExpression' &&
                    p.declarations.length === 1
                ) {
                    const block = entry.parents.get(p);
                    if (block?.type !== 'BlockStatement') return;
                    const guard = block.body[block.body.indexOf(p) + 1];
                    if (
                        guard?.type === 'IfStatement' &&
                        guard.test.operator === '!' &&
                        guard.test.argument.name === n.id.name &&
                        !guard.alternate &&
                        ['ContinueStatement', 'BreakStatement'].includes(guard.consequent.type)
                    )
                        zeroExit.add(n.init.expression);
                }
                if (
                    n.type !== 'ForStatement' ||
                    n.init?.kind !== 'let' ||
                    n.init.declarations.length !== 1 ||
                    n.update?.operator !== '--' ||
                    n.test?.operator !== '>='
                )
                    return;
                const d = n.init.declarations[0],
                    k = d.id.name;
                if (
                    !k ||
                    d.init?.type !== 'BinaryExpression' ||
                    d.init.operator !== '-' ||
                    d.init.right.value !== 1 ||
                    n.test.left.name !== k ||
                    n.test.right.value !== 0 ||
                    n.update.argument.name !== k
                )
                    return;
                let used = false,
                    stable = true;
                walk(n.body, (v) => {
                    if (ir.operations.get(v)?.op === 'lookup' && v.arguments[0]?.name === k) used = true;
                    if (
                        (v.type === 'AssignmentExpression' && v.left.name === k) ||
                        (v.type === 'UpdateExpression' && v.argument.name === k)
                    )
                        stable = false;
                });
                if (
                    used &&
                    stable &&
                    d.init.left.type === 'MemberExpression' &&
                    d.init.left.object.type === 'ThisExpression' &&
                    (options.indexState ?? []).includes(d.init.left.property.name)
                )
                    reverse.add(d);
            });
    const links = new Set(),
        linkReads = new Set(),
        affine = new Set();
    if (integral)
        for (const { entry } of table.values())
            walk(entry.node.value.body, (n) => {
                if (
                    n.type !== 'ForStatement' ||
                    n.init?.kind !== 'let' ||
                    n.init.declarations.length !== 1 ||
                    n.update?.operator !== '++'
                )
                    return;
                const d = n.init.declarations[0],
                    key = d.id.name;
                if (
                    !key ||
                    n.update.argument.name !== key ||
                    d.init?.operator !== '-' ||
                    d.init.right?.value !== 1 ||
                    !d.init.left.name ||
                    n.test?.operator !== '<=' ||
                    n.test.left.name !== key ||
                    n.test.right.operator !== '+' ||
                    n.test.right.left?.name !== d.init.left.name ||
                    n.test.right.right.value !== 1
                )
                    return;
                let used = false,
                    stable = true;
                walk(n.body, (v) => {
                    if (v.computed && v.property?.name === key) used = true;
                    if (
                        (v.type === 'AssignmentExpression' && [key, d.init.left.name].includes(v.left.name)) ||
                        (v.type === 'UpdateExpression' && [key, d.init.left.name].includes(v.argument.name))
                    )
                        stable = false;
                });
                if (used && stable) {
                    affine.add(d);
                    // The surrounding row loop shares the same signed index contract.
                    for (let q = entry.parents.get(n); q; q = entry.parents.get(q)) {
                        if (q.type !== 'ForStatement') continue;
                        const row = q.init?.declarations?.[0];
                        if (
                            q.init?.declarations?.length === 1 &&
                            row?.id?.name === d.init.left.name &&
                            q.update?.operator === '+=' &&
                            q.update.left.name === row.id.name &&
                            q.test?.operator === '<=' &&
                            q.test.left.name === row.id.name &&
                            row.init?.operator === '-' &&
                            row.init.right?.name === q.update.right.name &&
                            q.update.right.name
                        )
                            affine.add(row);
                        break;
                    }
                }
            });
    if (integral)
        for (const { entry } of table.values())
            walk(entry.node.value.body, (n) => {
                // for(let j=a[k]; j>=0 && ...; j=b[j]): both undefined and
                // a negative end marker exit before the body can observe j.
                if (n.type !== 'ForStatement' || n.init?.kind !== 'let' || n.init.declarations.length !== 1) return;
                const d = n.init.declarations[0],
                    test = n.test?.operator === '&&' ? n.test.left : n.test;
                if (
                    !d.id.name ||
                    !d.init?.computed ||
                    test?.operator !== '>=' ||
                    test.left.name !== d.id.name ||
                    test.right.value !== 0 ||
                    n.update?.operator !== '=' ||
                    n.update.left.name !== d.id.name ||
                    !n.update.right.computed
                )
                    return;
                let stable = true;
                for (const e of [n.body, n.test])
                    walk(e, (v) => {
                        if (
                            (v.left?.name === d.id.name && v.type === 'AssignmentExpression') ||
                            (v.type === 'UpdateExpression' && v.argument.name === d.id.name)
                        )
                            stable = false;
                    });
                if (stable) {
                    links.add(d);
                    linkReads.add(d.init);
                    linkReads.add(n.update.right);
                }
            });
    const indexOps = new Set(),
        limits = new Set();
    if (integral)
        for (const spec of table.values()) {
            const { entry } = spec;
            walk(entry.node.value.body, (n, p) => {
                if (n.type === 'ForStatement' && affine.has(n.init?.declarations?.[0])) {
                    indexOps.add(n.init.declarations[0].init);
                    indexOps.add(n.test.right);
                    indexOps.add(n.update);
                }
                if (n.type === 'VariableDeclarator' && n.init?.value === 0 && p.declarations.length === 1) {
                    const body = entry.parents.get(p);
                    if (body?.type !== 'BlockStatement') return;
                    const loop = body.body[body.body.indexOf(p) + 1];
                    const cond = loop?.test?.right;
                    if (
                        loop?.type !== 'ForStatement' ||
                        cond?.operator !== '<' ||
                        cond.left.operator !== '++' ||
                        cond.left.argument.name !== n.id.name ||
                        !Number.isInteger(cond.right.value) ||
                        cond.right.value >= 2147483646
                    )
                        return;
                    let reads = 0;
                    walk(body, (v) => {
                        if (v.type === 'Identifier' && v.name === n.id.name) reads++;
                    });
                    if (reads === 2) limits.add(n);
                }
            });
            if (abi.exports.some((s) => s.key === spec.key)) continue;
            const first = entry.node.value.body.body[0];
            if (first?.type !== 'VariableDeclaration') continue;
            for (const d of first.declarations) {
                const a = d.init?.object;
                if (ir.operations.get(a)?.op === 'lookup' && !d.init.optional) {
                    const i = spec.params.indexOf(a.arguments[0].name);
                    if (i >= 0 && !entry.node.value.params[i].right && spec.signature[i] === 'f64') {
                        let changed = false;
                        walk(entry.node.value.body, (v) => {
                            if (
                                (v.type === 'AssignmentExpression' && v.left.name === spec.params[i]) ||
                                (v.type === 'UpdateExpression' && v.argument.name === spec.params[i])
                            )
                                changed = true;
                        });
                        if (!changed) spec.signature[i] = 'i32';
                    }
                }
            }
        }
    return { fixed, gridType, reverse, zeroExit, links, linkReads, affine, indexOps, limits };
}
module.exports = { specialize, indexPlan };
