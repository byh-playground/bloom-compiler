'use strict';
const fs = require('node:fs'),
    path = require('node:path');
const { ProgramIR } = require('../ir.cjs');
const storageTypes = { Float32Array: 'f32', Float64Array: 'f64', Uint8Array: 'u8', Int32Array: 'i32' };
const { StaticIR, batches } = require('./static.cjs');
const { walk } = require('../ast.cjs');
const { analyze } = require('./abi.cjs');
const obj = (x, t = 'i32') => ({ x, t });

class WasmBackend {
    constructor(options = {}) {
        this.options = options;
    }
    generate(input) {
        const ir =
            input instanceof ProgramIR || input instanceof StaticIR
                ? input
                : this.options.kernels
                  ? new StaticIR(input, this.options)
                  : new ProgramIR(input);
        const { source } = ir;
        const { owner } = ir.layout;
        const { table, id, abi } = analyze(ir, this.options);
        const fields = [...ir.fields.values()];
        const schema = Object.fromEntries(
            fields.map((f) => [
                f.name,
                f.storage.type !== 'Array' && (f.storage.unknownWrites || f.evidence.updates.size)
                    ? 'f64'
                    : storageTypes[f.storage.type],
            ]),
        );
        if ((!fields.length && !ir.constants) || Object.values(schema).includes(undefined))
            throw Error('Unsupported WASM storage');
        const text = (n) => source.slice(n.start, n.end);
        const fail = (n) => {
            throw Error('Unsupported ' + text(n));
        };
        const ident = (s) => 'js_' + s.replaceAll('$', '_');
        const cast = (v, t) => {
            if (v.t === t) return v.x;
            if (v.t === 'i32' && t === 'usize') return '((' + v.x + ') as usize)';
            if (t === 'bool') {
                if (v.t === 'slot') return '(self.live.get(' + v.x + ' as usize)==Some(&1))';
                if (v.t === 'f64') return 'truth(' + v.x + ')';
                return '(' + v.x + '!=0)';
            }
            if (
                t === 'slot' ||
                t === 'grid' ||
                v.t === '()' ||
                v.t === 'slot' ||
                v.t === 'grid' ||
                v.t === 'stack' ||
                v.t === 'buffer'
            )
                throw Error('Unsupported cast ' + v.t + ' to ' + t);
            return '((' + v.x + ')' + (v.t === 'bool' ? ' as u8' : '') + ' as ' + t + ')';
        };
        const wide = (l, r) => (l.t === r.t ? l.t : 'f64');
        let locals, spec, label, loopId;
        // Slot indices must fit in i32. Keep monotone induction variables
        // in that representation only when the body cannot reassign them.
        const indices = new Set();
        for (const { entry } of table.values())
            walk(entry.node.value.body, (n) => {
                if (
                    n.type !== 'ForStatement' ||
                    n.init?.kind !== 'let' ||
                    n.init.declarations.length !== 1 ||
                    n.update?.operator !== '++'
                )
                    return;
                const d = n.init.declarations[0],
                    key = d.id.name;
                if (
                    !key ||
                    d.init?.value !== 0 ||
                    n.test?.operator !== '<' ||
                    n.test.left.name !== key ||
                    n.update.argument.name !== key
                )
                    return;
                let safe = true;
                for (const part of [n.body, n.test])
                    walk(part, (v) => {
                        if (
                            (v.type === 'AssignmentExpression' && v.left.name === key) ||
                            (v.type === 'UpdateExpression' && v.argument.name === key)
                        )
                            safe = false;
                    });
                if (safe) indices.add(d);
            });
        function member(n, write = false) {
            const key = n.property.name,
                root = text(n.object);
            if (n.computed) {
                const a = expr(n.object),
                    index = expr(n.property);

                if (a.t !== 'grid') fail(n);
                const vec = 'self.grid[' + a.x + ' as usize]';
                return obj('(*' + vec + '.get(' + cast(index, 'i32') + ' as usize).unwrap_or(&f64::NAN))', 'f64');
            }
            if (root === 'this' && !spec.entry.entity) {
                if (ir.constants?.has(key)) return obj(ir.constants.get(key) + '_f64', 'f64');
                if (abi.arrays.includes(key)) return obj(abi.arrays.indexOf(key) + '_i32', 'grid');
                if (abi.stacks.includes(key)) return obj(abi.stacks.indexOf(key) + '_usize', 'stack');
                if (!Object.hasOwn(abi.state, key)) fail(n);
                return obj('self.state_' + key, abi.state[key]);
            }
            const slot = root === 'this' ? obj('unit_slot', 'slot') : expr(n.object);
            if (key === 'length' && ['stack', 'grid'].includes(slot.t))
                return obj(
                    '(self.' + (slot.t === 'grid' ? 'grid' : 'stacks') + '[' + slot.x + ' as usize].len() as f64)',
                    'f64',
                );
            if (slot.t !== 'slot') fail(n);
            const getter = table.get(id(true, key));
            if (getter?.entry.node.kind === 'get') return obj('self.' + getter.key + '(' + slot.x + ')', getter.result);
            if (ir.operations.get(n)?.field !== key || !Object.hasOwn(schema, key)) fail(n);
            const ref = obj('self.c.col_' + key + '[' + slot.x + ' as usize]', schema[key]);
            if (write) return ref;
            const value = cast(ref, 'f64');
            return obj(n.optional ? '(if ' + cast(slot, 'bool') + '{' + value + '}else{f64::NAN})' : value, 'f64');
        }
        function call(n) {
            if (n.callee.type !== 'MemberExpression' || n.callee.computed) fail(n);
            const name = n.callee.property.name,
                root = text(n.callee.object),
                args = n.arguments.map(expr);
            if (ir.operations.get(n)?.op === 'lookup' && args.length === 1) return obj(cast(args[0], 'i32'), 'slot');
            if (root === 'Math') {
                if (args.length !== (['min', 'max'].includes(name) ? 2 : 1)) fail(n);
                if (name === 'fround') return obj('(' + cast(args[0], 'f32') + ' as f64)', 'f64');
                let a = cast(args[0], 'f64');
                if (['cos', 'sin'].includes(name)) return obj('(unsafe{' + name + '(' + a + ')})', 'f64');
                if (!['sqrt', 'min', 'max', 'floor', 'ceil', 'abs'].includes(name)) fail(n);
                return obj('(' + a + ').' + name + '(' + (args[1] ? cast(args[1], 'f64') : '') + ')', 'f64');
            }
            const receiver =
                root === 'this' ? (spec.entry.entity ? obj('unit_slot', 'slot') : null) : expr(n.callee.object);
            if (receiver?.t === 'stack') {
                if (name === 'pop' && !args.length)
                    return obj('(self.stacks[' + receiver.x + '].pop().unwrap() as f64)', 'f64');
                if (name === 'push' && args.length === 1)
                    return obj('self.push(' + receiver.x + ',' + cast(args[0], 'i32') + ')', '()');
                fail(n);
            }
            if (receiver?.t === 'grid' && name === 'fill' && args.length === 1)
                return obj('self.grid[' + receiver.x + ' as usize].fill(' + cast(args[0], 'f64') + ')', '()');
            if (receiver && receiver.t !== 'slot') fail(n);
            const target = table.get(id(Boolean(receiver), name));
            if (!target || target.output || args.length > target.params.length) fail(n);
            while (args.length < target.params.length) {
                const d = target.entry.node.value.params[args.length].right;
                if (!d) fail(n);
                args.push(expr(d));
            }
            const list = args.map((a, i) => cast(a, target.signature[i]));
            if (receiver) list.unshift(receiver.x);
            return obj('self.' + target.key + '(' + list.join(',') + ')', target.result);
        }
        function expr(n) {
            switch (n.type) {
                case 'ChainExpression':
                    return expr(n.expression);
                case 'Identifier':
                    return locals.get(n.name) || fail(n);
                case 'Literal':
                    if (typeof n.value === 'boolean') return obj(n.raw, 'bool');
                    if (typeof n.value !== 'number' || !Number.isFinite(n.value)) fail(n);
                    return obj(n.value + '_f64', 'f64');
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
                    if (!['&&', '||'].includes(n.operator)) fail(n);
                    return obj(
                        '(' + cast(expr(n.left), 'bool') + n.operator + cast(expr(n.right), 'bool') + ')',
                        'bool',
                    );
                case 'BinaryExpression': {
                    let a = expr(n.left),
                        b = expr(n.right),
                        op = n.operator.replace('===', '==').replace('!==', '!=');
                    if (op === '**' && n.right.value === 2) return obj('sq(' + cast(a, 'f64') + ')', 'f64');
                    if (!['&', '|', '+', '-', '*', '/', '%', '==', '!=', '<', '>', '<=', '>='].includes(op)) fail(n);
                    const t = ['&', '|'].includes(op) ? 'i32' : ['==', '!='].includes(op) ? wide(a, b) : 'f64';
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
                    if (n.prefix || n.argument.computed) fail(n);
                    const dst = n.argument.type === 'MemberExpression' ? member(n.argument, true) : expr(n.argument);
                    return obj(
                        '({let prev=' +
                            dst.x +
                            ';' +
                            dst.x +
                            n.operator[0] +
                            (dst.t === 'f64' ? '=1.0;' : '=1;') +
                            'prev as f64})',
                        'f64',
                    );
                }
                case 'AssignmentExpression': {
                    const op = ir.operations.get(n);
                    if (op?.op === 'create' || op?.op === 'erase') {
                        const slot = cast(expr(op.index), 'usize');
                        if (op.op === 'erase') return obj('{self.live[' + slot + ']=0;}', '()');
                        return obj(
                            '{self.live[' +
                                slot +
                                ']=1;' +
                                fields
                                    .map(
                                        (f) =>
                                            'self.c.col_' +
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
                    if (!['=', '+=', '-=', '*=', '/=', '%='].includes(n.operator)) fail(n);
                    if (n.left.computed) {
                        if (n.operator !== '=') fail(n);
                        const arr = expr(n.left.object);
                        if (!['grid', 'buffer'].includes(arr.t)) fail(n);
                        const index = cast(expr(n.left.property), 'usize'),
                            rhs = expr(n.right);
                        const dst = arr.t === 'grid' ? 'self.grid[' + arr.x + ' as usize]' : 'self.buf';
                        return obj(
                            '({let idx=' +
                                index +
                                ';let v=' +
                                rhs.x +
                                ';' +
                                dst +
                                '[idx]=' +
                                cast(obj('v', rhs.t), arr.t === 'grid' ? 'f64' : 'f32') +
                                ';v})',
                            rhs.t,
                        );
                    }
                    const dst = n.left.type === 'MemberExpression' ? member(n.left, true) : expr(n.left);
                    let r = expr(n.right);
                    if (n.operator !== '=') {
                        const a = expr(n.left),
                            t = 'f64';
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
                            if (!key || !/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(key)) fail(d);
                            const val = d.init ? expr(d.init) : obj('0.0_f64', 'f64');
                            if (val.t === 'slot' && ir.operations.get(d)?.op !== 'bind') fail(d);
                            if (val.t === 'buffer') {
                                locals.set(key, val);
                                return '';
                            }
                            const t = indices.has(d) ? 'i32' : val.t === 'i32' ? 'f64' : val.t;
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
                    return 'return ' + (n.argument ? cast(expr(n.argument), spec.result) : '') + ';';
                default:
                    fail(n);
            }
        }
        function emit(entry) {
            spec = entry;
            locals = new Map();
            loopId = 0;
            label = undefined;
            const args = [];
            if (entry.entry.entity) args.push('unit_slot:i32');
            entry.params.forEach((k, i) => {
                const t = entry.signature[i];
                if (t === 'buffer') {
                    locals.set(k, obj('self.buf', t));
                    return;
                }
                locals.set(k, obj(ident(k), t));
                args.push('mut ' + ident(k) + ':' + (['slot', 'grid'].includes(t) ? 'i32' : t));
            });
            const exported = abi.exports.some((s) => s.key === entry.key);
            return (
                (exported ? '#[no_mangle] extern "C" ' : '#[inline(always)] ') +
                'fn ' +
                entry.key +
                '(&mut self,' +
                args.join(',') +
                ')->' +
                entry.result +
                stmt(entry.entry.node.value.body)
            );
        }
        const layout = Object.entries(schema)
            .map(([k, t]) => 'col_' + k + ':' + t)
            .join(',');
        const states = Object.entries(abi.state);
        const rust = fs
            .readFileSync(path.join(__dirname, 'runtime.rs.in'), 'utf8')
            .replace('LAYOUT_COLUMNS', layout)
            .replace('STATE_FIELDS', states.map(([k, t]) => 'state_' + k + ':' + t + ',').join(''))
            .replace('STATE_INIT', states.map(([k]) => 'state_' + k + ':Default::default(),').join(''))
            .replace(
                'STATE_ACCESS',
                states
                    .map(
                        ([k, t], i) =>
                            '#[no_mangle] extern "C" fn get_' +
                            i +
                            '(&self)->' +
                            t +
                            '{ self.state_' +
                            k +
                            ' } #[no_mangle] extern "C" fn set_' +
                            i +
                            '(&mut self,v:' +
                            t +
                            '){self.state_' +
                            k +
                            '=v}',
                    )
                    .join('\n'),
            )
            .replace(
                'METHOD_BODIES',
                () => [...table.values()].map(emit).join('\n') + (ir.constants ? batches(table) : ''),
            );
        return {
            rust,
            ir: ir.summary(),
            store: ir.layout.store,
            owner: owner.id.name,
            insertion: owner.body.start + 1,
            methods: [...table.values()].map((e) => e.entry.name),
            schema,
            abi,
        };
    }
}
module.exports = { WasmBackend };
