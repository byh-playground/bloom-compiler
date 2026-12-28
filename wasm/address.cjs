'use strict';
const { walk } = require('../ast.cjs');

// Only a post-increment used as a fixed-capacity, independent array write
// advances this cursor. All other references must be read-only comparisons.
// By contract a write index fits the allocation and the final count fits i32.
function cursor(d, entry, typeOf) {
    if (d.init?.value !== 0 || !d.id.name) return false;
    const parents = entry.entry.parents,
        block = parents.get(parents.get(d));
    if (block?.type !== 'BlockStatement') return false;
    let writes = 0,
        safe = true;
    walk(block, (v, p) => {
        if (v.type !== 'Identifier' || v.name !== d.id.name || v === d.id) return;
        if (p.type === 'BinaryExpression' && ['<', '<=', '>', '>='].includes(p.operator)) return;
        const member = parents.get(p),
            store = parents.get(member);
        if (
            p.type === 'UpdateExpression' &&
            p.operator === '++' &&
            !p.prefix &&
            member?.computed &&
            member.property === p &&
            store?.operator === '=' &&
            store.left === member &&
            typeOf(entry, member.object)?.startsWith('own_')
        )
            writes++;
        else safe = false;
    });
    return safe && writes > 0;
}

// Keep a checked integer address alongside the JS Number. A missing read is
// still NaN, even when shifted. No signed overflow for u16 + (+/- i32).
function offset(n, locals, expr) {
    if (n.type === 'Literal' && Number.isInteger(n.value) && n.value >= 0 && n.value <= 2147483647)
        return n.value + '_i64';
    if (n.type === 'Identifier' && locals.get(n.name)?.t === 'i32') return '(' + locals.get(n.name).x + ' as i64)';
    if (n.type === 'UnaryExpression' && n.operator === '-') {
        const a = offset(n.argument, locals, expr);
        if (a) return '(-' + a + ')';
    }
    if (n.type === 'ConditionalExpression') {
        const a = offset(n.consequent, locals, expr),
            b = offset(n.alternate, locals, expr);
        if (a && b) {
            const t = expr(n.test);
            if (t.t === 'bool') return '(if ' + t.x + '{' + a + '}else{' + b + '})';
        }
    }
}
function checkedLocal(d, val, locals, expr, name) {
    const n = d.init,
        raw = 'addr_' + d.start;
    let code,
        base = false;
    if (val.smallRead) {
        code = val.smallRead;
        base = true;
    } else if (
        n?.type === 'BinaryExpression' &&
        n.operator === '+' &&
        n.left.type === 'Identifier' &&
        locals.get(n.left.name)?.base
    ) {
        const delta = offset(n.right, locals, expr);
        if (delta) code = '{let delta=' + delta + ';' + locals.get(n.left.name).base + '.map(|x|x+delta)}';
    }
    if (!code) return;
    locals.set(d.id.name, {
        x: name,
        t: 'f64',
        base: base ? raw : null,
        missing: base ? raw + '.is_none()' : undefined,
        raw,
        offset: raw + '.unwrap_or(-1) as usize',
        present: (base ? raw : locals.get(n.left.name).base) + '.is_some()',
    });
    return 'let ' + raw + '=' + code + ';let ' + name + '=' + raw + '.map_or(f64::NAN,|x|x as f64);';
}
function changedInBlock(d, spec) {
    const p = spec.entry.parents,
        block = p.get(p.get(d));
    if (block?.type !== 'BlockStatement') return true;
    let changed = false;
    walk(block, (v) => {
        if (
            (v.type === 'AssignmentExpression' && v.left.name === d.id.name) ||
            (v.type === 'UpdateExpression' && v.argument.name === d.id.name)
        )
            changed = true;
    });
    return changed;
}

// Version a short linear traversal once at entry. If the range is too large,
// retain every original check, including optional reads and early exits.
function versionLoop(n, ir, refs, abi, body) {
    const limit = n.test.right;
    if (
        limit.object?.type !== 'ThisExpression' ||
        limit.computed ||
        abi.state[limit.property.name] !== 'i32' ||
        body.length > 3600
    )
        return body;
    const i = n.init.declarations[0].id.name;
    const arrays = new Set();
    let simple = true;
    walk(n.body, (v) => {
        if (v.type === 'ForStatement' || (v.type === 'CallExpression' && ir.operations.get(v)?.op !== 'lookup'))
            simple = false;
        if (v.type !== 'MemberExpression') return;
        const field = ir.operations.get(v)?.field;
        if (field && ir.operations.get(v.object)?.op === 'lookup' && v.object.arguments[0]?.name === i)
            arrays.add('self.c.col_' + field);
        if (v.computed && v.property.name === i && v.object.object?.type === 'ThisExpression' && !v.object.computed) {
            const a = refs.get(v.object.property.name);
            if (a?.t === 'grid') arrays.add('self.grid[' + a.x + ' as usize]');
        }
    });
    if (!simple || arrays.size < 2) return body;
    const valid = [...arrays].map((a) => a + '.len()>=bound').join('&&');
    return (
        '{let bound=self.state_' +
        limit.property.name +
        ' as usize;if ' +
        valid +
        '{' +
        body +
        '}else{std::hint::cold_path();' +
        body +
        '}}'
    );
}
// Compile a chain of pure byte equality tests to a constant bank lookup.
// Only direct fields in the same resolved grid bank are interchangeable.
function byteDispatch(node, locals, dense) {
    const key = node.test.left;
    if (key?.type !== 'Identifier' || !locals.get(key.name)?.byte || !dense.length || dense.length > 256) return;
    const bank = (n) =>
        n.type === 'MemberExpression' && !n.computed && !n.optional && n.object.type === 'ThisExpression'
            ? dense.indexOf(n.property.name)
            : -1;
    const cases = new Map();
    let n = node;
    while (n.type === 'ConditionalExpression') {
        const { left, right, operator } = n.test;
        const id = bank(n.consequent);
        if (
            id < 0 ||
            operator !== '===' ||
            left.type !== 'Identifier' ||
            left.name !== key.name ||
            right.type !== 'Literal' ||
            !Number.isInteger(right.value) ||
            right.value < 0 ||
            right.value > 255
        )
            return;
        if (!cases.has(right.value)) cases.set(right.value, id);
        n = n.alternate;
    }
    const other = bank(n);
    if (other < 0 || cases.size < 2) return;
    const init = Array.from(cases, ([k, v]) => 'a[' + k + ']=' + v + ';').join('');
    return (
        '(const {let mut a=[' + other + 'u8;256];' + init + 'a}[' + locals.get(key.name).x + ' as u8 as usize] as i32)'
    );
}
module.exports = { byteDispatch, checkedLocal, cursor, changedInBlock, versionLoop };
