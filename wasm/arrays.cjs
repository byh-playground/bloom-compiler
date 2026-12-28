'use strict';
const { walk } = require('../ast.cjs');
const { formats, byCode } = require('../formats.cjs');
const owned = (t) => t?.startsWith('own_');
const typed = (t) => span(t) || owned(t);
const span = (t) => t?.startsWith('mem_');
const array = (t) => t === 'grid' || typed(t);
function diagnostic(ir, n, why) {
    const lines = ir.source.slice(0, n.start).split('\n');
    throw Error(
        'Unsupported array at ' +
            lines.length +
            ':' +
            (lines.at(-1).length + 1) +
            ' (' +
            ir.source.slice(n.start, n.end).slice(0, 75) +
            '): ' +
            why,
    );
}
// Only unconditional declarations can establish a binding. Follow constructor
// calls to rule out indirect writes even in helpers absent from the WASM exports.
function checkInitialization(ir, names) {
    const members = ir.layout.owner.body.body,
        init = members.find((m) => m.kind === 'constructor');
    const fields = new Map(),
        locals = new Map(),
        writes = new Set(),
        checked = new Set(),
        used = new Set(names);
    const parameters = new Set(init?.value.params.map((n) => (n.left ?? n).name));
    const declared = ir.scope.contracts.arrayTypes ?? {};
    const fail = (n, why) => diagnostic(ir, n, why);
    function define(name, n, right) {
        if (fields.has(name)) fail(n, 'storage initialized more than once');
        fields.set(name, { n, right });
    }
    for (const m of members)
        if (!m.static && m.type === 'PropertyDefinition' && m.value) define(m.key.name, m, m.value);
    for (const stmt of init?.value.body.body ?? []) {
        if (stmt.type === 'VariableDeclaration')
            for (const d of stmt.declarations) if (d.init) locals.set(d.id.name, d);
        const a = stmt.expression;
        if (
            a?.operator === '=' &&
            a.left.object?.type === 'ThisExpression' &&
            !a.left.computed &&
            a.left.property.type === 'Identifier'
        ) {
            if (names.includes(a.left.property.name) || !fields.has(a.left.property.name))
                define(a.left.property.name, a, a.right);
        }
        if (ir.scope.contracts.keyLoops?.includes(stmt.start)) {
            for (const k of stmt.right.elements) define(k.value, stmt.body.expression, stmt.body.expression.right);
        }
    }
    function prove(n, external) {
        if (n.type === 'ConditionalExpression') {
            prove(n.consequent, external);
            prove(n.alternate, external);
            return;
        }
        if (n.type === 'Identifier') {
            checked.add(n.name);
            const d = locals.get(n.name);
            if (d && d.end < n.start) return prove(d.init, external);
            if (external && parameters.has(n.name)) return;
        }
        if (
            n.type === 'NewExpression' &&
            n.callee.type === 'Identifier' &&
            (formats[n.callee.name] || n.callee.name === 'Array')
        ) {
            if (locals.has(n.callee.name) || parameters.has(n.callee.name)) fail(n, 'shadowed constructor');
            return;
        }
        if (n.type === 'ArrayExpression' && external) return;
        if (n.type === 'CallExpression' && !n.callee.computed) {
            if (n.callee.object?.name === 'Array' && n.callee.property.name === 'from' && external) return;
            if (['fill', 'subarray'].includes(n.callee.property?.name)) return prove(n.callee.object, external);
        }
        if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'ThisExpression') {
            const f = fields.get(n.property.name);
            if (f && f.n.end < n.start) {
                used.add(n.property.name);
                return prove(f.right, external);
            }
        }
        fail(n, 'no unconditional, statically typed initializer');
    }
    for (const name of names) {
        const f = fields.get(name);
        if (!f) fail(init ?? ir.layout.owner, 'no unconditional initializer for ' + name);
        prove(f.right, !!declared[name]);
    }
    const allowed = new Set([...used].map((k) => fields.get(k).n));
    const visited = new Set();
    function inspect(m) {
        if (!m || visited.has(m)) return;
        visited.add(m);
        walk(m.value, (n, p) => {
            if (n.type === 'ThisExpression' && (p?.type !== 'MemberExpression' || p.object !== n))
                fail(n, 'owner escapes constructor analysis');
            if (m === init && n.type === 'ReturnStatement') fail(n, 'constructor may exit before initialization');
            if (n.type === 'CallExpression' && n.callee.object?.type === 'ThisExpression') {
                const key = n.callee.property;
                const target = members.find(
                    (x) => !x.static && x.kind === 'method' && x.key.name === key.name && x.key.type === key.type,
                );
                if (n.callee.computed || !target) fail(n, 'unknown constructor dependency');
                inspect(target);
            }
            const l =
                n.type === 'AssignmentExpression' || n.type === 'ForOfStatement' || n.type === 'ForInStatement'
                    ? n.left
                    : n.type === 'UpdateExpression' || (n.type === 'UnaryExpression' && n.operator === 'delete')
                      ? n.argument
                      : null;
            if (!l || allowed.has(n)) return;
            if (['ObjectPattern', 'ArrayPattern'].includes(l.type)) fail(l, 'destructuring may replace storage');
            if (l.object?.type === 'ThisExpression' && (l.computed || used.has(l.property.name)))
                fail(l, 'possible storage replacement');
            if (m === init && l.type === 'Identifier') writes.add(l.name);
        });
    }
    inspect(init);
    for (const key of checked) if (writes.has(key)) fail(init, 'reassigned storage source ' + key);
}

// A variable that can denote both a private allocation and a shared view needs
// one representation. Prefer joining just the named pair. For indirect
// selections the entire element format may need to share an address space.
class JoinStorage extends Error {
    constructor(keys) {
        super('Array selection requires compatible storage');
        this.keys = keys;
    }
}
function compatible(a, b, node) {
    if (!array(a) || !array(b) || a === b) return;
    const code = (t) => (t === 'grid' ? 'i32' : t.slice(4));
    if (code(a) !== code(b)) return;
    const choices = [node.consequent, node.alternate];
    if (choices.every((n) => n?.object?.type === 'ThisExpression' && !n.computed))
        throw new JoinStorage(choices.map((n) => 'field:' + n.property.name));
    throw new JoinStorage([code(a)]);
}
function plan(ir, abi, table, id, joined) {
    const inferred = new Map((ir.arrays ?? []).map((v) => [v.name, v.type]));
    const c = ir.scope.contracts ?? {};
    const dense = [],
        spans = [],
        formatsByName = Object.create(null);
    const refs = new Map();
    const banks = Object.create(null);
    const fresh = new Set(
        (ir.arrays ?? [])
            .filter((a) => a.fresh && ir.arrays.every((b) => b === a || b.storage !== a.storage))
            .map((a) => a.name),
    );
    const mixed = inferred.size > 0 || Object.values(c.arrayTypes ?? {}).some((t) => t !== 'i32');
    if (abi.arrays.length) checkInitialization(ir, abi.arrays);
    for (const name of abi.arrays) {
        const declared = c.arrayTypes?.[name];
        const type = inferred.get(name) ?? byCode[declared];
        if (!formats[type])
            diagnostic(
                ir,
                {
                    start: inferred.has(name) ? ir.arrays.find((a) => a.name === name).storage : 0,
                    end: (ir.arrays?.find((a) => a.name === name)?.storage ?? 0) + 28,
                },
                'ambiguous array type ' + name,
            );
        // External inputs can share storage with inferred views. Keep their offsets.
        const shared = joined.has('field:' + name) || joined.has(formats[type]);
        const separate =
            !shared && declared === 'i32' && !inferred.has(name) && (!mixed || c.independent?.includes(name));
        if (!separate && ((c.independent?.includes(name) && !inferred.has(name)) || fresh.has(name)) && !shared) {
            const key = 'own_' + formats[type];
            const list = (banks[key] ??= []);
            refs.set(name, { x: list.length + '_i32', t: key });
            list.push(name);
            formatsByName[name] = type;
            continue;
        }
        const bank = separate ? dense : spans;
        refs.set(name, { x: bank.length + '_i32', t: separate ? 'grid' : 'mem_' + formats[type] });
        bank.push(name);
        formatsByName[name] = type;
    }
    abi.banks = banks;
    abi.dense = dense;
    abi.spans = spans;
    abi.formats = formatsByName;
    function typeOf(s, n) {
        if (!n) return;
        if (n.type === 'MemberExpression' && !n.computed && !s.entry.entity && n.object.type === 'ThisExpression')
            return refs.get(n.property.name)?.t;
        if (n.type === 'ConditionalExpression') {
            const a = typeOf(s, n.consequent),
                b = typeOf(s, n.alternate);
            compatible(a, b, n);
            if (a && b && a !== b) diagnostic(ir, n, 'different element types ' + a + ' and ' + b);
            return a === b ? a : undefined;
        }
        if (n.type !== 'Identifier') return;
        const parents = s.entry.parents;
        for (let p = parents.get(n); p; p = parents.get(p)) {
            const decls = p.type === 'BlockStatement' ? p.body : p.type === 'ForStatement' ? [p.init] : [];
            for (const decl of decls) {
                const d = decl?.declarations?.find((v) => v.id.name === n.name && v.end <= n.start);
                if (d) return typeOf(s, d.init);
            }
        }
        const i = s.params.indexOf(n.name);
        if (array(s.signature[i])) return s.signature[i];
    }
    // Instantiate each reachable argument tuple once, including forwarded aliases.
    // An array selected dynamically between two element types has no tuple.
    const templates = new Map(table),
        instances = new Map(),
        queue = [];
    function instantiate(target, signature, node) {
        const key = target.key;
        if (!instances.has(key)) instances.set(key, new Map());
        const variants = instances.get(key),
            tuple = signature.join(',');
        if (variants.has(tuple)) return variants.get(tuple);
        if (abi.exports.some((e) => e.key === key) && signature.some(array))
            diagnostic(ir, node, 'array argument cannot cross export boundary');
        let name = key;
        if (variants.size) {
            let i = variants.size;
            do {
                name = key + '_typed_' + i++;
            } while (table.has(name));
            for (const instance of variants.values()) instance.shared = true;
        }
        const instance = { ...target, key: name, signature, shared: variants.size > 0, targets: new WeakMap() };
        variants.set(tuple, instance);
        table.set(name, instance);
        queue.push(instance);
        return instance;
    }
    for (const target of templates.values())
        if (target.entry.entity || abi.exports.some((e) => e.key === target.key))
            instantiate(target, [...target.signature], target.entry.node);
    for (const s of queue) {
        walk(s.entry.node.value.body, (n) => {
            if (n.type !== 'CallExpression' || n.callee.object?.type !== 'ThisExpression') return;
            const target = templates.get(id(s.entry.entity, n.callee.property.name));
            if (!target) return;
            const signature = target.signature.map((t, i) => {
                const arg = n.arguments[i],
                    actual = typeOf(s, arg);
                if (t === 'grid' && !actual) diagnostic(ir, arg ?? n, 'unknown element type for ' + target.key);
                return actual ?? t;
            });
            s.targets.set(n, instantiate(target, signature, n));
        });
    }
    for (const target of templates.values())
        if (!instances.has(target.key) && target.signature.includes('grid'))
            diagnostic(ir, target.entry.node, 'no statically typed call');
    return { refs, typeOf };
}

// Only generate fixed-width loads and stores for element types present in IR.
// Span metadata contains no type tag. Adjacent and overlapping spans can alias.
function helpers(refs) {
    return [...new Set([...refs.values()].map((v) => v.t).filter(typed))]
        .map((t) => {
            const primitive = t.endsWith('_clamped') ? 'u8' : t.slice(4);
            const bytes = Number(primitive.slice(1)) / 8;
            const value = t.endsWith('_clamped')
                ? 'x.round_ties_even() as u8'
                : primitive.startsWith('f')
                  ? 'x as ' + primitive
                  : 'to_int32(x) as ' + primitive;
            if (owned(t))
                return `impl World {
 #[no_mangle] extern "C" fn add_${t}(&mut self,id:usize,len:usize)->usize {
 let v=&mut self.${t}[id]; v.resize(len,0 as ${primitive});v.as_mut_ptr() as usize
 }
 #[inline(always)] fn load_${t}(&self,id:usize,i:usize)->f64 {
 self.${t}[id].get(i).map_or(f64::NAN,|v| *v as f64)
 }
 #[inline(always)] fn store_${t}(&mut self,id:usize,i:usize,x:f64){
 if let Some(p)=self.${t}[id].get_mut(i){*p=${value}}
 }
 #[inline(always)] fn fill_${t}(&mut self,id:usize,x:f64){self.${t}[id].fill(${value})}
 }`;
            return `impl World {
 #[inline(always)] fn load_${t}(&self,id:usize,i:usize)->f64 {
 let s=self.spans[id];if i>=s.len{return f64::NAN}
 let at=s.offset+i*${bytes};
 ${primitive}::from_le_bytes(self.storage[s.storage][at..at+${bytes}].try_into().unwrap()) as f64
 }
 #[inline(always)] fn store_${t}(&mut self,id:usize,i:usize,x:f64){
 let s=self.spans[id];if i>=s.len{return}
 let at=s.offset+i*${bytes};
 self.storage[s.storage][at..at+${bytes}].copy_from_slice(&(${value}).to_le_bytes());
 }
 #[inline(always)] fn fill_${t}(&mut self,id:usize,x:f64){
 for i in 0..self.spans[id].len{self.store_${t}(id,i,x)}
 }
 }`;
        })
        .join('\n');
}
module.exports = { compatible, JoinStorage, plan, array, span, owned, typed, helpers, diagnostic };
