'use strict';
const { walk } = require('../ast.cjs');

// Resolve reads and writes by declaration, not by spelling. A declaration
// in a nested block must not invalidate (or prove) a different binding.
class MethodFacts {
    constructor(entry) {
        this.entry = entry;
        this.bindings = new WeakMap();
        this.uses = new Map();
        this.writes = new Map();
        this.loops = [];
        this.parametersWritten = new Set();

        const scopes = new Map();
        const { parents } = entry;
        const body = entry.node.value.body;
        walk(body, (n) => {
            if (n.type === 'ForStatement') this.loops.push(n);

            if (n.type !== 'VariableDeclarator') return;
            if (parents.get(n).kind === 'var') this.parametersWritten.add(n.id.name);
            const block = parents.get(n).kind === 'var' ? body : parents.get(parents.get(n));
            if (!scopes.has(block)) scopes.set(block, new Map());
            scopes.get(block).set(n.id.name, n);
            this.uses.set(n, []);
            this.writes.set(n, []);
        });
        walk(body, (n, p) => {
            if (
                n.type !== 'Identifier' ||
                p?.id === n ||
                (p?.type === 'MemberExpression' && !p.computed && p.property === n)
            )
                return;
            const write = (p.type === 'AssignmentExpression' && p.left === n) || p.type === 'UpdateExpression';
            for (let scope = p; scope; scope = parents.get(scope)) {
                const decl = scopes.get(scope)?.get(n.name);
                if (!decl) continue;
                this.bindings.set(n, decl);
                this.uses.get(decl).push(n);
                if (write) this.writes.get(decl).push(p);
                return;
            }
            if (write) this.parametersWritten.add(n.name);
        });
    }
    // Function-scoped var may have multiple initializers. Never use a
    // single declaration as proof of its range or stability.
    lexical(d) {
        return this.entry.parents.get(d).kind !== 'var';
    }
    stable(d) {
        return this.lexical(d) && this.writes.get(d).length === 0;
    }
    induction(loop, op) {
        const d = loop.init?.declarations?.[0],
            u = loop.update;
        return loop.init?.kind === 'let' &&
            loop.init.declarations.length === 1 &&
            u?.operator === op &&
            this.bindings.get(u.argument) === d &&
            this.writes.get(d).length === 1 &&
            this.bindings.get(loop.test?.left) === d
            ? d
            : null;
    }
    // The output buffer and an owned fixed array share the post-increment
    // rule. Their legal read positions and capacity proofs differ.
    cursor(d, acceptStore, acceptRead) {
        if (!this.lexical(d) || d.init?.value !== 0 || this.stable(d)) return false;
        const p = this.entry.parents;
        return this.uses.get(d).every((v) => {
            const use = p.get(v);
            if (use.type !== 'UpdateExpression') return acceptRead(use);
            const member = p.get(use),
                store = p.get(member);
            return (
                use.operator === '++' &&
                !use.prefix &&
                member?.computed &&
                member.property === use &&
                store?.operator === '=' &&
                store.left === member &&
                acceptStore(member.object)
            );
        });
    }
}
module.exports = { MethodFacts };
