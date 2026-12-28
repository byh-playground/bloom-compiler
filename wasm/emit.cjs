'use strict';
const fs = require('node:fs'),
    path = require('node:path');
const { ProgramIR } = require('../ir.cjs');
const storageTypes = { Float32Array: 'f32', Float64Array: 'f64', Uint8Array: 'u8', Int32Array: 'i32' };
const grids = ['a', 'e', 'food', 'front', 'guard', 'queue'];
const battleArgs = {
    field: [],
    mapTargets: ['grid', 'grid'],
    spawn: ['i32', 'f64', 'f64', 'f64'],
    erase: ['i32'],
    build: [],
    near: ['i32', 'grid', 'f64', 'bool'],
    divide: [],
    cancelPairs: [],
    join: [],
    input: ['i32', 'bool'],
    step: [],
    pack: [],
};
const battleResults = { near: 'i32', spawn: 'i32', pack: 'i32' };
const obj = (x, t = 'i32') => ({ x, t });

// A closed, trusted example. Specialize the two-army benchmark only.
class SlimeBackend {
    generate(input) {
        const ir = input instanceof ProgramIR ? input : new ProgramIR(input);
        const { tree, source } = ir;
        const { entity: unit, owner } = ir.layout;
        const schema = Object.fromEntries([...ir.fields].map(([name, f]) => [name, storageTypes[f.storage.type]]));
        if (schema.next || Object.values(schema).includes(undefined) || !schema.x || !schema.kind)
            throw Error('Unsupported WASM storage');
        schema.next = 'i32';
        if (tree.body.length !== 2 || unit.id?.name !== 'Unit' || owner.id?.name !== 'Battle')
            throw Error('Expected Unit and Battle');
        const entries = [...ir.methods.values()];
        const methods = entries.filter((m) => !m.entity).map((m) => m.node);
        const fields = [...ir.fields.values()];
        const helpers = entries.filter((m) => m.entity).map((m) => m.node);
        const unitArgs = { canDivide: [], releaseMass: [], feedOn: ['slot', 'f64'], absorb: ['slot'] };
        const unitResult = { canDivide: 'bool', releaseMass: 'f64' };
        const expected = Object.keys(schema).slice(0, -1);
        if (helpers.map((m) => m.key.name).join() !== Object.keys(unitArgs).join())
            throw Error('Unsupported Unit layout');
        const signatures = { ...battleArgs, ...unitArgs },
            results = { ...battleResults, ...unitResult };
        const text = (n) => source.slice(n.start, n.end);
        const fail = (n) => {
            throw Error('Unsupported ' + text(n));
        };
        const ident = (s) => 'js_' + s.replaceAll('$', '_');
        const cast = (v, t) =>
            v.t === 'slot' && t === 'bool'
                ? '(self.c.kind[' + v.x + ' as usize]!=0)'
                : v.t === t
                  ? v.x
                  : t === 'bool'
                    ? '(' + v.x + ' != ' + (v.t === 'f64' ? '0.0' : '0') + ')'
                    : '((' + v.x + ') as ' + t + ')';
        const wide = (l, r) => (l.t === 'f64' || r.t === 'f64' ? 'f64' : l.t);
        let locals, method, label, loopId;
        function member(n, write = false) {
            const key = ir.operations.get(n)?.field ?? n.property.name,
                root = text(n.object);
            if (!n.computed) {
                const slot =
                    root === 'this' && Object.hasOwn(unitArgs, method)
                        ? obj('unit_slot', 'slot')
                        : n.object.type === 'Identifier'
                          ? locals.get(root)
                          : n.object.type === 'CallExpression'
                            ? expr(n.object)
                            : null;
                if (slot?.t === 'slot') {
                    if (key === 'canDivide') return obj('self.canDivide(' + slot.x + ')', 'bool');
                    if (
                        !expected.includes(key) ||
                        ir.operations.get(n)?.field !== key ||
                        (n.optional && key !== 'kind')
                    )
                        fail(n);
                    const ref = obj('self.c.' + key + '[' + slot.x + ' as usize]', schema[key]);
                    const t = ['f32', 'f64'].includes(ref.t) ? 'f64' : 'i32';
                    return write ? ref : obj(cast(ref, t), t);
                }
            }
            if (n.computed) {
                if (root === 'this.tech') return obj('0.0_f64', 'f64');
                const a = expr(n.object),
                    idx = cast(expr(n.property), 'usize');
                if (a.t === 'grid') {
                    let vec = 'self.grid[' + a.x + ' as usize]';
                    // Out of grid reads in BFS and the leader search must fail both == -1 and >= 0.
                    if (!write && (method === 'mapTargets' || root === 'this.e'))
                        return obj('(*' + vec + '.get(' + idx + ').unwrap_or(&-2))');
                    return obj(vec + '[' + idx + ']');
                }
                if (!a.t.startsWith('array:')) fail(n);
                const ref = a.x + '[' + idx + ']',
                    kind = a.t.slice(6);
                if (write) return obj(ref, kind);
                const t = kind === 'f32' ? 'f64' : 'i32';
                return obj(cast(obj(ref, kind), t), t);
            }
            if (root === 'this' && key === 'next') return obj('self.c.next', 'array:i32');
            if (key === 'length')
                return obj(
                    '(' +
                        (root === 'this.free' ? 'self.free' : 'self.grid[' + expr(n.object).x + ' as usize]') +
                        '.len() as i32)',
                );
            if (root !== 'this') fail(n);
            if (grids.includes(key)) return obj(grids.indexOf(key) + '_i32', 'grid');
            if (['kind', 'stage', 'n'].includes(key)) return obj(key === 'n' ? '1_i32' : '0_i32');
            if (key === 'cap') return obj('(self.c.x.len() as i32)');
            if (['w', 'h', 'mx', 'my'].includes(key)) return obj('self.' + key, 'f64');
            if (['split', 'merge', 'absorb'].includes(key)) return obj('self.' + key, 'bool');
            if (!['st', 'mt', 'count', 'tick', 'kills', 'enemy', 'ally', 'gw'].includes(key)) fail(n);
            return write ? obj('self.' + key, 'usize') : obj('(self.' + key + ' as i32)');
        }
        function call(n) {
            if (n.callee.type !== 'MemberExpression' || n.callee.computed) fail(n);
            const name = n.callee.property.name,
                root = text(n.callee.object),
                args = n.arguments.map(expr);
            if (ir.operations.get(n)?.op === 'lookup' && args.length === 1) return obj(cast(args[0], 'i32'), 'slot');
            if (Object.hasOwn(unitArgs, name)) {
                const receiver = expr(n.callee.object);
                if (
                    ir.operations.get(n)?.op !== 'invoke' ||
                    receiver.t !== 'slot' ||
                    args.length !== unitArgs[name].length
                )
                    fail(n);
                return obj(
                    'self.' +
                        name +
                        '(' +
                        [receiver.x, ...args.map((a, i) => cast(a, unitArgs[name][i]))].join(',') +
                        ')',
                    unitResult[name] || '()',
                );
            }
            if (root === 'Math') {
                if (name === 'fround') return obj('(' + cast(args[0], 'f32') + ' as f64)', 'f64');
                let a = cast(args[0], 'f64');
                if (['cos', 'sin'].includes(name)) return obj('(unsafe{' + name + '(' + a + ')})', 'f64');
                if (!['sqrt', 'min', 'max', 'floor', 'ceil', 'abs'].includes(name)) fail(n);
                return obj('(' + a + ').' + name + '(' + (args[1] ? cast(args[1], 'f64') : '') + ')', 'f64');
            }
            if (root === 'this.free' && !['pop', 'push'].includes(name)) fail(n);
            if (root === 'this.free')
                return name === 'pop'
                    ? obj('(self.free.pop().unwrap() as i32)')
                    : obj('self.free.push(' + cast(args[0], 'usize') + ')', '()');
            if (name === 'fill') {
                if (args.length !== 1) fail(n);
                const a = expr(n.callee.object),
                    vec = a.t === 'grid' ? 'self.grid[' + a.x + ' as usize]' : a.x;
                const end = '{' + vec;
                return obj(end + '.fill(' + cast(args[0], a.t === 'grid' ? 'i32' : a.t.slice(6)) + ')}', '()');
            }
            if (root !== 'this' || !Object.hasOwn(battleArgs, name)) fail(n);
            if (name === 'near' && args.length === 3) args.push(obj('false', 'bool'));
            return obj(
                'self.' + name + '(' + args.map((a, i) => cast(a, signatures[name][i])).join(',') + ')',
                results[name] || '()',
            );
        }
        function expr(n) {
            switch (n.type) {
                case 'ChainExpression':
                    return expr(n.expression);
                case 'Identifier':
                    return locals.get(n.name) || fail(n);
                case 'Literal':
                    if (typeof n.value === 'boolean') return obj(n.raw, 'bool');
                    if (typeof n.value === 'string') return obj({ move: 0, split: 1, merge: 2 }[n.value] + '_i32');
                    return Number.isInteger(n.value) ? obj(n.value + '_i32') : obj(n.raw + '_f64', 'f64');
                case 'MemberExpression':
                    return member(n);
                case 'CallExpression':
                    return call(n);
                case 'UnaryExpression': {
                    const v = expr(n.argument);
                    if (n.operator === '!') return obj('(!' + cast(v, 'bool') + ')', 'bool');
                    if (n.operator === '-') return obj('(-' + v.x + ')', v.t);
                    return fail(n);
                }
                case 'LogicalExpression':
                    return obj(
                        '(' + cast(expr(n.left), 'bool') + n.operator + cast(expr(n.right), 'bool') + ')',
                        'bool',
                    );
                case 'BinaryExpression': {
                    let a = expr(n.left),
                        b = expr(n.right),
                        op = n.operator.replace('===', '==').replace('!==', '!=');
                    if (op === '**' && n.right.value === 2) return obj('sq(' + cast(a, 'f64') + ')', 'f64');
                    const t = ['&', '|'].includes(op) ? 'i32' : op === '/' ? 'f64' : wide(a, b);
                    return obj('(' + cast(a, t) + ' ' + op + ' ' + cast(b, t) + ')', /[<>=]/.test(op) ? 'bool' : t);
                }
                case 'ConditionalExpression': {
                    let a = expr(n.consequent),
                        b = expr(n.alternate),
                        t = wide(a, b);
                    return obj(
                        '(if ' + cast(expr(n.test), 'bool') + '{' + cast(a, t) + '}else{' + cast(b, t) + '})',
                        t,
                    );
                }
                case 'UpdateExpression': {
                    if (n.prefix) fail(n);
                    const dst = n.argument.type === 'MemberExpression' ? member(n.argument, true) : expr(n.argument);
                    return obj(
                        '({let prev=' +
                            dst.x +
                            ';' +
                            dst.x +
                            n.operator[0] +
                            (dst.t === 'f64' ? '=1.0;' : '=1;') +
                            'prev as i32})',
                    );
                }
                case 'AssignmentExpression': {
                    const op = ir.operations.get(n);
                    if (op?.op === 'create' || op?.op === 'erase') {
                        const slot = cast(expr(op.index), 'usize');
                        if (op.op === 'erase') return obj('{self.c.kind[' + slot + ']=0;}', '()');
                        return obj(
                            '{' +
                                fields
                                    .map(
                                        (f) =>
                                            'self.c.' +
                                            f.name +
                                            '[' +
                                            slot +
                                            ']=' +
                                            cast(expr(f.initial), schema[f.name]) +
                                            ';',
                                    )
                                    .join('') +
                                '}',
                            '()',
                        );
                    }
                    if (n.left.type === 'ArrayPattern' && method === 'input')
                        return obj('{self.mx=move_x;self.my=move_y;}', '()');
                    const dst = n.left.type === 'MemberExpression' ? member(n.left, true) : expr(n.left);
                    let r = expr(n.right);
                    if (n.operator !== '=') {
                        const a = expr(n.left),
                            t = wide(a, r);
                        r = obj('(' + cast(a, t) + n.operator[0] + cast(r, t) + ')', t);
                    }
                    return obj(
                        '({let value=' + r.x + ';' + dst.x + '=' + cast(obj('value', r.t), dst.t) + ';value})',
                        r.t,
                    );
                }
                default:
                    fail(n);
            }
        }
        function scoped(fn) {
            const prev = locals;
            locals = new Map(prev);
            const s = fn();
            locals = prev;
            return s;
        }
        function stmt(n) {
            switch (n.type) {
                case 'BlockStatement':
                    return scoped(() => '{\n' + n.body.map(stmt).join('\n') + '\n}');
                case 'VariableDeclaration':
                    return n.declarations
                        .map((d) => {
                            const key = d.id.name;
                            const val = d.init ? expr(d.init) : obj('0.0_f64', 'f64');
                            if (val.t === 'slot' && ir.operations.get(d)?.op !== 'bind') fail(d);
                            if (val.t.startsWith('array:')) {
                                locals.set(key, val);
                                return '';
                            }
                            const t = ['ux', 'uy', 'dist'].includes(key) ? 'f64' : val.t;
                            locals.set(key, obj(ident(key), t));
                            return (
                                'let mut ' +
                                ident(key) +
                                ':' +
                                (['slot', 'grid'].includes(t) ? 'i32' : t) +
                                '=' +
                                cast(val, t) +
                                ';'
                            );
                        })
                        .join('\n');
                case 'ExpressionStatement':
                    return expr(n.expression).x + ';';
                case 'IfStatement':
                    return (
                        'if ' +
                        cast(expr(n.test), 'bool') +
                        '{' +
                        stmt(n.consequent) +
                        '}' +
                        (n.alternate ? 'else{' + stmt(n.alternate) + '}' : '')
                    );
                case 'ForStatement':
                    return scoped(() => {
                        let init = stmt(n.init),
                            cond = cast(expr(n.test), 'bool'),
                            upd = expr(n.update).x;
                        let old = label;
                        label = "'body" + loopId++;
                        let result =
                            '{' +
                            init +
                            label +
                            '_loop: while ' +
                            cond +
                            '{' +
                            label +
                            ':{' +
                            stmt(n.body) +
                            '}' +
                            upd +
                            ';}}';
                        label = old;
                        return result;
                    });
                case 'ContinueStatement':
                    return 'break ' + label + ';';
                case 'BreakStatement':
                    return 'break ' + label + '_loop;';
                case 'ReturnStatement':
                    return 'return ' + (n.argument ? cast(expr(n.argument), results[method]) : '') + ';';
                default:
                    fail(n);
            }
        }
        function emit(m) {
            method = m.key.name;
            locals = new Map();
            loopId = 0;
            const args = signatures[method].map((t, i) => {
                const name = m.value.params[i].left?.name || m.value.params[i].name;
                locals.set(name, obj(ident(name), t));
                return 'mut ' + ident(name) + ':' + (['slot', 'grid'].includes(t) ? 'i32' : t);
            });
            if (method === 'input') args.push('move_x:f64', 'move_y:f64');
            if (method === 'pack') locals.set('p', obj('self.buf', 'array:f32'));
            if (Object.hasOwn(unitArgs, method)) args.unshift('unit_slot:i32');
            const exported = ['step', 'pack', 'input'].includes(method);
            return (
                (exported ? '#[no_mangle] extern "C" ' : method === 'near' ? '#[inline(always)] ' : '#[inline] ') +
                'fn ' +
                (method === 'input' ? 'command' : method) +
                '(&mut self,' +
                args.join(',') +
                ')->' +
                (results[method] || '()') +
                stmt(m.value.body)
            );
        }

        for (const m of [...helpers, ...methods]) {
            if (m.static || m.computed || m.value?.async || m.value?.generator) fail(m);
            if (m.type === 'MethodDefinition' && !['unit', 'constructor'].includes(m.key.name)) {
                if (
                    !Object.hasOwn(signatures, m.key.name) ||
                    m.value.params.length !== (m.key.name === 'pack' ? 1 : signatures[m.key.name].length)
                )
                    fail(m);
            }
        }
        const selected = methods.filter((m) => Object.hasOwn(battleArgs, m.key.name));
        if (selected.length !== 12 || new Set(selected.map((m) => m.key.name)).size !== 12)
            throw Error('Incomplete Battle');
        const layout = Object.entries(schema)
            .map(([k, t]) => k + ':' + t)
            .join(',');
        const rust = fs
            .readFileSync(path.join(__dirname, 'runtime.rs.in'), 'utf8')
            .replace('LAYOUT_COLUMNS', layout)
            .replace('METHOD_BODIES', () => [...helpers, ...selected].map(emit).join('\n'));
        return {
            rust,
            ir: ir.summary(),
            store: ir.layout.store,
            insertion: owner.body.start + 1,
            methods: [...helpers, ...selected].map((m) => m.key.name),
            schema,
            grids,
        };
    }
}
module.exports = { SlimeBackend };
