const { walk } = require('../ast.cjs');
// A missing array value is NaN. Substitute -1 only if all paths reject it
// before the first observable use, including the optional self-link skip.
function guardedHeads(entry, indices, linkReads) {
    const induction = new Set([...indices].map((d) => d.id));
    function nonnegative(id, inner) {
        for (let p = inner; p; p = entry.parents.get(p)) {
            if (p.type === 'ForStatement') {
                const binding = p.init?.declarations?.find((d) => d.id.name === id);
                if (binding) return induction.has(binding.id);
            }
            if (p.type === 'BlockStatement' && p.body.some((s) => s.declarations?.some((d) => d.id.name === id)))
                return false;
        }
        return false;
    }
    walk(entry.node.value.body, (block) => {
        if (block.type !== 'BlockStatement') return;
        block.body.forEach((decl, i) => {
            if (!['let', 'const'].includes(decl.kind) || decl.declarations.length !== 1) return;
            const d = decl.declarations[0],
                name = d.id.name;
            if (!name || !d.init?.computed) return;
            let next = i + 1;
            const branch = block.body[next],
                skip = branch?.consequent?.expression;
            if (
                branch?.type === 'IfStatement' &&
                !branch.alternate &&
                branch.test.operator === '===' &&
                branch.test.left.name === name &&
                branch.test.right.type === 'Identifier' &&
                branch.test.right.name !== name &&
                nonnegative(branch.test.right.name, branch) &&
                skip?.operator === '=' &&
                skip.left.name === name &&
                skip.right.computed
            ) {
                next++;
            }
            const guard = block.body[next];
            if (guard?.type !== 'IfStatement' || guard.alternate) return;
            let test = guard.test;
            if (guard.consequent.type === 'ContinueStatement') {
                while (test.operator === '||') test = test.left;
                if (test.operator !== '!') return;
                test = test.argument;
            } else {
                while (test.operator === '&&') test = test.left;
                for (const sibling of block.body.slice(next + 1)) {
                    let used = false;
                    walk(sibling, (v) => {
                        if (v.type === 'Identifier' && v.name === name) used = true;
                    });
                    if (used) return;
                }
            }
            if (!['>', '>='].includes(test.operator) || test.left.name !== name || test.right.value !== 0) return;
            linkReads.add(d.init);
            if (next === i + 2) linkReads.add(skip.right);
        });
    });
}
module.exports = { guardedHeads };
