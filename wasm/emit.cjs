'use strict';
const fs = require('node:fs'),
    path = require('node:path');
const { ProgramIR } = require('../ir.cjs');
const { formats: storageTypes } = require('../formats.cjs');
const { StaticIR, batches } = require('./static.cjs');
const { walk } = require('../ast.cjs');
const { specialize, indexPlan } = require('./specialize.cjs');
const { windowPlan, renderWindow } = require('./window.cjs');
const { compatible, JoinStorage, plan, array, span, owned, typed, helpers, diagnostic } = require('./arrays.cjs');
const { byteDispatch, checkedLocal, cursor, changedInBlock, versionLoop } = require('./address.cjs');
const { analyze } = require('./abi.cjs');
const obj = (x, t = 'i32') => ({ x, t });

class WasmBackend {
    #flags;
    constructor(options = {}) {
        this.#flags = Object.freeze(require('../contracts.cjs').flags(options));
    }
    generate(input) {
        const ir =
            input instanceof ProgramIR || input instanceof StaticIR
                ? input
                : require('../scope.cjs').directives(input)?.isStatic
                  ? new StaticIR(input)
                  : new ProgramIR(input);
        const joined = new Set();
        for (;;) {
            try {
                return this.#emit(ir, joined);
            } catch (e) {
                if (!(e instanceof JoinStorage) || e.keys.every((k) => joined.has(k))) throw e;
                for (const key of e.keys) joined.add(key);
            }
        }
    }
    #emit(ir, joined) {
        const { source } = ir;
        if (ir.scope.numericFallback) throw Error('Unsupported unstable numeric intrinsic');
        const { owner } = ir.layout;
        const options = {
            ...this.#flags,
            ...require('../contracts.cjs').resolve(ir),
        };
        const inferred = (ir.arrays ?? []).map((a) => a.name).filter((k) => !options.stacks?.includes(k));
        const arrays = [...new Set([...(options.arrays ?? []), ...inferred])];

        const { table, id, abi } = analyze(ir, { ...options, arrays });
        const { refs, typeOf } = plan(ir, abi, table, id, joined);
        const hasSpans = abi.spans.length > 0;
        const banks = Object.entries(abi.banks);
        // Only scalar exports can observe the distinction between undefined and NaN.
        abi.missing = !!arrays.length && abi.exports.some((e) => e.result === 'f64' && !e.output);

        const denseRead = (entry, n) => typeOf(entry, n.object) === 'grid';
        const fields = [...ir.fields.values()];
        const schema = Object.fromEntries(
            fields.map((f) => [
                f.name,
                ir.scope.contracts.fieldTypes?.[f.name] ??
                    (f.storage.type !== 'Array' && (f.storage.unknownWrites || f.evidence.updates.size)
                        ? 'f64'
                        : storageTypes[f.storage.type]),
            ]),
        );
        if ((!fields.length && !ir.constants) || Object.values(schema).includes(undefined))
            throw Error('Unsupported WASM storage');
        const { bytes, tombstones, counters, lifetime, precision } = specialize(ir, schema, options);
        const { fixed, gridType, reverse, zeroExit, links, linkReads, ranges, indexOps, limits } = indexPlan(
            ir,
            table,
            abi,
            schema,
            { ...options, denseRead },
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
            if (t === 'u8' && v.t === 'f64') return '(to_int32(' + v.x + ') as u8)';
            if (v.t === 'i32' && t === 'usize') return '((' + v.x + ') as usize)';
            if (t === 'bool') {
                if (array(v.t)) return '({let _=' + v.x + ';true})';
                if (v.t === 'slot') return '(self.live.get(' + v.x + ' as usize)==Some(&1))';
                if (v.t === 'f64') return 'truth(' + v.x + ')';
                return '(' + v.x + '!=0)';
            }
            if (
                t === 'slot' ||
                array(t) ||
                v.t === '()' ||
                v.t === 'slot' ||
                array(v.t) ||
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

                if (!array(a.t)) diagnostic(ir, n, 'unresolved element type');
                const vec = 'self.grid[' + a.x + ' as usize]';
                const offset =
                    index.offset ??
                    (index.t === 'f64' ? 'grid_index(' + index.x + ')' : cast(index, 'i32') + ' as usize');
                if (typed(a.t)) {
                    const id = a.x + ' as usize';
                    const read = obj('self.load_' + a.t + '(' + id + ',' + offset + ')', 'f64');
                    if (a.t === 'own_u16' || a.t === 'own_u8')
                        read.smallRead = 'self.' + a.t + '[' + id + '].get(' + offset + ').map(|v| *v as i64)';
                    return read;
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
                    return {
                        x: '(' + item + '.map_or(f64::NAN,|v| *v as f64))',
                        t: 'f64',
                        checked: item,
                        present: n.object.type === 'Identifier' ? index.present : undefined,
                    };
                }
                return obj('(*' + item + '.unwrap_or(&f64::NAN))', 'f64');
            }
            if (root === 'this' && !spec.entry.entity) {
                if (ir.constants?.has(key)) return obj(ir.constants.get(key) + '_f64', 'f64');
                if (refs.has(key)) {
                    if (write) diagnostic(ir, n, 'cannot replace bound storage');
                    return refs.get(key);
                }
                if (abi.stacks.includes(key)) return obj(abi.stacks.indexOf(key) + '_usize', 'stack');
                if (!Object.hasOwn(abi.state, key)) fail(n);
                return obj('self.state_' + key, abi.state[key]);
            }
            const slot = boundSlot ?? (root === 'this' ? obj('unit_slot', 'slot') : expr(n.object));
            if (key === 'length' && owned(slot.t))
                return obj('(self.' + slot.t + '[' + slot.x + ' as usize].len() as f64)', 'f64');
            if (key === 'length' && span(slot.t)) return obj('(self.spans[' + slot.x + ' as usize].len as f64)', 'f64');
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
                    return {
                        ...obj('(*self.c.col_' + key + '.get(' + slot.x + ' as usize).unwrap_or(&0) as i32)', 'i32'),
                        byte: true,
                    };
                }
            }
            if (n.optional && schema[key] === 'f64' && tombstones.includes(key))
                return obj('(*self.c.col_' + key + '.get(' + slot.x + ' as usize).unwrap_or(&f64::NAN))', 'f64');
            if (precision && !n.optional && ['u8', 'i32'].includes(schema[key]))
                return { ...obj(cast(ref, 'i32'), 'i32'), byte: ref.t === 'u8' };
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
            return { ...obj(value, 'f64'), single: ref.t === 'f32' ? ref.x : undefined };
        }
        const paired = (entry, type) => abi.missing && type === 'f64' && !abi.exports.some((e) => e.key === entry.key);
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
            if (array(receiver?.t) && name === 'fill' && args.length === 1)
                return typed(receiver.t)
                    ? obj(
                          'self.fill_' + receiver.t + '(' + receiver.x + ' as usize,' + cast(args[0], 'f64') + ')',
                          '()',
                      )
                    : obj('self.grid[' + receiver.x + ' as usize].fill(' + cast(args[0], gridType) + ')', '()');
            if (receiver && receiver.t !== 'slot') fail(n);
            const target = spec.targets?.get(n) ?? table.get(id(Boolean(receiver), name));
            if (!target || target.output || args.length > target.params.length) fail(n);
            while (args.length < target.params.length) {
                const d = target.entry.node.value.params[args.length].right;
                if (!d) fail(n);
                args.push(expr(d));
            }
            const list = args.map((a, i) => {
                const type = target.signature[i];
                if ((array(a.t) || array(type)) && a.t !== type) diagnostic(ir, n, 'conflicting array parameter');
                if (paired(target, type)) return pairFor(n.arguments[i], a);
                return cast(a, type);
            });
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
                    ) {
                        // When several offsets share one optional source, expose
                        // its validity to LLVM once. Missing != literal stays true.
                        const valid = op === '==' && a.present ? a.present + '&&' : '';
                        return obj('(' + valid + a.checked + op + 'Some(&' + b.x + '))', 'bool');
                    }
                    if (array(a.t) && array(b.t) && a.t !== b.t && ['==', '!='].includes(op))
                        return obj('({let _=' + a.x + ';let _=' + b.x + ';' + (op === '!=') + '})', 'bool');
                    if (span(a.t) && a.t === b.t && ['==', '!='].includes(op))
                        return obj(
                            '(self.spans[' +
                                a.x +
                                ' as usize].identity' +
                                op +
                                'self.spans[' +
                                b.x +
                                ' as usize].identity)',
                            'bool',
                        );
                    if (op === '**' && n.right.value === 2) return obj('sq(' + cast(a, 'f64') + ')', 'f64');
                    if (!['&', '|', '+', '-', '*', '/', '%', '==', '!=', '<', '>', '<=', '>='].includes(op)) fail(n);

                    // A power-of-two division of an f32 only changes the exponent.
                    // Underflow cannot affect truncation. Preserve the JS wrapping
                    // slow path for inputs outside signed range.
                    if (
                        precision &&
                        op === '/' &&
                        a.single &&
                        b.t === 'i32' &&
                        n.right.value > 0 &&
                        Number.isInteger(Math.log2(n.right.value)) &&
                        ['|', '&'].includes(spec.entry.parents?.get(n)?.operator)
                    ) {
                        return {
                            ...obj('(' + a.x + ' / ' + cast(b, 'f64') + ')', 'f64'),
                            single: '(' + a.single + ' / ' + n.right.value + '_f32)',
                        };
                    }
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
                        const int = (v) =>
                            v.single
                                ? 'to_int32_single(' + v.single + ')'
                                : v.t === 'f64'
                                  ? 'to_int32(' + v.x + ')'
                                  : cast(v, 'i32');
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
                    const dispatch = precision && !spec.entry.entity && byteDispatch(n, locals, abi.dense);
                    if (dispatch) return obj(dispatch, 'grid');
                    let a = expr(n.consequent),
                        b = expr(n.alternate),
                        t = wide(a, b);
                    compatible(a.t, b.t, n);
                    if ((array(a.t) || array(b.t)) && a.t !== b.t)
                        diagnostic(ir, n, 'conflicting array types ' + a.t + ' and ' + b.t);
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
                            (dst.missing ? dst.missing + '=false;' : '') +
                            'let prev=' +
                            dst.x +
                            ';' +
                            dst.x +
                            n.operator[0] +
                            (['f32', 'f64'].includes(dst.t) ? '=1.0;' : '=1;') +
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
                        if (typed(arr.t)) {
                            const pos = expr(n.left.property),
                                index =
                                    pos.offset ??
                                    (pos.t === 'i32' ? cast(pos, 'usize') : 'grid_index(' + cast(pos, 'f64') + ')'),
                                rhs = expr(n.right);
                            // A checked integer is exact. On a missing load, ToInt32(NaN) is zero.
                            if (
                                n.operator === '=' &&
                                spec.entry.parents.get(n)?.type === 'ExpressionStatement' &&
                                owned(arr.t) &&
                                /^own_[iu]/.test(arr.t) &&
                                (rhs.t === 'i32' || rhs.raw)
                            ) {
                                const value = rhs.raw ? rhs.raw + '.unwrap_or(0)' : rhs.x;
                                return obj(
                                    '({let id=' +
                                        arr.x +
                                        ' as usize;let idx=' +
                                        index +
                                        ';let v=' +
                                        value +
                                        ';if let Some(p)=self.' +
                                        arr.t +
                                        '[id].get_mut(idx){*p=v as ' +
                                        arr.t.slice(4) +
                                        ';}})',
                                    '()',
                                );
                            }
                            const value =
                                n.operator === '='
                                    ? rhs.x
                                    : '(self.load_' + arr.t + '(view_id,idx)' + n.operator[0] + cast(rhs, 'f64') + ')';
                            const t = n.operator === '=' ? rhs.t : 'f64';
                            return obj(
                                '({let view_id=' +
                                    arr.x +
                                    ' as usize;let idx=' +
                                    index +
                                    ';let v=' +
                                    value +
                                    ';self.store_' +
                                    arr.t +
                                    '(view_id,idx,' +
                                    cast(obj('v', t), 'f64') +
                                    ');v})',
                                t,
                            );
                        }
                        if (arr.t === 'grid' && n.operator !== '=') {
                            const pos = expr(n.left.property),
                                index =
                                    pos.offset ??
                                    (pos.t === 'i32' ? cast(pos, 'usize') : 'grid_index(' + cast(pos, 'f64') + ')'),
                                rhs = cast(expr(n.right), 'f64');
                            const store = gridType === 'i32' ? 'to_int32(v)' : 'v';
                            return obj(
                                '({let bank=' +
                                    arr.x +
                                    ' as usize;let idx=' +
                                    index +
                                    ';let old=self.grid[bank].get(idx).map_or(f64::NAN,|x| *x as f64);let v=old' +
                                    n.operator[0] +
                                    '(' +
                                    rhs +
                                    ');if let Some(dst)=self.grid[bank].get_mut(idx){*dst=' +
                                    store +
                                    ';}v})',
                                'f64',
                            );
                        }
                        if (n.operator !== '=') fail(n);
                        if (!['grid', 'buffer'].includes(arr.t)) fail(n);
                        const pos = expr(n.left.property),
                            index = pos.offset ?? cast(pos, 'usize'),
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
                    compatible(dst.t, r.t, n);
                    if ((array(dst.t) || array(r.t)) && (dst.t !== r.t || n.operator !== '='))
                        diagnostic(ir, n, 'invalid array reassignment');
                    if (n.operator !== '=') {
                        const a = dst,
                            t = indexOps.has(n) ? 'i32' : 'f64';
                        r = obj('(' + cast(a, t) + n.operator[0] + cast(r, t) + ')', t);
                    }
                    if (r.t !== 'i32' || n.operator !== '=') possible.delete(dst);
                    if (dst.missing) {
                        const pair = pairFor(n.operator === '=' ? n.right : null, r);
                        return {
                            ...obj(
                                '({let (v,absent)=' + pair + ';' + dst.x + '=v;' + dst.missing + '=absent;v})',
                                'f64',
                            ),
                            missing: dst.missing,
                        };
                    }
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
        // Capture the bounds bit with the value. Never re-evaluate an index
        // (it may increment a counter) or infer missingness from the NaN payload.
        function pairFor(n, value) {
            return (n && observed(n, value)) ?? '(' + cast(value, 'f64') + ',false)';
        }
        function observed(n, value) {
            if (n.type === 'ConditionalExpression')
                return (
                    '(if ' +
                    cast(expr(n.test), 'bool') +
                    '{' +
                    pairFor(n.consequent, expr(n.consequent)) +
                    '}else{' +
                    pairFor(n.alternate, expr(n.alternate)) +
                    '})'
                );
            if (n.type === 'MemberExpression' && n.computed) {
                const a = expr(n.object);
                if (array(a.t)) {
                    const dense = a.t === 'grid';
                    const len = dense
                        ? 'self.grid[id].len()'
                        : owned(a.t)
                          ? 'self.' + a.t + '[id].len()'
                          : 'self.spans[id].len';
                    const load = dense
                        ? 'self.grid[id].get(i).map_or(f64::NAN,|v| *v as f64)'
                        : 'self.load_' + a.t + '(id,i)';
                    return (
                        '({let id=' +
                        a.x +
                        ' as usize;let i=grid_index(' +
                        cast(expr(n.property), 'f64') +
                        ');(' +
                        load +
                        ',i>=' +
                        len +
                        ')})'
                    );
                }
            }
            if (value.missing) return '(' + value.x + ',' + value.missing + ')';
            if (spec.targets?.get(n)?.result === 'f64') return '({let x=' + value.x + ';(x,self.missing)})';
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
                            if (precision && (!mutated.has(key) || !changedInBlock(d, spec))) {
                                const checked = checkedLocal(d, val, locals, expr, ident(key));
                                if (checked) return checked;
                            }
                            const stable = precision && val.t === 'i32' && !mutated.has(key);
                            const t =
                                narrow.has(d) ||
                                limits.has(d) ||
                                (precision && mutated.has(key) && cursor(d, spec, typeOf)) ||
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
                            if (stable && val.byte) locals.get(key).byte = true;
                            if (abi.missing && t === 'f64') {
                                const flag = 'missing_' + d.start;
                                const pair = pairFor(d.init, val);
                                locals.get(key).missing = flag;
                                return 'let (mut ' + ident(key) + ',mut ' + flag + ')=' + pair + ';';
                            }
                            if (infer && t === 'f64' && val.t === 'i32') possible.set(locals.get(key), d);
                            return (
                                'let mut ' +
                                ident(key) +
                                ':' +
                                (t === 'slot' || array(t) ? 'i32' : t) +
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
                        // wasm32 Vec<i32/f64> lengths fit i32. Keep the narrowing
                        // local to a proven nonnegative induction comparison.
                        if (
                            precision &&
                            indices.has(n.init.declarations[0]) &&
                            n.test.right.type === 'MemberExpression' &&
                            !n.test.right.computed &&
                            n.test.right.property.name === 'length'
                        ) {
                            const a = expr(n.test.right.object);
                            if (a.t === 'grid')
                                cond = '(' + expr(n.test.left).x + ' as usize)<self.grid[' + a.x + ' as usize].len()';
                        }
                        let old = label;
                        label = "'body" + loopId++;
                        const body = stmt(n.body);
                        const count = n.test?.right?.value;
                        if (
                            precision &&
                            indices.has(n.init.declarations[0]) &&
                            Number.isInteger(count) &&
                            count > 1 &&
                            count <= 4 &&
                            body.length <= 4800 &&
                            !body.includes('_loop:')
                        ) {
                            const name = ident(n.init.declarations[0].id.name);
                            const block =
                                label +
                                '_loop:{' +
                                Array.from(
                                    { length: count },
                                    (_, i) => '{let ' + name + '=' + i + '_i32;' + label + ':{' + body + '}}',
                                ).join('') +
                                '}';
                            label = old;
                            return block;
                        }
                        let result =
                            '{' + init + label + '_loop: while ' + cond + '{' + label + ':{' + body + '}' + upd + ';}}';
                        label = old;
                        const plan = enableWindows && windowPlan(n, ir, ranges, links, locals);
                        if (plan) {
                            windows++;
                            prefetched.set(plan.head, obj('head', 'i32'));
                            const inner = stmt(n.body.body);
                            prefetched.delete(plan.head);
                            result = renderWindow(plan, inner, result);
                        }
                        return precision && indices.has(n.init.declarations[0])
                            ? versionLoop(n, ir, refs, abi, result)
                            : result;
                    });
                case 'ContinueStatement':
                    return 'break ' + label + ';';
                case 'BreakStatement':
                    return 'break ' + label + '_loop;';
                case 'ReturnStatement': {
                    const value = n.argument && expr(n.argument);
                    if ((value?.t === 'bool') !== (spec.result === 'bool')) fail(n);
                    if (abi.missing && spec.result === 'f64') {
                        if (value.t !== 'i32') integralReturn = false;
                        const pair = pairFor(n.argument, value);
                        return '{let (answer,missing)=' + pair + ';self.missing=missing;return answer;}';
                    }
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
                if (paired(entry, t)) {
                    args.push('mut ' + ident(k) + ':(f64,bool)');
                    locals.set(k, { ...obj(ident(k) + '.0', t), missing: ident(k) + '.1' });
                    return;
                }
                locals.set(k, obj(ident(k), t));
                args.push('mut ' + ident(k) + ':' + (t === 'slot' || array(t) ? 'i32' : t));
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
                    if (!target.shared) for (const d of possible.values()) narrow.add(d);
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
                (abi.missing ? 'missing:bool,' : '') +
                    banks
                        .map(
                            ([k, v]) =>
                                k + ':[Vec<' + (k === 'own_clamped' ? 'u8' : k.slice(4)) + '>;' + v.length + '],',
                        )
                        .join('') +
                    (hasSpans ? 'spans:Vec<Span>,storage:Vec<Vec<u8>>,' : '') +
                    (fixed
                        ? 'grid:[Vec<' + gridType + '>;' + abi.dense.length + '],used:usize'
                        : 'grid:Vec<Vec<' + gridType + '>>'),
            )
            .replace(
                'ARRAY_METHODS',
                '#[no_mangle] extern "C" fn add_array(&mut self,len:usize)->usize {let mut a=GRID_ALLOC;let p=a.as_mut_ptr() as usize;GRID_PUSH;p}',
            )
            .replace(
                'GRID_INIT',
                (abi.missing ? 'missing:false,' : '') +
                    banks.map(([k]) => k + ':std::array::from_fn(|_|vec![]),').join('') +
                    (hasSpans ? 'spans:vec![],storage:vec![],' : '') +
                    (fixed ? 'grid:std::array::from_fn(|_|vec![]),used:0' : 'grid:vec![]'),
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
            rust:
                rust +
                (abi.missing ? 'impl World {#[no_mangle] extern "C" fn is_missing(&self)->bool{self.missing}}' : '') +
                (hasSpans ? fs.readFileSync(path.join(__dirname, 'spans.rs.in'), 'utf8') : '') +
                helpers(refs),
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
                gridType,
                storage: hasSpans ? 'static' : 'dense',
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
