const { walk } = require('../ast.cjs');

function writes(v) {
    if (v.type === 'AssignmentExpression') return v.left.name;
    if (v.type === 'UpdateExpression') return v.argument.name;
}
function everyNode(n, ok) {
    let safe = true;
    walk(n, (v) => {
        if (!ok(v)) safe = false;
    });
    return safe;
}
function terms(n) {
    return n.operator === '&&' ? [...terms(n.left), ...terms(n.right)] : [n];
}
// A missing head may be represented by -1 only when no earlier term
// observes the value. Never move a guard across a side effect.
function guarded(test, key) {
    for (const v of terms(test)) {
        if (v.operator === '>=' && v.left.name === key && v.right.value === 0) return true;
        if (!everyNode(v, (x) => x.type !== 'Identifier' || x.name !== key)) return false;
    }
    return false;
}
function boundedCounter(d, p, facts) {
    const { parents } = facts.entry;
    if (d.init?.value !== 0 || p.kind !== 'let') return false;
    const body = parents.get(p);
    if (body?.type !== 'BlockStatement') return false;
    const loop = body.body[body.body.indexOf(p) + 1];
    if (loop?.type !== 'ForStatement' || !loop.test) return false;
    const cond = terms(loop.test).find(
        (v) =>
            v.operator === '<' &&
            v.left.operator === '++' &&
            !v.left.prefix &&
            v.left.argument.name === d.id.name &&
            Number.isInteger(v.right.value) &&
            v.right.value < 2147483646,
    );
    return cond && facts.uses.get(d).every((v) => v === cond.left.argument);
}
// Only signed index bindings may drive narrowed arithmetic. The declared
// index contract includes endpoints, intermediate values and the final step.
function analyzeLoops(entries, ir, abi, schema, denseRead, facts) {
    const ranges = new Map(),
        links = new Set(),
        linkReads = new Set(),
        indexOps = new Set(),
        limits = new Set();
    for (const tableEntry of entries) {
        const { entry } = tableEntry;
        const body = entry.node.value.body;
        const f = facts.get(entry);
        function signed(ref) {
            const d = f.bindings.get(ref),
                a = d?.init;
            return (
                a?.type === 'MemberExpression' &&
                f.stable(d) &&
                !a.optional &&
                (a.object.type === 'ThisExpression' && !entry.entity
                    ? abi.state[a.property.name]
                    : schema[ir.operations.get(a)?.field]) === 'i32'
            );
        }
        const literal = (v) => Number.isInteger(v?.value) && v.value >= 0 && v.value <= 2147483647;
        function offset(v) {
            if (literal(v)) return { scale: v.value };
            if (signed(v)) return { scale: 1, base: v.name };
            if (v?.operator === '*' && literal(v.left) && signed(v.right))
                return { scale: v.left.value, base: v.right.name };
        }
        walk(body, (n, p) => {
            if (n.type === 'VariableDeclarator' && boundedCounter(n, p, facts.get(entry))) limits.add(n);
            if (
                n.type !== 'ForStatement' ||
                n.init?.kind !== 'let' ||
                n.init.declarations.length !== 1 ||
                !n.test ||
                !n.update
            )
                return;
            const d = n.init.declarations[0],
                key = d.id.name,
                a = d.init,
                t = n.test,
                u = n.update;
            if (
                !key ||
                !a ||
                !everyNode(n.body, (v) => writes(v) !== key && !(v.type === 'VariableDeclarator' && v.id.name === key))
            )
                return;
            if (
                a.computed &&
                u.operator === '=' &&
                u.left.name === key &&
                u.right.computed &&
                !tableEntry.shared &&
                denseRead(tableEntry, a) &&
                denseRead(tableEntry, u.right) &&
                guarded(t, key) &&
                everyNode(t, (v) => writes(v) !== key)
            ) {
                links.add(d);
                linkReads.add(a);
                linkReads.add(u.right);
                return;
            }
            if (
                a.operator !== '-' ||
                !a.left?.name ||
                !offset(a.right) ||
                !['<', '<='].includes(t.operator) ||
                t.left.name !== key ||
                t.right.operator !== '+' ||
                t.right.left?.name !== a.left.name ||
                !offset(t.right.right)
            )
                return;
            const unit = u.operator === '++' && u.argument.name === key;
            if (
                !unit &&
                !(
                    u.operator === '+=' &&
                    u.left.name === key &&
                    (literal(u.right) || signed(u.right)) &&
                    u.right.value !== 0
                )
            )
                return;
            let parent = entry.parents.get(n);
            while (parent && parent.type !== 'ForStatement') parent = entry.parents.get(parent);
            const outer = parent?.init?.declarations?.[0];
            const nested = ranges.has(outer) && outer.id.name === a.left.name;
            if (!signed(a.left) && !nested) return;
            if (
                nested &&
                !everyNode(parent.body, (v) => !(v.type === 'VariableDeclarator' && v.id.name === outer.id.name))
            )
                return;
            const lower = offset(a.right),
                upper = offset(t.right.right);
            ranges.set(d, {
                lower,
                upper,
                step: unit ? { scale: 1 } : offset(u.right),
                inclusive: t.operator === '<=',
            });
            for (const v of [a, t.right, u, a.right, t.right.right]) indexOps.add(v);
        });
    }
    return { ranges, links, linkReads, indexOps, limits };
}
module.exports = { analyzeLoops };
