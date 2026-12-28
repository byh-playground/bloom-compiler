// Dominance is intentionally local. Facts concern an immutable row reference,
// never a mutable slot number. Deferred reclamation keeps that row valid.
function notPresent(test, name) {
    if (test.type === 'LogicalExpression' && test.operator === '||') return notPresent(test.left, name);
    return test.type === 'UnaryExpression' && test.operator === '!' && test.argument.name === name;
}
function present(test, name) {
    if (test.type === 'LogicalExpression' && test.operator === '&&') return present(test.left, name);
    return (
        test.type === 'BinaryExpression' &&
        test.operator === '===' &&
        test.left.type === 'ChainExpression' &&
        test.left.expression.object?.name === name &&
        test.left.expression.optional &&
        test.right.type === 'Literal'
    );
}
function live(method, ref) {
    const { aliases, parents } = method;
    if (ref.type !== 'Identifier' || !aliases.has(ref.name)) return false;
    for (let n = ref, p = parents.get(n); p; n = p, p = parents.get(n)) {
        if (p.type === 'LogicalExpression' && p.operator === '||' && p.right === n && notPresent(p.left, ref.name))
            return true;
        if (p.type === 'IfStatement' && p.consequent === n && present(p.test, ref.name)) return true;
        if (p.type === 'BlockStatement') {
            for (const s of p.body) {
                if (s === n) break;
                if (
                    s.type === 'IfStatement' &&
                    notPresent(s.test, ref.name) &&
                    ['ContinueStatement', 'ReturnStatement', 'ThrowStatement', 'BreakStatement'].includes(
                        s.consequent.type,
                    )
                )
                    return true;
            }
        }
    }
    return false;
}
module.exports = { live };
