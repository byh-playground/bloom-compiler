// Small grammar for a closed numeric reduction. No dependency on the Slime source hash.
const { parseJS } = require('../compiler.cjs');
const valid = (ok) => {
    if (!ok) throw Error('unsupported construct');
};
function compilePlain(source) {
    try {
        const scope = require('../scope.cjs').directives(source);
        valid(
            scope?.entity === scope?.owner &&
                scope?.roots.size === 1 &&
                scope.owner.body.body.filter((x) => x.kind === 'method').length === 1,
        );
        const ast = parseJS(source);
        const [cls, fn] = ast.body;
        valid(
            ast.body.length === 2 &&
                cls.type === 'ClassDeclaration' &&
                !cls.superClass &&
                fn.type === 'FunctionDeclaration' &&
                !fn.async &&
                !fn.generator &&
                fn.params.length === 0,
        );
        const fields = new Map(),
            methods = new Map(),
            names = new Set(['Array', 'Float64Array']);
        function bind(id) {
            valid(
                id.type === 'Identifier' && !names.has(id.name) && !id.name.startsWith('$') && id.name !== 'arguments',
            );
            names.add(id.name);
            return id.name;
        }
        const className = bind(cls.id),
            fnName = bind(fn.id);
        for (const item of cls.body.body) {
            valid(!item.static && !item.computed && item.key.type === 'Identifier');
            const k = item.key.name;
            valid(!fields.has(k) && !methods.has(k) && !['constructor', '__proto__'].includes(k));
            if (item.type === 'PropertyDefinition') {
                valid(item.value.type === 'Literal' && Number.isFinite(item.value.value));
                fields.set(k, item.value.value);
            } else {
                valid(
                    item.type === 'MethodDefinition' &&
                        item.kind === 'method' &&
                        !item.value.async &&
                        !item.value.generator &&
                        !item.value.params.length,
                );
                methods.set(k, item.value.body.body);
            }
        }
        const [arr, acc, loop, end] = fn.body.body;
        const variable = (s, kind) => {
            valid(s.type === 'VariableDeclaration' && s.kind === kind && s.declarations.length === 1);
            return s.declarations[0];
        };
        const array = variable(arr, 'const'),
            list = bind(array.id),
            init = array.init;
        valid(
            init.type === 'CallExpression' &&
                !init.optional &&
                init.callee.type === 'MemberExpression' &&
                !init.callee.computed &&
                init.callee.object.name === 'Array' &&
                init.callee.property.name === 'from' &&
                init.arguments.length === 2,
        );
        const [obj, factory] = init.arguments,
            prop = obj.properties[0];
        valid(
            obj.type === 'ObjectExpression' &&
                obj.properties.length === 1 &&
                prop.kind === 'init' &&
                !prop.computed &&
                prop.key.name === 'length' &&
                prop.value.type === 'Literal',
        );
        const len = prop.value.value;
        valid(
            Number.isSafeInteger(len) &&
                len >= 0 &&
                len <= 1000000 &&
                factory.type === 'ArrowFunctionExpression' &&
                !factory.async &&
                !factory.params.length &&
                factory.body.type === 'NewExpression' &&
                factory.body.callee.name === className &&
                !factory.body.arguments.length,
        );
        const accVar = variable(acc, 'let'),
            sum = bind(accVar.id);
        valid(
            accVar.init.type === 'Literal' &&
                Number.isFinite(accVar.init.value) &&
                loop.type === 'ForOfStatement' &&
                loop.right.name === list &&
                loop.body.type === 'BlockStatement' &&
                end.type === 'ReturnStatement' &&
                end.argument.name === sum &&
                fn.body.body.length === 4,
        );
        const local = bind(variable(loop.left, 'const').id);
        const member = (n, inner) =>
            n.type === 'MemberExpression' &&
            !n.computed &&
            !n.optional &&
            (inner ? n.object.type === 'ThisExpression' : n.object.name === local);
        function lower(n, inner) {
            if (n.type === 'Literal' && Number.isFinite(n.value)) return String(n.value);
            if (member(n, inner) && fields.has(n.property.name)) return '$col_' + n.property.name + '[$i]';
            if (n.type === 'BinaryExpression' && ['+', '-', '*', '/'].includes(n.operator))
                return '(' + lower(n.left, inner) + ' ' + n.operator + ' ' + lower(n.right, inner) + ')';
            throw Error('non-numeric or escaping expression');
        }
        const emit = (st, inner = false) => {
            valid(st.type === 'ExpressionStatement');
            const n = st.expression;
            if (!inner && n.type === 'CallExpression') {
                valid(
                    !n.optional &&
                        member(n.callee, false) &&
                        n.arguments.length === 0 &&
                        methods.has(n.callee.property.name),
                );
                return methods
                    .get(n.callee.property.name)
                    .map((s) => emit(s, true))
                    .join('\n    ');
            }
            valid(n.type === 'AssignmentExpression' && ['=', '+=', '-=', '*=', '/='].includes(n.operator));
            const lhs = !inner && n.left.name === sum ? sum : lower(n.left, inner);
            return lhs + ' ' + n.operator + ' ' + lower(n.right, inner) + ';';
        };
        const code = [
            'function ' + fnName + '() {',
            ...[...fields].map(([k, v]) => '  const $col_' + k + ' = new Float64Array(' + len + ').fill(' + v + ');'),
            '  let ' + sum + ' = ' + accVar.init.value + ';',
            '  for (let $i=0; $i<' + len + '; $i++) {',
            ...loop.body.body.map((s) => '    ' + emit(s)),
            '  }',
            '  return ' + sum + ';',
            '}',
        ].join('\n');
        parseJS(code);
        return { code, status: 'compiled' };
    } catch (e) {
        return { code: source, status: 'original', reason: e.message };
    }
}
module.exports = { compilePlain };
if (require.main === module) {
    const fs = require('fs'),
        assert = require('node:assert/strict'),
        src = fs.readFileSync('plain.js', 'utf8');
    const r = compilePlain(src);
    assert.equal(r.status, 'compiled');
    for (const n of [0, 1, 100, 100000]) {
        const source = src.replace('100000', String(n)),
            out = compilePlain(source);
        const run = (s) => new Function(s + ';return simulate()')();
        assert.equal(out.status, 'compiled');
        assert(Object.is(run(out.code), run(source)));
        console.log(n, run(source));
    }
    for (const bad of ['total += slime;', 'slime.x = "a";', 'slime[foo]++;', 'slime.move(1);', 'external(slime);']) {
        const alt = src.replace('slime.move();', bad);
        assert.equal(compilePlain(alt).code, alt);
    }
    console.log('4 reductions matched, 5 unsupported forms skipped');
}
