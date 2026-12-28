'use strict';
const { parseJS, walk, apply } = require('./ast.cjs');
const { ProgramIR } = require('./ir.cjs');
const { requireShape: check } = require('./layout.cjs');
const { NumericColumns } = require('./numeric.cjs');
const { MethodPlan } = require('./method.cjs');
const { visitsPoolInLoop, lowerLookups } = require('./object-mode.cjs');
function compile(input, { enabled = true, storage = 'auto', typed = true, ranges = true, lifetime = true } = {}) {
    const src = input instanceof ProgramIR ? input.source : input;
    const original = (reason) => ({ code: src, report: { status: 'original', reason } });
    if (!enabled) return original('disabled');
    try {
        const ast = input instanceof ProgramIR ? input.tree : parseJS(src),
            text = (n) => src.slice(n.start, n.end);

        let numericFallback = typed ? undefined : 'disabled';
        const numericGlobals = new Set(['Uint8Array', 'Int32Array', 'Float32Array', 'Float64Array', 'Math']);
        walk(ast, (n, p) => {
            if (
                n.type === 'Identifier' &&
                numericGlobals.has(n.name) &&
                p?.type !== 'MemberExpression' &&
                p?.type !== 'NewExpression'
            )
                numericFallback = 'numeric intrinsic is not stable';
            if (
                n.type === 'MemberExpression' &&
                n.object?.name === 'Math' &&
                p?.type === 'AssignmentExpression' &&
                p.left === n
            )
                numericFallback = 'numeric intrinsic is not stable';

            if (n.type === 'Identifier' || n.type === 'PrivateIdentifier') {
                check(!n.name.startsWith('$bc'), 'reserved generated binding');
                if (
                    ['Object', 'Array', 'WeakMap', 'TypeError'].includes(n.name) &&
                    p?.type !== 'NewExpression' &&
                    p?.type !== 'MemberExpression'
                )
                    throw Error('shadowed built-in or entity');
            }
            if (
                n.type === 'MemberExpression' &&
                [
                    'prototype',
                    '__proto__',
                    'defineProperty',
                    'defineProperties',
                    'setPrototypeOf',
                    'freeze',
                    'seal',
                    'getOwnPropertyDescriptor',
                    'getOwnPropertyDescriptors',
                ].includes(n.property.name ?? n.property.value)
            )
                throw Error('reflective operation');
            if (n.type === 'UnaryExpression' && n.operator === 'delete') throw Error('property deletion');
            if (n.type === 'CallExpression' && n.callee.name === 'eval') throw Error('direct eval');
        });
        if (
            !ast.body.some(
                (c) =>
                    c.type === 'ClassDeclaration' &&
                    c.body.body.some((m) => m.kind === 'method' && m.key.type === 'PrivateIdentifier'),
            )
        ) {
            const result = require('./accessors.cjs').lowerAccessors(ast, src);
            if (result) {
                parseJS(result.code);
                return result;
            }
            return original('no eligible accessor pairs');
        }
        const ir = input instanceof ProgramIR ? input : new ProgramIR(src, ast);
        const layout = Object.assign(Object.create(ir.layout), { optional: new Set() });
        const stats = { nonnull: 0, leaf: 0, range: 0, direct: 0 };
        const { owner, lookup } = layout;
        const plans = [];
        const methods = [],
            edits = [],
            helpers = new Map();
        let writes = 0;
        for (const entry of ir.methods.values()) {
            if (entry.entity) continue;
            const m = entry.node;
            if (m.type !== 'MethodDefinition' || m === lookup) continue;
            const result = { name: text(m.key), status: 'original' };
            methods.push(result);
            plans.push({ method: m, result });
            const plan = new MethodPlan(layout, entry, ir, lifetime);
            try {
                const output = plan.analyze();
                if (!output) {
                    result.reason = 'no entity operations';
                    continue;
                }
                const body = m.value.body;
                edits.push([body.start, body.end, output]);
                for (const [k, v] of plan.helpers) helpers.set(k, v);
                writes += plan.writes;
                stats.nonnull += plan.nonnull;
                stats.leaf += Number(plan.leaf);
                Object.assign(result, { status: 'compiled', accesses: plan.reads, slotWrites: plan.writes });
            } catch (e) {
                result.reason = e.message;
            }
        }
        // Never publish a layout while a writer still installs an object in its row table.
        if (writes !== layout.writes.size) return lowerLookups(src, layout, plans, 'original lifecycle writer');
        if (storage === 'objects') return lowerLookups(src, layout, plans, 'requested object storage');
        if (
            storage === 'auto' &&
            plans.some(({ method, result }) => result.status === 'original' && visitsPoolInLoop(method, layout))
        )
            return lowerLookups(src, layout, plans, 'original loop visits pool');
        check(['auto', 'columns'].includes(storage), 'unknown storage option');
        check(
            methods.some((m) => m.accesses),
            'no eligible accesses',
        );
        const arg = lookup.value.params[0].name;
        methods.push({ name: text(lookup.key), status: 'bridge', reason: 'materialize only on object access' });
        edits.push([
            lookup.value.body.start,
            lookup.value.body.end,
            '{return this.#$bcView(this.#' + layout.store + '[' + arg + ']);}',
        ]);
        edits.push([
            owner.body.end - 1,
            owner.body.end - 1,
            layout.runtime() + '\n' + [...helpers.values()].join('\n') + '\n',
        ]);
        const legacy = apply(src, edits);
        parseJS(legacy);
        let code = legacy,
            numeric;
        if (!numericFallback) {
            try {
                const columns = new NumericColumns(layout, ir, ranges, stats);
                const candidate = columns.lower(legacy);
                parseJS(candidate);
                code = candidate;
                numeric = columns.report;
            } catch (error) {
                numericFallback = error.message;
            }
        }
        return {
            code,
            bindMemory: ir.bindMemory.bind(ir),
            report: {
                status: 'compiled',
                mode: 'columns',
                ir: ir.summary(),
                stats,
                numeric,
                numericFallback,
                entity: layout.entity.id.name,
                owner: owner.id.name,
                fields: [...layout.fields.keys()],
                helpers: helpers.size,
                methods,
            },
        };
    } catch (e) {
        return original(e.message);
    }
}
module.exports = { ProgramIR, compile, parseJS, walk, apply };
