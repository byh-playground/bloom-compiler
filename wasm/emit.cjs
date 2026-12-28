'use strict';
const fs = require('node:fs'),
    path = require('node:path');
const { ProgramIR } = require('../ir.cjs');
const storageTypes = { Float32Array: 'f32', Float64Array: 'f64', Uint8Array: 'u8', Int32Array: 'i32' };
const { StaticIR, batches } = require('./static.cjs');
const { walk } = require('../ast.cjs');
const { specialize, indexPlan } = require('./specialize.cjs');
const { windowPlan, renderWindow } = require('./window.cjs');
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
                : require('../scope.cjs').directives(input)?.isStatic
                  ? new StaticIR(input, this.options)
                  : new ProgramIR(input);
        const { source } = ir;
        if (ir.scope.numericFallback) throw Error('Unsupported unstable numeric intrinsic');
        const { owner } = ir.layout;
        const options = require('../contracts.cjs').resolve(ir, this.options);
        const inferred = (ir.arrays ?? []).map((a) => a.name).filter((k) => !options.stacks?.includes(k));
        const arrays = [...new Set([...(options.arrays ?? []), ...inferred])];
        const views = arrays.length > 0 && (inferred.length > 0 || !options.indexArrays);
        const { table, id, abi } = analyze(ir, { ...options, arrays });
        if (views) abi.views = true;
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
        const { bytes, tombstones, counters, lifetime, precision } = specialize(ir, schema, {
            ...options,
            entryPoints: options.entryPoints ?? ir.scope.names,
        });
        const { fixed, gridType, reverse, zeroExit, links, linkReads, ranges, indexOps, limits } = indexPlan(
            ir,
            table,
            abi,
            schema,
            views ? { ...options, indexArrays: false } : options,
            precision,
            lifetime,
        );
        let windows = 0;
        const prefetched = new Map(),
            enableWindows = lifetime && options.windows !== false;
        const narrow = new Set();
        let possible, integralReturn;
        const infer = precision && gridType === 'i32' && options.indexFlow !== false;
        // Follow the declared index contract only into pure address expressions
        // stored directly in an integer field and used for computed indexing.
        const addresses = new Set();
        if (infer)
            for (const { entry } of table.values())
                walk(entry.node.value.body, (block) => {
                    if (block.type !== 'BlockStatement') return;
                    block.body.forEach((decl, i) => {
                        if (!['let', 'const'].includes(decl.kind)) return;
                        const store = block.body[i + 1]?.expression;
                        if (
                            store?.operator !== '=' ||
                            store.right.type !== 'Identifier' ||
                            schema[ir.operations.get(store.left)?.field] !== 'i32'
                        )
                            return;
                        const d = decl.declarations.find((v) => v.id.name === store.right.name);
                        if (!d?.init || d.init.type !== 'BinaryExpression') return;
                        let indexed = false,
                            safe = true;
                        walk(block, (v, p) => {
                            if (v.type !== 'Identifier' || v.name !== d.id.name || v === d.id || v === store.right)
                                return;
                            if (p.type === 'MemberExpression' && p.computed && p.property === v) indexed = true;
                            else safe = false;
                        });
                        if (indexed && safe) addresses.add(d);
                    });
                });
        function address(n) {
            if (n.type !== 'BinaryExpression' || !['+', '-', '*'].includes(n.operator)) {
                const leaf = expr(n);
                return leaf.t === 'i32' ? leaf : null;
            }
            const a = address(n.left),
                b = address(n.right);
            if (a && b) return obj('(' + a.x + n.operator + b.x + ')');
        }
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
        let locals, spec, label, loopId, mutated;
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
        if (infer)
            for (const { entry } of table.values()) require('./indices.cjs').guardedHeads(entry, indices, linkReads);
        function member(n, write = false, boundSlot) {
            const key = n.property.name,
                root = text(n.object);
            if (n.computed) {
                const a = expr(n.object),
                    index = expr(n.property);

                if (a.t !== 'grid') fail(n);
                const vec = 'self.grid[' + a.x + ' as usize]';
                const offset = index.t === 'f64' ? 'grid_index(' + index.x + ')' : cast(index, 'i32') + ' as usize';
                if (views) {
                    const id = a.x + ' as usize';
                    return obj('self.read_view(' + id + ',' + offset + ')', 'f64');
                }
                const item = vec + '.get(' + offset + ')';
                if (gridType === 'i32') {
                    const p = spec.entry.parents.get(n);
                    if (
                        infer &&
                        p?.operator === '=' &&
                        p.right === n &&
                        p.left.computed &&
                        spec.entry.parents.get(p)?.type === 'ExpressionStatement' &&
                        expr(p.left.object).t === 'grid'
                    )
                        return obj('(*' + item + '.unwrap_or(&0))');
                    if (linkReads.has(n)) return obj('(*' + item + '.unwrap_or(&-1))', 'i32');
                    return { x: '(' + item + '.map_or(f64::NAN,|v| *v as f64))', t: 'f64', checked: item };
                }
                return obj('(*' + item + '.unwrap_or(&f64::NAN))', 'f64');
            }
            if (root === 'this' && !spec.entry.entity) {
                if (ir.constants?.has(key)) return obj(ir.constants.get(key) + '_f64', 'f64');
                if (abi.arrays.includes(key)) return obj(abi.arrays.indexOf(key) + '_i32', 'grid');
                if (abi.stacks.includes(key)) return obj(abi.stacks.indexOf(key) + '_usize', 'stack');
                if (!Object.hasOwn(abi.state, key)) fail(n);
                return obj('self.state_' + key, abi.state[key]);
            }
            const slot = boundSlot ?? (root === 'this' ? obj('unit_slot', 'slot') : expr(n.object));
            if (views && key === 'length' && slot.t === 'grid')
                return obj('(self.views[' + slot.x + ' as usize].len as f64)', 'f64');
            if (key === 'length' && ['stack', 'grid'].includes(slot.t))
                return obj(
                    '(self.' + (slot.t === 'grid' ? 'grid' : 'stacks') + '[' + slot.x + ' as usize].len() as f64)',
                    'f64',
                );
            if (slot.t !== 'slot') fail(n);
            const getter = table.get(id(true, key));
            if (getter?.entry.node.kind === 'get') {
                if (write) fail(n);
                if (!n.optional) return obj('self.' + getter.key + '(' + slot.x + ')', getter.result);
                if (getter.result !== 'f64') fail(n);
                return obj(
                    '({let row=' +
                        slot.x +
                        ';if self.live.get(row as usize)==Some(&1){self.' +
                        getter.key +
                        '(row)}else{f64::NAN}})',
                    'f64',
                );
            }
            if (ir.operations.get(n)?.field !== key || !Object.hasOwn(schema, key)) fail(n);
            const ref = obj('self.c.col_' + key + '[' + slot.x + ' as usize]', schema[key]);
            if (write) return ref;
            if (n.optional && tombstones.includes(key) && schema[key] === 'u8') {
                const parents = spec.entry.parents;
                const chain = parents.get(n);
                const p = parents.get(chain);
                // Missing and zero agree in truth tests and comparisons to nonzero constants.
                if (
                    zeroExit.has(n) ||
                    (p?.type === 'UnaryExpression' && p.operator === '!') ||
                    (p?.type === 'IfStatement' && p.test === chain) ||
                    (p?.type === 'BinaryExpression' &&
                        p.left === chain &&
                        ['===', '!==', '>'].includes(p.operator) &&
                        p.right.value > 0)
                ) {
                    return obj('(*self.c.col_' + key + '.get(' + slot.x + ' as usize).unwrap_or(&0) as i32)', 'i32');
                }
            }
            if (n.optional && schema[key] === 'f64' && tombstones.includes(key))
                return obj('(*self.c.col_' + key + '.get(' + slot.x + ' as usize).unwrap_or(&f64::NAN))', 'f64');
            if (precision && !n.optional && ['u8', 'i32'].includes(schema[key])) return obj(cast(ref, 'i32'), 'i32');
            const value = cast(ref, 'f64');
            if (n.optional)
                return obj(
                    '({let row=' +
                        slot.x +
                        ';if self.live.get(row as usize)==Some(&1){self.c.col_' +
                        key +
                        '[row as usize] as f64}else{f64::NAN}})',
                    'f64',
                );
            return obj(value, 'f64');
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
                const a = cast(args[0], 'f64');
                if (['min', 'max'].includes(name))
                    return obj('js_' + name + '(' + a + ',' + cast(args[1], 'f64') + ')', 'f64');
                if (['cos', 'sin'].includes(name)) return obj('(unsafe{' + name + '(' + a + ')})', 'f64');
                if (!['sqrt', 'floor', 'ceil', 'abs'].includes(name)) fail(n);
                return obj('(' + a + ').' + name + '()', 'f64');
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
                return views
                    ? obj('self.fill_view(' + receiver.x + ' as usize,' + cast(args[0], 'f64') + ')', '()')
                    : obj('self.grid[' + receiver.x + ' as usize].fill(' + cast(args[0], gridType) + ')', '()');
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
        // Capture the JS reference before the RHS. Even a plain assignment
        // can change the index before the store (e.g. pool.at(i).x = i++).
        function target(node) {
            if (node.type !== 'MemberExpression') return { dst: expr(node), prefix: '' };
            if (node.object.type === 'CallExpression' && ir.operations.get(node.object)?.op === 'lookup') {
                const row = expr(node.object);
                return { dst: member(node, true, obj('saved_row', 'slot')), prefix: 'let saved_row=' + row.x + ';' };
            }
            return { dst: member(node, true), prefix: '' };
        }
        function expr(n) {
            if (prefetched.has(n)) return prefetched.get(n);
            switch (n.type) {
                case 'ChainExpression':
                    return expr(n.expression);
                case 'Identifier':
                    return locals.get(n.name) || fail(n);
                case 'Literal':
                    if (typeof n.value === 'boolean') return obj(n.raw, 'bool');
                    if (typeof n.value !== 'number' || !Number.isFinite(n.value)) fail(n);
                    if (precision && Number.isInteger(n.value) && n.value <= 2147483647) return obj(n.value + '_i32');
                    return obj(n.value + '_f64', 'f64');
                case 'MemberExpression':
                    return member(n);
                case 'CallExpression':
                    return call(n);
                case 'UnaryExpression': {
                    const v = expr(n.argument);
                    if (n.operator === '!') return obj('(!' + cast(v, 'bool') + ')', 'bool');
                    if (
                        infer &&
                        n.operator === '-' &&
                        n.argument.type === 'Literal' &&
                        v.t === 'i32' &&
                        n.argument.value > 0
                    )
                        return obj('(-' + v.x + ')');
                    if (n.operator === '-') return obj('(-' + cast(v, 'f64') + ')', 'f64');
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
                    // Strict equality never coerces booleans. Evaluate both
                    // operands in order even when their types decide the answer.
                    if (
                        ['===', '!=='].includes(n.operator) &&
                        (a.t === 'bool') !== (b.t === 'bool') &&
                        ['i32', 'f64'].includes(a.t === 'bool' ? b.t : a.t)
                    )
                        return obj('({let _=' + a.x + ';let _=' + b.x + ';' + (n.operator === '!==') + '})', 'bool');
                    // A missing element cannot equal any integer, including -1.
                    // Keep the checked read and avoid widening to f64 for literal comparisons.
                    if (
                        infer &&
                        a.checked &&
                        b.t === 'i32' &&
                        ['==', '!='].includes(op) &&
                        (n.right.type === 'Literal' ||
                            (n.right.operator === '-' && n.right.argument?.type === 'Literal'))
                    )
                        return obj('(' + a.checked + op + 'Some(&' + b.x + '))', 'bool');
                    if (views && a.t === 'grid' && b.t === 'grid' && ['==', '!='].includes(op))
                        return obj(
                            '(self.views[' +
                                a.x +
                                ' as usize].identity' +
                                op +
                                'self.views[' +
                                b.x +
                                ' as usize].identity)',
                            'bool',
                        );
                    if (op === '**' && n.right.value === 2) return obj('sq(' + cast(a, 'f64') + ')', 'f64');
                    if (!['&', '|', '+', '-', '*', '/', '%', '==', '!=', '<', '>', '<=', '>='].includes(op)) fail(n);

                    // JS bitwise operators consume the low 32 bits. A sum or
                    // difference of two signed i32 values is exact in Number.
                    const parent = spec.entry.parents?.get(n);
                    if (
                        precision &&
                        a.t === 'i32' &&
                        b.t === 'i32' &&
                        ['+', '-'].includes(op) &&
                        ['&', '|'].includes(parent?.operator)
                    ) {
                        return obj('(' + a.x + ').wrapping_' + (op === '+' ? 'add' : 'sub') + '(' + b.x + ')', 'i32');
                    }
                    if (op === '&' || op === '|') {
                        const int = (v) => (v.t === 'f64' ? 'to_int32(' + v.x + ')' : cast(v, 'i32'));
                        return obj('(' + int(a) + op + int(b) + ')', 'i32');
                    }
                    const t =
                        indexOps.has(n) ||
                        (precision && a.t === 'i32' && b.t === 'i32' && ['<', '>', '<=', '>='].includes(op))
                            ? 'i32'
                            : ['==', '!='].includes(op)
                              ? wide(a, b)
                              : 'f64';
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
                    const { dst, prefix } = target(n.argument);
                    possible.delete(dst);
                    return obj(
                        '({' +
                            prefix +
                            'let prev=' +
                            dst.x +
                            ';' +
                            dst.x +
                            n.operator[0] +
                            (dst.t === 'f64' ? '=1.0;' : '=1;') +
                            ((precision || lifetime) && dst.t === 'i32' ? 'prev})' : 'prev as f64})'),
                        (precision || lifetime) && dst.t === 'i32' ? 'i32' : 'f64',
                    );
                }
                case 'AssignmentExpression': {
                    const op = ir.operations.get(n);
                    if (op?.op === 'create' || op?.op === 'erase') {
                        const slot = cast(expr(op.index), 'usize');
                        if (op.op === 'erase' && !tombstones.length) return obj('{self.live[' + slot + ']=0;}', '()');
                        if (op.op === 'erase')
                            return obj(
                                '{let row=' +
                                    slot +
                                    ';self.live[row]=0;' +
                                    tombstones
                                        .map(
                                            (k) =>
                                                'self.c.col_' +
                                                k +
                                                '[row]=' +
                                                (schema[k] === 'u8' ? '0' : 'f64::NAN') +
                                                ';',
                                        )
                                        .join('') +
                                    '}',
                                '()',
                            );
                        return obj(
                            '{let row=' +
                                slot +
                                ';self.live[row]=1;' +
                                fields
                                    .map(
                                        (f) =>
                                            'self.c.col_' +
                                            f.name +
                                            '[row]=' +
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
                        const arr = expr(n.left.object);
                        if (views && arr.t === 'grid') {
                            const index = cast(expr(n.left.property), 'f64'),
                                rhs = expr(n.right);
                            const value =
                                n.operator === '='
                                    ? rhs.x
                                    : '(self.read_view(view_id,idx)' + n.operator[0] + cast(rhs, 'f64') + ')';
                            const t = n.operator === '=' ? rhs.t : 'f64';
                            return obj(
                                '({let view_id=' +
                                    arr.x +
                                    ' as usize;let idx=grid_index(' +
                                    index +
                                    ');let v=' +
                                    value +
                                    ';self.write_view(view_id,idx,' +
                                    cast(obj('v', t), 'f64') +
                                    ');v})',
                                t,
                            );
                        }
                        if (n.operator !== '=') fail(n);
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
                                cast(obj('v', rhs.t), arr.t === 'grid' ? gridType : 'f32') +
                                ';v})',
                            rhs.t,
                        );
                    }
                    const { dst, prefix } = target(n.left);
                    let r = expr(n.right);
                    if (n.operator !== '=') {
                        const a = dst,
                            t = indexOps.has(n) ? 'i32' : 'f64';
                        r = obj('(' + cast(a, t) + n.operator[0] + cast(r, t) + ')', t);
                    }
                    if (r.t !== 'i32' || n.operator !== '=') possible.delete(dst);
                    return obj(
                        '({' +
                            prefix +
                            'let value=' +
                            r.x +
                            ';' +
                            dst.x +
                            '=' +
                            cast(obj('value', r.t), dst.t) +
                            ';value})',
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
                            const val = d.init
                                ? (addresses.has(d) && !mutated.has(key) && address(d.init)) || expr(d.init)
                                : obj('0.0_f64', 'f64');
                            if (val.t === 'slot' && ir.operations.get(d)?.op !== 'bind') fail(d);
                            if (val.t === 'buffer') {
                                locals.set(key, val);
                                return '';
                            }
                            const stable = precision && val.t === 'i32' && !mutated.has(key);
                            const t =
                                narrow.has(d) ||
                                limits.has(d) ||
                                stable ||
                                reverse.has(d) ||
                                (zeroExit.has(d.init?.expression) && val.t === 'i32') ||
                                indices.has(d) ||
                                ranges.has(d) ||
                                links.has(d) ||
                                counters.has(d)
                                    ? 'i32'
                                    : val.t === 'i32'
                                      ? 'f64'
                                      : val.t;
                            locals.set(key, obj(ident(key), t));
                            if (infer && t === 'f64' && val.t === 'i32') possible.set(locals.get(key), d);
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
                        const plan = enableWindows && windowPlan(n, ir, ranges, links, locals);
                        if (plan) {
                            windows++;
                            prefetched.set(plan.head, obj('head', 'i32'));
                            const inner = stmt(n.body.body);
                            prefetched.delete(plan.head);
                            result = renderWindow(plan, inner, result);
                        }
                        return result;
                    });
                case 'ContinueStatement':
                    return 'break ' + label + ';';
                case 'BreakStatement':
                    return 'break ' + label + '_loop;';
                case 'ReturnStatement': {
                    const boundary = views && spec.result === 'f64' && abi.exports.some((e) => e.key === spec.key);
                    if (boundary && n.argument?.computed && n.argument.type === 'MemberExpression') {
                        const arr = expr(n.argument.object);
                        if (arr.t === 'grid')
                            return (
                                '{let id=' +
                                arr.x +
                                ' as usize;let i=grid_index(' +
                                cast(expr(n.argument.property), 'f64') +
                                ');self.missing=i>=self.views[id].len;return self.read_view(id,i);}'
                            );
                    }
                    const value = n.argument && expr(n.argument);
                    if ((value?.t === 'bool') !== (spec.result === 'bool')) fail(n);
                    if (boundary) return '{let answer=' + cast(value, 'f64') + ';self.missing=false;return answer;}';
                    if (value?.t !== 'i32') integralReturn = false;
                    return 'return ' + (value ? cast(value, spec.result) : '') + ';';
                }
                default:
                    fail(n);
            }
        }
        function emit(entry) {
            possible = new Map();
            integralReturn = true;
            spec = entry;
            mutated = new Set();
            walk(entry.entry.node.value.body, (v) => {
                if (v.type === 'AssignmentExpression') mutated.add(v.left.name);
                if (v.type === 'UpdateExpression') mutated.add(v.argument.name);
            });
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
        // A local becomes integral only after all writes have proved integral.
        // Repeat to propagate through non-exported return values. Early exit
        // simply leaves the remaining values at their original precision.
        if (infer)
            for (let round = 0; round < 5; round++) {
                const before = narrow.size;
                let changed = false;
                for (const target of table.values()) {
                    emit(target);
                    for (const d of possible.values()) narrow.add(d);
                    if (
                        integralReturn &&
                        target.result === 'f64' &&
                        !abi.exports.some((s) => s.key === target.key) &&
                        target.entry.node.value.body.body.at(-1)?.type === 'ReturnStatement'
                    ) {
                        target.result = 'i32';
                        changed = true;
                    }
                }
                windows = 0;
                if (!changed && before === narrow.size) break;
            }
        const layout = Object.entries(schema)
            .map(([k, t]) => 'col_' + k + ':' + t)
            .join(',');
        const states = Object.entries(abi.state);
        const rust = fs
            .readFileSync(path.join(__dirname, 'runtime.rs.in'), 'utf8')
            .replace('LAYOUT_COLUMNS', layout)
            .replace(
                'GRID_FIELDS',
                views
                    ? 'views:Vec<View>,storage:Vec<Vec<u8>>,missing:bool'
                    : fixed
                      ? 'grid:[Vec<' + gridType + '>;' + abi.arrays.length + '],used:usize'
                      : 'grid:Vec<Vec<' + gridType + '>>',
            )
            .replace(
                'ARRAY_METHODS',
                views
                    ? ''
                    : '#[no_mangle] extern "C" fn add_array(&mut self,len:usize)->usize {let mut a=GRID_ALLOC;let p=a.as_mut_ptr() as usize;GRID_PUSH;p}',
            )
            .replace(
                'GRID_INIT',
                views
                    ? 'views:vec![],storage:vec![],missing:false'
                    : fixed
                      ? 'grid:std::array::from_fn(|_|vec![]),used:0'
                      : 'grid:vec![]',
            )
            .replace('GRID_PUSH', fixed ? 'self.grid[self.used]=a;self.used+=1' : 'self.grid.push(a)')
            .replace('GRID_ALLOC', 'vec![0' + gridType + ';len]')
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
            rust: views ? rust + fs.readFileSync(path.join(__dirname, 'views.rs.in'), 'utf8') : rust,
            ir: ir.summary(),
            store: ir.layout.store,
            owner: owner.id.name,
            insertion: owner.body.start + 1,
            methods: [...table.values()].map((e) => e.entry.name),
            schema,
            passes: {
                precision,
                lifetime,
                fixed,
                bytes,
                tombstones,
                cursors: counters.size,
                gridType: views ? 'views' : gridType,
                links: links.size,
                windows,
                indexFlow: narrow.size,
                affine: ranges.size,
                reverse: reverse.size,
            },
            abi,
        };
    }
}
module.exports = { WasmBackend };
