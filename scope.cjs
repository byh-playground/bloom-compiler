'use strict';
const { storageTags } = require('./formats.cjs');
const { parse } = require('acorn');
const { walk } = require('./ast.cjs');
const { requireShape: check } = require('./layout.cjs');

// The only entry point for discovering roots. Bind a standalone comment to its
// next token, never search source text for classes with an optimizable shape.
function directives(source) {
    if (!source.includes('@bloom')) return null;
    const markers = new Map(),
        annotations = new Map();
    const tree = parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        onComment(block, raw, _start, end) {
            if (!block || !raw.startsWith('*')) return;
            const value = raw.trim().replace(/^\*\s*/, '');
            if (!/^@bloom\b/.test(value)) return;
            const match = /^@bloom\s+(entity|optimize)$/.exec(value);

            const at = end + source.slice(end).search(/\S|$/);
            if (match) {
                if (match[1] === 'optimize' && annotations.get(_start) === 'output f32') {
                    annotations.delete(_start);
                    annotations.set(at, 'output f32');
                }
                markers.set(at, match[1]);
            } else if (
                /^@bloom (stack i32|host|defaults .+|output f32)$/.test(value) ||
                (value.startsWith('@bloom ') && storageTags.has(value.slice(7)))
            )
                annotations.set(at, value.slice(7));
            else throw Error('Invalid @bloom directive');
        },
    });
    if (!markers.size) return null;
    const roots = new Set();
    let entity, owner;
    for (const top of tree.body) {
        const cls = top.declaration ?? top;
        if (cls.type !== 'ClassDeclaration' || !cls.id) continue;
        for (const at of new Set([top.start, cls.start])) {
            if (markers.get(at) !== 'entity') continue;
            if (entity) throw Error('Ambiguous @bloom entity');
            entity = cls;
            markers.delete(at);
        }
        for (const m of cls.body.body) {
            if (markers.get(m.start) !== 'optimize') continue;
            if (m.kind !== 'method' || m.computed || m.key.type !== 'Identifier' || m.value.async || m.value.generator)
                throw Error('Unsupported @bloom target');
            if (owner && owner !== cls) throw Error('One @bloom owner per compilation unit');
            if (
                cls.body.body.filter((x) => x.static === m.static && (x.key?.name ?? x.key?.value) === m.key.name)
                    .length !== 1
            )
                throw Error('Duplicate @bloom target');
            owner = cls;
            roots.add(m);
            markers.delete(m.start);
        }
    }
    if (markers.size) throw Error('Detached @bloom directive');
    if (!roots.size) return null;
    if (owner.body.body.some((m) => m.computed || (m.type === 'StaticBlock' && roots.values().next().value.static)))
        throw Error('Unsupported computed member or static block');
    const numericFallback = safety(tree);
    const isStatic = roots.values().next().value.static;
    if ([...roots].some((m) => m.static !== isStatic)) throw Error('Mixed @bloom targets');
    const contracts = require('./contracts.cjs').collect(annotations, owner, entity, roots);
    return {
        contracts,
        tree,
        numericFallback,
        owner,
        entity,
        roots,
        isStatic,
        names: [...roots].map((m) => m.key.name),
    };
}

// Traverse calls only from roots and pool initialization. Private storage
// accesses are validated separately by Layout, even in retained methods.
function poolScope(scope) {
    if (!scope?.entity || scope.isStatic || scope.entity === scope.owner)
        throw Error('Expected @bloom entity and @bloom optimize');
    const { owner, entity, roots } = scope;
    const selected = new Set(roots);
    const init = owner.body.body.find((m) => m.kind === 'constructor');

    const methods = (cls) => cls.body.body.filter((m) => m.type === 'MethodDefinition' && !m.static && !m.computed);
    const local = methods(owner),
        members = methods(entity);

    function expand(m) {
        const receiver = members.includes(m);
        const aliases = new Set(receiver ? m.value.params.map((n) => n.name) : []);
        const lookup = (n) =>
            n?.type === 'CallExpression' &&
            n.callee.object?.type === 'ThisExpression' &&
            n.callee.property?.type === 'PrivateIdentifier';
        walk(m.value, (n) => {
            if (n.type === 'VariableDeclarator' && lookup(n.init)) aliases.add(n.id.name);
        });
        walk(m.value, (n, p) => {
            if (n.type !== 'MemberExpression' || n.computed) return;
            const self = n.object.type === 'ThisExpression';

            if (!self && !lookup(n.object) && !(n.object.type === 'Identifier' && aliases.has(n.object.name))) return;
            const targets = self && !receiver ? local : members;
            for (const target of targets) {
                if (target.key.name !== n.property.name || target.key.type !== n.property.type) continue;
                if (target.kind === 'constructor' || (target.kind === 'method' && p?.callee !== n)) continue;
                selected.add(target);
            }
        });
    }
    for (const m of selected) expand(m);
    const reached = new Set(selected);
    // Initialization supplies the layout. Calls made only during construction
    // must not enlist unrelated gameplay, rendering or audio methods.
    if (init) selected.add(init);
    return { selected, reached };
}
module.exports = { directives, poolScope };

// Whole-module safety veto only. Retained JS can mutate a shared intrinsic
// or redefine a field on an escaped entity. Never enqueue targets here.
function safety(ast) {
    let numericFallback;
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
            if (n.name === 'Math' && p?.type !== 'MemberExpression') throw Error('shadowed Math');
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
                'preventExtensions',
                'seal',
                'getOwnPropertyDescriptor',
                'getOwnPropertyDescriptors',
            ].includes(n.property.name ?? n.property.value)
        )
            throw Error('reflective operation');
        if (n.type === 'UnaryExpression' && n.operator === 'delete') throw Error('property deletion');
        if (n.type === 'CallExpression' && n.callee.name === 'eval') throw Error('direct eval');
    });

    return numericFallback;
}
