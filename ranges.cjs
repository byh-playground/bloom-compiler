'use strict';
// A closed interval contains only integers and excludes negative zero.
// Unknown input never counts as a proof. Bitwise expressions are specialized
// only with a numeric mask (a BigInt operand would throw before the store).
const point = (v) => (Number.isSafeInteger(v) && !Object.is(v, -0) ? [v, v] : null);
function bounds(n, positive = new Set()) {
    if (!n) return null;
    if (n.type === 'Literal') return point(n.value);
    if (n.type === 'UnaryExpression' && n.operator === '-' && typeof n.argument.value === 'number')
        return point(-n.argument.value);
    if (n.type === 'ConditionalExpression') {
        const a = bounds(n.consequent, positive),
            b = bounds(n.alternate, positive);
        return a && b ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : null;
    }
    if (n.type !== 'BinaryExpression') return null;
    const r = n.right.value;
    if (n.operator === '&' && Number.isInteger(r) && r >= 0 && r <= 2147483647) return [0, r];
    if (['|', '^', '<<', '>>'].includes(n.operator) && typeof r === 'number') return [-2147483648, 2147483647];
    if (n.operator === '%' && positive.has(n.left.name) && Number.isSafeInteger(r) && r > 0) return [0, r - 1];
    const a = bounds(n.left, positive),
        b = bounds(n.right, positive);
    if (!a || !b) return null;
    const range =
        n.operator === '+' ? [a[0] + b[0], a[1] + b[1]] : n.operator === '-' ? [a[0] - b[1], a[1] - b[0]] : null;
    return range && range.every(point) ? range : null;
}
function fits(range, type) {
    if (!range) return false;
    const [a, b] = range;
    switch (type) {
        case 'Uint8Array':
            return a >= 0 && b <= 255;
        case 'Int32Array':
            return a >= -2147483648 && b <= 2147483647;
        case 'Float32Array':
            return a >= -16777216 && b <= 16777216;
        case 'Float64Array':
            return true;
        default:
            return false;
    }
}
module.exports = { bounds, fits };

// A canonical increasing induction variable is nonnegative in the body.
// Bail out on shadowing, destructuring, assignments and nested closures.
function intervals(body, walk) {
    const result = new Map();
    walk(body, (n) => {
        if (n.type !== 'ForStatement' || n.init?.kind !== 'let' || n.init.declarations.length !== 1) return;
        const d = n.init.declarations[0],
            k = d.id.name;
        if (
            !k ||
            d.init?.type !== 'Literal' ||
            !Number.isSafeInteger(d.init.value) ||
            d.init.value < 0 ||
            n.update?.operator !== '++' ||
            n.update.argument.name !== k
        )
            return;
        let stable = true;
        for (const part of [n.test, n.body])
            walk(part, (v) => {
                if (
                    [
                        'FunctionExpression',
                        'FunctionDeclaration',
                        'ArrowFunctionExpression',
                        'CatchClause',
                        'ForInStatement',
                        'ForOfStatement',
                    ].includes(v.type)
                )
                    stable = false;
                if (v.type === 'VariableDeclarator' && (!v.id.name || v.id.name === k)) stable = false;
                if (v.type === 'AssignmentExpression' && (v.left.name === k || v.left.type.endsWith('Pattern')))
                    stable = false;
                if (v.type === 'UpdateExpression' && v.argument.name === k) stable = false;
            });
        if (stable)
            walk(n.body, (e) => {
                if (e.type === 'BinaryExpression' && e.operator === '%' && e.left.name === k)
                    result.set(e, bounds(e, new Set([k])));
            });
    });
    return result;
}
module.exports.intervals = intervals;
