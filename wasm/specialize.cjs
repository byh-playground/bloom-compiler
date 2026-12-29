const { analyzeLoops } = require('./loops.cjs');
const { bounds, fits } = require('../ranges.cjs');
const { walk } = require('../ast.cjs');

// Prove a byte invariant by induction over every store to the field. Only an
// immediate, side-effect-free read of the same row can guard a decrement.
function byteParam(ir, m, n) {
    if (m.entity || ir.scope.names.includes(m.name) || n.type !== 'Identifier') return false;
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
function byteInvariant(field, ir) {
    const byte = (r) => fits(r, 'Uint8Array');
    if (!byte(bounds(field.initial))) return false;
    for (const m of ir.methods.values())
        for (const op of m.ops) {
            if (op.op !== 'store' || op.field !== field.name) continue;
            const n = m.parents.get(op.node);
            if (n.operator === '=') {
                let v = n.right;
                while (v.type === 'AssignmentExpression' && v.operator === '=') v = v.right;
                if (!byte(op.range ?? bounds(v)) && !byteParam(ir, m, v)) return false;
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
function specialize(ir, schema, options, facts) {
    const precision = options.precision !== false && !ir.constants;
    const lifetime = options.lifetime !== false && !ir.constants;
    const bytes = [],
        tombstones = new Set(),
        counters = new Set();
    if (precision)
        for (const f of ir.fields.values()) {
            if (!ir.scope.contracts.fieldTypes?.[f.name] && schema[f.name] === 'f64' && byteInvariant(f, ir)) {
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
                    if (
                        facts.get(m).cursor(
                            d,
                            (obj) => obj.name === output,
                            (use) => use.type === 'BinaryExpression' || use.type === 'ReturnStatement',
                        )
                    )
                        counters.add(d);
                }
            }
        }
    return { bytes, tombstones: [...tombstones], counters, lifetime, precision };
}
function indexPlan(ir, table, abi, schema, options, precision, lifetime, facts) {
    // A declared index table has integral elements. Keep configuration
    // vectors at f64 unless the complete array ABI is integral.
    const integral = precision && abi.dense.length > 0;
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
    const fixed = lifetime && abi.dense.length > 0;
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
                if (n.type !== 'ForStatement') return;
                const d = facts.get(entry).induction(n, '--');
                if (
                    d?.init?.type === 'BinaryExpression' &&
                    d.init.operator === '-' &&
                    d.init.right.value === 1 &&
                    n.test.operator === '>=' &&
                    n.test.right.value === 0 &&
                    d.init.left.type === 'MemberExpression' &&
                    d.init.left.object.type === 'ThisExpression' &&
                    (options.indexState ?? []).includes(d.init.left.property.name) &&
                    facts
                        .get(entry)
                        .uses.get(d)
                        .some((v) => ir.operations.get(entry.parents.get(v))?.op === 'lookup')
                )
                    reverse.add(d);
            });
    const loops = analyzeLoops(integral ? table.values() : [], ir, abi, schema, options.denseRead, facts);
    if (integral)
        for (const spec of table.values()) {
            const { entry } = spec;
            if (abi.exports.some((s) => s.key === spec.key)) continue;
            const first = entry.node.value.body.body[0];
            if (first?.type !== 'VariableDeclaration') continue;
            for (const d of first.declarations) {
                const a = d.init?.object;
                if (ir.operations.get(a)?.op === 'lookup' && !d.init.optional) {
                    const i = spec.params.indexOf(a.arguments[0].name);
                    if (i >= 0 && !entry.node.value.params[i].right && spec.signature[i] === 'f64') {
                        if (!facts.get(entry).parametersWritten.has(spec.params[i])) spec.signature[i] = 'i32';
                    }
                }
            }
        }
    return { fixed, gridType, reverse, zeroExit, ...loops };
}
module.exports = { specialize, indexPlan };
