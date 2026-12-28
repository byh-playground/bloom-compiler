'use strict';
const { byCode } = require('./formats.cjs');
const { arrayMemory, bindMemory } = require('./memory.cjs');
const { walk } = require('./ast.cjs');
const { directives, poolScope } = require('./scope.cjs');
const { Layout, self } = require('./layout.cjs');
const { Evidence, observeWrite } = require('./evidence.cjs');
const { live } = require('./life.cjs');
const { bounds, intervals } = require('./ranges.cjs');

// A source-backed IR: structured control flow remains in the syntax tree.
// Operations are indexed by node identity, never by text or field position.
class ProgramIR {
    constructor(source, scope = directives(source)) {
        const { selected, reached } = poolScope(scope);
        this.scope = scope;
        this.selected = selected;
        const { tree } = scope;
        this.source = source;
        this.tree = tree;
        this.layout = new Layout(scope, reached, (n) => source.slice(n.start, n.end));
        const { owner, entity } = this.layout;
        this.arrays = arrayMemory(owner, selected);
        this.operations = new Map();
        this.methods = new Map();
        this.fields = new Map();
        for (const f of entity.body.body)
            if (f.type === 'PropertyDefinition') {
                const evidence = new Evidence();
                evidence.observe(f.value);
                this.fields.set(f.key.name, { name: f.key.name, initial: f.value, evidence, writes: [] });
            }
        for (const cls of [owner, entity])
            for (const m of cls.body.body) {
                if (m.type !== 'MethodDefinition' || m === this.layout.lookup || !selected.has(m)) continue;
                this.methods.set(m, {
                    node: m,
                    entity: cls === entity,
                    name: m.key.name,
                    ops: [],
                    calls: new Set(),
                    aliases: new Map(),
                    parents: new Map(),
                    mutates: false,
                    unknown: false,
                });
            }
        for (const method of this.methods.values()) this.analyze(method);
        this.effects();
        for (const field of this.fields.values()) {
            field.storage = field.evidence.decide();
            const code = scope.contracts.indexFields?.includes(field.name)
                ? 'i32'
                : scope.contracts.fieldTypes?.[field.name];
            if (code) {
                if (field.storage.type === 'Array') throw Error('Unsupported nonnumeric field ' + field.name);
                const initial = new Evidence();
                initial.observe(field.initial);
                const Type = globalThis[byCode[code]];
                for (const value of initial.values) {
                    if (!Object.is(new Type([value])[0], value))
                        throw Error('Unsupported ' + code + ' initializer for ' + field.name);
                }
                if (code === 'i32' && field.evidence.values.some((v) => !Object.is(v | 0, v)))
                    throw Error('Unsupported index field ' + field.name);
                field.storage.type = byCode[code];
            }
        }
    }
    analyze(method) {
        const { parents, node, entity, aliases } = method;
        const layout = this.layout;
        const lookup = (n) => !entity && n?.type === 'CallExpression' && self(n.callee, layout.key);
        const params = new Set(node.value.params.map((p) => p.name));
        const body = node.value.body;
        const facts = intervals(body, walk);
        walk(body, (n, p) => {
            parents.set(n, p);
            if (n.type === 'VariableDeclarator' && lookup(n.init)) aliases.set(n.id.name, n);
        });
        const record = (n, op) => {
            const instruction = { ...op, node: n };
            this.operations.set(n, instruction);
            method.ops.push(instruction);
            return instruction;
        };
        const receiver = (n) =>
            entity
                ? n.type === 'ThisExpression' || (n.type === 'Identifier' && params.has(n.name))
                : lookup(n) || (n.type === 'Identifier' && aliases.has(n.name));
        walk(body, (n, p) => {
            const slot = layout.writes.get(n);
            if (slot) {
                record(n, { op: slot.fresh ? 'create' : 'erase', ...slot });
                method.mutates = true;
            }
            if (n.type === 'VariableDeclarator' && lookup(n.init))
                record(n, { op: 'bind', index: n.init.arguments[0] });
            if (lookup(n)) {
                record(n, { op: 'lookup', index: n.arguments[0] });
                return;
            }
            if (n.type === 'CallExpression') {
                const target = n.callee;
                if (target.type === 'MemberExpression' && !target.computed && target.object.type === 'ThisExpression') {
                    method.calls.add(target.property.name);
                } else if (
                    target.type === 'MemberExpression' &&
                    receiver(target.object) &&
                    layout.members.has(target.property.name)
                ) {
                    record(n, { op: 'invoke', name: target.property.name, receiver: target.object });
                } else if (target.object?.name !== 'Math') method.unknown = true;
            }
            if (n.type !== 'MemberExpression' || n.computed || !receiver(n.object)) return;
            const field = this.fields.get(n.property.name);
            if (!field) {
                if (layout.members.has(n.property.name)) method.unknown = true;
                if (layout.members.has(n.property.name))
                    record(n, {
                        op: 'member',
                        name: n.property.name,
                        receiver: n.object,
                        guarded: live(method, n.object),
                    });
                return;
            }
            const write =
                (p.type === 'AssignmentExpression' && p.left === n) ||
                p.type === 'UpdateExpression' ||
                [
                    'Property',
                    'RestElement',
                    'ArrayPattern',
                    'AssignmentPattern',
                    'ForOfStatement',
                    'ForInStatement',
                ].includes(p.type);
            const op = record(n, {
                op: write ? 'store' : 'load',
                field: field.name,
                receiver: n.object,
                optional: n.optional,
                range: write && p.operator === '=' ? (facts.get(p.right) ?? bounds(p.right)) : null,
            });
            op.guarded = live(method, n.object);
            if (write) {
                field.writes.push(op);
                observeWrite(field.evidence, p);
                // Conversion of an arbitrary RHS can reenter and recycle a held row.
                if (p.operator !== '=' || !op.range) method.holdsWrite = true;
            }
        });
    }
    effects() {
        // Propagate pool mutations and opaque effects through recursive calls.
        const all = [...this.methods.values()];
        for (const m of all)
            for (const name of m.calls) {
                const targets = all.filter((t) => t.name === name && t.entity === m.entity);
                if (targets.length !== 1) m.unknown = true;
            }
        let changed = true;
        while (changed) {
            changed = false;
            for (const m of all)
                for (const t of all) {
                    if (m.entity !== t.entity || !m.calls.has(t.name)) continue;
                    for (const flag of ['mutates', 'unknown'])
                        if (!m[flag] && t[flag]) {
                            m[flag] = true;
                            changed = true;
                        }
                }
        }
    }
    bindMemory(owner) {
        const c = this.scope.contracts;
        const names = [...new Set([...(c.arrays ?? []), ...this.arrays.map((a) => a.name)])];
        return bindMemory(owner, names, c.arrayTypes, {
            ...Object.fromEntries(Object.entries(c.arrayTypes ?? {}).map(([k, v]) => [k, byCode[v]])),
            ...Object.fromEntries(this.arrays.map((v) => [v.name, v.type])),
        });
    }
    describe() {
        return {
            ...this.summary(),
            operations: [...this.methods.values()].flatMap((m) =>
                m.ops.map((o) => ({
                    method: m.name,
                    op: o.op,
                    span: [o.node.start, o.node.end],
                    field: o.field,
                    receiver: o.receiver && this.layout.text(o.receiver),
                    index: o.index && this.layout.text(o.index),
                    name: o.name,
                    range: o.range ?? undefined,
                    guarded: o.guarded,
                    optional: o.optional,
                })),
            ),
        };
    }
    summary() {
        return {
            version: 2,
            roots: this.scope.names,
            contracts: this.scope.contracts,
            arrays: this.arrays.map((a) => ({ ...a })),
            fields: Object.fromEntries([...this.fields].map(([k, f]) => [k, f.storage.type])),
            methods: [...this.methods.values()].map((m) => ({
                owner: m.entity ? this.layout.entity.id.name : this.layout.owner.id.name,
                name: m.name,
                mutates: m.mutates,
                unknown: m.unknown,
                operations: m.ops.length,
            })),
        };
    }
}
module.exports = { ProgramIR };
