const { walk } = require('../ast.cjs');
function resultType(n, resolve) {
    if (!n) return '()';
    const known = resolve(n);
    if (known) return known;
    if (n.type === 'LogicalExpression') {
        if (resultType(n.left, resolve) !== 'bool' || resultType(n.right, resolve) !== 'bool')
            throw Error('Unsupported logical value');
        return 'bool';
    }
    if (n.type === 'ConditionalExpression') {
        const t = resultType(n.consequent, resolve);
        if (t !== resultType(n.alternate, resolve)) throw Error('Unsupported mixed return');
        return t;
    }
    return typeof n.value === 'boolean' || ['!', '===', '!==', '==', '!=', '>', '<', '>=', '<='].includes(n.operator)
        ? 'bool'
        : 'f64';
}
// Infer the internal calling convention. The public boundary only describes
// external buffers and methods retained in the host.
function analyze(
    ir,
    {
        entryPoints,
        constructorDefaults = [],
        arrays = [],
        stacks = [],
        host = [],
        outputs = {},
        outputLimits = {},
        integers = [],
    } = {},
) {
    const entries = [...ir.methods.values()].filter((m) => m.node.kind !== 'constructor');
    for (const name of host) {
        if (entries.some((e) => !e.entity && e.name === name)) throw Error('Unsupported host dependency ' + name);
        const node = ir.layout.owner.body.body.find(
            (m) => m.kind === 'method' && !m.static && !m.computed && m.key.name === name,
        );
        if (!node) throw Error('Unsupported host method ' + name);
        entries.push({ name, node, entity: false });
    }
    if (entryPoints?.some((k) => !ir.scope.names.includes(k))) throw Error('Unsupported unmarked entry point');
    const selected = entries.filter((m) => m.entity || !host.includes(m.name));
    const table = new Map(),
        state = new Map(),
        defaults = {};
    const id = (entity, name) => (entity ? 'entity_' : 'owner_') + name;
    const check = (name) => {
        if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) || Object.hasOwn(Object.prototype, name))
            throw Error('Unsupported name ' + name);
    };
    for (const key of [...arrays, ...stacks, ...integers, ...host, ...Object.keys(outputs), ...ir.fields.keys()])
        check(key);
    for (const m of selected) {
        const n = m.node;
        check(m.name);
        const key = id(m.entity, m.name);
        if (
            table.has(key) ||
            Boolean(n.static) !== Boolean(ir.constants) ||
            n.computed ||
            n.value.async ||
            n.value.generator ||
            n.kind === 'set' ||
            n.key.type !== 'Identifier'
        )
            throw Error('Unsupported method ' + key);
        const params = n.value.params.map((p) => {
            const arg = p.left ?? p;
            check(arg.name);
            if (
                arg.type !== 'Identifier' ||
                (p.right &&
                    p.right.type !== 'Literal' &&
                    !(ir.constants?.has(p.right.property?.name) && p.right.object?.type === 'ThisExpression'))
            )
                throw Error('Unsupported parameter');
            return arg.name;
        });
        const output = m.entity ? undefined : outputs[m.name];
        if (output !== undefined && (!Number.isSafeInteger(output) || output < 1 || params.length !== 1))
            throw Error('Unsupported output');
        const signature = params.map((k, i) =>
            output ? 'buffer' : typeof n.value.params[i].right?.value === 'boolean' ? 'bool' : 'f64',
        );
        const returns = [];
        walk(n.value.body, (v, p) => {
            if (v.type === 'ReturnStatement') {
                returns.push(v.argument);
            }
            if (v.type !== 'MemberExpression') return;
            const pos = params.indexOf(v.object.name);
            if (pos >= 0 && !output)
                signature[pos] = v.computed || ['length', 'fill'].includes(v.property.name) ? 'grid' : 'slot';
            if (
                ir.constants ||
                m.entity ||
                v.object.type !== 'ThisExpression' ||
                v.computed ||
                v.property.type !== 'Identifier' ||
                p.callee === v
            )
                return;
            const k = v.property.name;
            check(k);
            if (arrays.includes(k) || stacks.includes(k)) return;
            if (!state.has(k)) state.set(k, integers.includes(k) ? 'i32' : 'f64');
            if (p.left === v) {
                let value = p.right;
                while (value?.type === 'AssignmentExpression') value = value.right;
                if (typeof value?.value === 'boolean') state.set(k, 'bool');
            }
        });
        const spec = { key, params, signature, returns, result: returns.length ? 'f64' : '()', output, entry: m };
        table.set(key, spec);
    }
    // Boolean state can be initialized exclusively by the constructor.
    for (const m of ir.methods.values())
        if (!m.entity && m.node.kind === 'constructor')
            walk(m.node.value.body, (v) => {
                if (
                    v.type === 'AssignmentExpression' &&
                    v.left.object?.type === 'ThisExpression' &&
                    typeof (v.right.right ?? v.right).value === 'boolean' &&
                    state.has(v.left.property.name)
                )
                    state.set(v.left.property.name, 'bool');
            });
    // Resolve the return ABI after constructor state has been classified.
    // Resolve lexical bindings in their own block, not by a global name match.
    const complete = new Set(),
        visiting = new Set();
    function infer(s) {
        if (complete.has(s) || visiting.has(s)) return s.result;
        visiting.add(s);
        const parents = s.entry.parents,
            resolving = new Set();
        function resolve(n) {
            if (n.type === 'Identifier') {
                for (let p = parents?.get(n); p; p = parents.get(p)) {
                    if (p.type !== 'BlockStatement') continue;
                    for (const decl of p.body) {
                        if (decl.start >= n.start) break;
                        if (decl.type !== 'VariableDeclaration') continue;
                        const local = decl.declarations.find((d) => d.id.name === n.name);
                        if (!local?.init) continue;
                        if (resolving.has(local)) throw Error('Unsupported cyclic return');
                        resolving.add(local);
                        const t = resultType(local.init, resolve);
                        resolving.delete(local);
                        return t;
                    }
                }
                if (s.signature[s.params.indexOf(n.name)] === 'bool') return 'bool';
            }
            if (
                n.type === 'MemberExpression' &&
                n.object.type === 'ThisExpression' &&
                !s.entry.entity &&
                state.get(n.property.name) === 'bool'
            )
                return 'bool';
            if (n.type === 'CallExpression' && n.callee.object?.type === 'ThisExpression') {
                const target = table.get(id(s.entry.entity, n.callee.property.name));
                if (target && infer(target) === 'bool') return 'bool';
            }
        }
        const results = new Set(s.returns.map((n) => resultType(n, resolve)));
        if (results.size > 1) throw Error('Unsupported mixed return');
        s.result = results.values().next().value ?? '()';
        visiting.delete(s);
        complete.add(s);
        return s.result;
    }
    for (const s of table.values()) infer(s);
    const exposed = [...arrays, ...stacks, ...state.keys(), ...entries.filter((e) => !e.entity).map((e) => e.name)];
    if (
        new Set(exposed).size !== exposed.length ||
        exposed.some((k) => ['columns', 'live', 'out', 'readSlots', 'buffers'].includes(k))
    )
        throw Error('Unsupported adapter namespace collision');
    for (const k of [...host, ...Object.keys(outputs)])
        if (!entries.some((e) => !e.entity && e.name === k)) throw Error('Unsupported boundary ' + k);
    for (const k of host) {
        const m = entries.find((e) => !e.entity && e.name === k);
        walk(m.node.value, (v, p) => {
            if (v.type === 'ThisExpression' && (p.type !== 'MemberExpression' || p.object !== v))
                throw Error('Unsupported host alias');
            if (v.type !== 'MemberExpression' || v.object.type !== 'ThisExpression') return;
            if (
                v.computed ||
                v.property.type !== 'Identifier' ||
                (p.callee === v ? !table.has(id(false, v.property.name)) : !state.has(v.property.name))
            )
                throw Error('Unsupported host access ' + v.property.name);
        });
    }
    const exports = [...table.values()]
        .filter(
            (s) =>
                (entryPoints ?? ir.scope.names).includes(s.entry.name) &&
                !s.entry.entity &&
                !s.signature.some((t) => ['grid', 'slot'].includes(t)),
        )
        .map((s) => {
            defaults[s.entry.name] = s.entry.node.value.params.map(
                (p) => p.right?.value ?? ir.constants?.get(p.right?.property?.name) ?? null,
            );
            return {
                name: s.entry.name,
                key: s.key,
                signature: s.signature,
                result: s.result,
                output: s.output,
                limit: outputLimits[s.entry.name],
            };
        });
    if ((entryPoints ?? ir.scope.names).some((k) => !exports.some((s) => s.name === k)))
        throw Error('Unsupported entry point or missing @bloom output f32');
    for (const name of host) {
        const m = entries.find((e) => !e.entity && e.name === name);
        walk(m.node.value, (v) => {
            if (
                v.type === 'CallExpression' &&
                v.callee.object?.type === 'ThisExpression' &&
                !exports.some((e) => e.name === v.callee.property.name)
            )
                throw Error('Unsupported internal host call');
        });
    }
    return {
        table,
        id,
        abi: { constructorDefaults, arrays, stacks, host, defaults, exports, state: Object.fromEntries(state) },
    };
}
module.exports = { analyze };
