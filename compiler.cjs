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
        const scope = input instanceof ProgramIR ? input.scope : require('./scope.cjs').directives(src);
        if (!scope || scope.isStatic) return original('no opted-in instance methods');
        const text = (n) => src.slice(n.start, n.end);
        let numericFallback = typed ? scope.numericFallback : 'disabled';
        const ir =
            scope.entity && scope.entity !== scope.owner
                ? input instanceof ProgramIR
                    ? input
                    : new ProgramIR(src, scope)
                : null;
        const selected = ir?.selected ?? scope.roots;
        if (!ir) {
            const result = require('./accessors.cjs').lowerAccessors(scope, src);
            if (result) {
                parseJS(result.code);
                return result;
            }
            return original('no eligible accessor pairs');
        }
        const layout = Object.assign(Object.create(ir.layout), { optional: new Set() });
        const stats = { nonnull: 0, leaf: 0, range: 0, direct: 0 };
        const { owner, lookup } = layout;
        layout.selectedNames = new Set([...selected].map((m) => m.key.name));
        const plans = [];
        const methods = [],
            edits = [],
            helpers = new Map();
        let writes = 0;
        for (const entry of ir.methods.values()) {
            if (entry.entity) continue;
            const m = entry.node;
            if (m.type !== 'MethodDefinition' || m === lookup) continue;
            const result = {
                name: text(m.key),
                status: 'original',
                role: ir.scope.roots.has(m) ? 'root' : 'dependency',
            };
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
