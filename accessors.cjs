// Existing view classes already own their storage. Only substitute paired,
// side-effect-free accessors on the same receiver inside ordinary methods.
const { walk, apply } = require('./ast.cjs');
function lowerAccessors({ owner, roots }, src) {
    const edits = [],
        methods = [];
    const text = (n) => src.slice(n.start, n.end);
    for (const cls of [owner]) {
        if (cls.type !== 'ClassDeclaration' || cls.superClass || cls.body.body.some((m) => m.computed)) continue;
        const columns = new Map();
        const privateMember = (n) =>
            n?.type === 'MemberExpression' &&
            n.object.type === 'ThisExpression' &&
            n.property.type === 'PrivateIdentifier';
        for (const getter of cls.body.body) {
            if (getter.kind !== 'get' || getter.static || getter.key.type !== 'Identifier') continue;
            const matches = cls.body.body.filter((m) => !m.static && m.key?.name === getter.key.name);
            const setter = matches.find((m) => m.kind === 'set');
            if (
                matches.length !== 2 ||
                !setter ||
                getter.value.body.body.length !== 1 ||
                getter.value.body.body[0].type !== 'ReturnStatement' ||
                setter.value.body.body.length !== 1
            )
                continue;
            const a = getter.value.body.body[0].argument,
                b = setter.value.body.body[0].expression;
            if (
                !a?.computed ||
                a.optional ||
                !privateMember(a.property) ||
                !privateMember(a.object.object) ||
                a.object.computed ||
                a.object.optional
            )
                continue;
            if (
                b?.operator === '=' &&
                b.right.type === 'Identifier' &&
                b.right.name === setter.value.params[0]?.name &&
                text(b.left) === text(a)
            )
                columns.set(getter.key.name, text(a));
        }
        if (!columns.size) continue;
        for (const m of cls.body.body) {
            if (!roots.has(m) || m.kind !== 'method' || m.static) continue;
            const patches = [];
            let reason;
            walk(m.value.body, (n) => {
                if (n.type === 'CallExpression' && n.callee.object?.name !== 'Math') reason = 'unknown call';
                if (n.type === 'UnaryExpression' && n.operator === 'delete') reason = 'delete';
                if (
                    [
                        'FunctionExpression',
                        'FunctionDeclaration',
                        'ArrowFunctionExpression',
                        'ClassExpression',
                        'ClassDeclaration',
                    ].includes(n.type)
                )
                    reason = 'nested scope';
                if (
                    n.type === 'MemberExpression' &&
                    !n.computed &&
                    !n.optional &&
                    n.object.type === 'ThisExpression' &&
                    columns.has(n.property.name)
                ) {
                    patches.push([n.start, n.end, columns.get(n.property.name)]);
                }
            });
            if (!patches.length) reason = 'no paired accessors';
            if (!reason) edits.push(...patches);
            methods.push({ name: text(m.key), status: reason ? 'original' : 'compiled', reason });
        }
    }
    if (edits.length) return { code: apply(src, edits), report: { status: 'compiled', mode: 'accessors', methods } };
}
module.exports = { lowerAccessors };
