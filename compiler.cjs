'use strict';
const { UnitLayout } = require('./layout.cjs');
const { parse } = require('acorn');
const { createHash } = require('node:crypto');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const parseJS = (s) => parse(s, { ecmaVersion: 'latest' });
function walk(n, visit, p = null) {
    if (!n?.type || visit(n, p) === false) return;
    for (const v of Object.values(n)) {
        if (Array.isArray(v)) for (const item of v) walk(item, visit, n);
        else if (v?.type) walk(v, visit, n);
    }
}
function apply(src, edits) {
    let right = src.length;
    for (const [at, end, code] of edits.sort((a, b) => b[0] - a[0])) {
        if (end > right) throw Error('overlapping edits');
        src = src.slice(0, at) + code + src.slice(end);
        right = at;
    }
    return src;
}
function unitId(n) {
    if (
        n?.type !== 'CallExpression' ||
        n.callee.object?.type !== 'ThisExpression' ||
        n.callee.property?.name !== 'unit' ||
        n.arguments.length !== 1
    )
        return;
    const a = n.arguments[0];
    return a.type === 'Identifier' ? a.name : a.type === 'Literal' && a.value === 0 ? '0' : undefined;
}
// Accept paired, trivial, same-column getters and setters only.
function fields(view) {
    const gets = {},
        sets = {};
    for (const m of view.body.body) {
        if (!['get', 'set'].includes(m.kind) || m.computed || m.static) continue;
        const b = m.value.body.body;
        if (b.length !== 1) continue;
        const get = m.kind === 'get';
        const op = b[0].expression;
        if (
            get
                ? b[0].type !== 'ReturnStatement'
                : op?.operator !== '=' || op.right.type !== 'Identifier' || op.right.name !== m.value.params[0]?.name
        )
            continue;
        const lhs = get ? b[0].argument : op.left;
        const isPrivate = (n, key) =>
            n?.type === 'MemberExpression' &&
            n.object.type === 'ThisExpression' &&
            n.property.type === 'PrivateIdentifier' &&
            n.property.name === key;
        if (
            !lhs?.computed ||
            !isPrivate(lhs.property, 'slot') ||
            lhs.object.computed ||
            !isPrivate(lhs.object.object, 'data')
        )
            continue;
        (get ? gets : sets)[m.key.name] = lhs.object.property.name;
    }
    return new Map(Object.entries(gets).filter(([key, col]) => sets[key] === col));
}
// Only this closed worker has been audited for aliases, slot ownership and live type tags.
// No assumptions about arbitrary outside code. No user callbacks, prototype changes,
// or reentrant erases during transformed expressions. Review any change before widening.
const reviewed = '38809829d18b9085fa9fa51260121604ddc25a2d2c8cea349b0cc06c74702983';
function compile(src, { lazy = true, enabled = true, inline = true, fold = true } = {}) {
    const skip = (reason) => ({
        code: src,
        report: { status: 'original', reason },
    });
    if (!enabled) return skip('disabled');
    try {
        const ast = parseJS(src),
            text = (n) => src.slice(n.start, n.end);
        const plain =
            require('./profile.cjs').fingerprint(ast) ===
            'd7355bd5f11d6d26cb55ce32b23ea1d92f107991ae9282b71cfb1d0dbefc24a7';
        if (plain) {
            lazy = false;
            inline = true;
        }
        const view = ast.body.find((n) => n.id?.name === (plain ? 'Unit' : 'UnitView')),
            battle = ast.body.find((n) => n.id?.name === 'Battle');
        if (!view || !battle) return skip('missing classes');
        const layout = plain ? new UnitLayout(view, text) : null;
        const cols = layout?.fields ?? fields(view);
        if (cols.size !== 14) return skip('unrecognized accessors');
        if (!plain && sha(src) !== reviewed) return skip('unreviewed worker revision');
        const edits = [],
            counts = Object.create(null),
            retained = Object.create(null),
            change = (n, v) => edits.push([n.start, n.end, v]);
        if (plain) change(view, '');
        for (const method of battle.body.body) {
            const name = method.key.name,
                body = method.value?.body;
            if (plain && (name === 'unit' || name === 'units')) {
                change(method, name === 'units' ? '#data;' : '');
                continue;
            }
            if (lazy && name === 'unit') {
                change(
                    body,
                    '{ const views=this.#data.views; const cached=views[id]; return cached===true ? (views[id]=new UnitView(this.#data,id)) : cached; }',
                );
            }
            if (lazy && name === 'spawn')
                walk(body, (n) => {
                    if (n.type === 'NewExpression' && n.callee.name === 'UnitView') change(n, 'true');
                });
            if (lazy && name === 'erase')
                walk(body, (n) => {
                    if (n.type === 'CallExpression' && n.callee.name === 'revokeView')
                        change(n, '(' + text(n.arguments[0]) + '!==true && ' + text(n) + ')');
                });
            if (!plain && !['constructor', 'step', 'divide', 'join'].includes(name)) continue;
            const aliases = new Map(),
                usedCols = new Set();
            walk(body, (n, p) => {
                if (n.type === 'VariableDeclarator' && p.kind === 'const' && unitId(n.init) != null)
                    aliases.set(n.id.name, { id: unitId(n.init), decl: p });
            });
            const column = (c, id) => {
                usedCols.add(c);
                return '$soa_' + c + '[' + id + ']';
            };
            walk(body, (n, p) => {
                if (plain && layout.lower(n, change, text) === false) return false;
                if (inline && (n.type === 'ExpressionStatement' || n.type === 'VariableDeclaration')) {
                    const decl = n.type === 'VariableDeclaration' ? n.declarations[0] : null;
                    const call = decl ? decl.init : n.expression;
                    if (call?.type === 'CallExpression' && call.callee.type === 'MemberExpression') {
                        const methodName = call.callee.property.name;
                        const asId = (node) => unitId(node) ?? aliases.get(node.name)?.id;
                        const receiver = asId(call.callee.object);
                        if (receiver != null && ['absorb', 'feedOn', 'releaseMass'].includes(methodName)) {
                            const def = view.body.body.find((m) => m.key?.name === methodName).value;
                            const patch = [],
                                args = new Map(),
                                refs = new Map(),
                                block = def.body;
                            let prelude = '';
                            def.params.forEach(({ name: key }, i) => {
                                const arg = call.arguments[i],
                                    slot = asId(arg);
                                if (slot != null) refs.set(key, slot);
                                else {
                                    const temp = '$arg_' + key;
                                    args.set(key, temp);
                                    prelude += 'const ' + temp + ' = ' + text(arg) + ';\n';
                                }
                            });
                            const emit = (node, v) => patch.push([node.start - block.start, node.end - block.start, v]);
                            walk(block, (q) => {
                                if (q.type === 'MemberExpression') {
                                    const slot =
                                        q.object.type === 'ThisExpression' ? receiver : refs.get(q.object.name);
                                    if (slot != null) {
                                        if (q.computed || !cols.has(q.property.name)) throw Error('indirect member');
                                        emit(q, column(cols.get(q.property.name), slot));
                                        return false;
                                    }
                                }
                                if (q.type === 'Identifier' && args.has(q.name)) emit(q, args.get(q.name));
                                if (q.type === 'ReturnStatement') {
                                    if (!decl || q !== block.body.at(-1) || q.argument.type !== 'Identifier')
                                        throw Error('not a tail result');
                                    emit(q, decl.id.name + ' = ' + q.argument.name + ';');
                                    return false;
                                }
                            });
                            const bodyText = apply(text(block), patch);
                            change(n, (decl ? 'let ' + decl.id.name + '; ' : '') + '{ ' + prelude + bodyText.slice(1));
                            counts.inline = (counts.inline || 0) + 1;
                            return false;
                        }
                    }
                }
                if (n.type === 'VariableDeclarator' && aliases.has(n.id.name)) return false;
                if (n.type === 'MemberExpression' && !n.computed) {
                    const obj = n.object,
                        id = obj.type === 'Identifier' ? aliases.get(obj.name)?.id : unitId(obj);
                    if (id != null && n.property.name === 'canDivide') {
                        const getter = view.body.body.find((m) => m.kind === 'get' && m.key.name === n.property.name);
                        const expr = getter.value.body.body[0].argument,
                            patches = [];
                        walk(expr, (q) => {
                            if (
                                q.type === 'MemberExpression' &&
                                q.object.type === 'ThisExpression' &&
                                cols.has(q.property.name)
                            ) {
                                patches.push([
                                    q.start - expr.start,
                                    q.end - expr.start,
                                    column(cols.get(q.property.name), id),
                                ]);
                                return false;
                            }
                            if (!['LogicalExpression', 'BinaryExpression', 'Literal'].includes(q.type))
                                throw Error('impure getter');
                        });
                        change(n, '(' + apply(text(expr), patches) + ')');
                        counts.computed = (counts.computed || 0) + 1;
                        return false;
                    }
                    if (id != null && cols.has(n.property.name)) {
                        const col = cols.get(n.property.name),
                            expr = column(col, id);
                        if (n.optional && col !== 'type') throw Error('unsupported optional read');
                        change(n, n.optional ? '(' + expr + ' || undefined)' : expr);
                        counts[name] = (counts[name] || 0) + 1;
                        return false;
                    }
                }
                if (n.type === 'Identifier' && aliases.has(n.name)) {
                    if (p.type === 'MemberExpression' && p.property === n && !p.computed) return;
                    if (p.type === 'UnaryExpression' && p.operator === '!')
                        change(n, column('type', aliases.get(n.name).id));
                    else {
                        // Keep calls/arguments as views, materialize only on the path that needs them.
                        if (!['MemberExpression', 'CallExpression'].includes(p.type)) throw Error('view escapes');
                        change(n, text(aliases.get(n.name).decl.declarations[0].init));
                        retained[name] = (retained[name] || 0) + 1;
                    }
                }
            });
            for (const { decl } of aliases.values()) {
                if (decl.declarations.length !== 1) throw Error('multi-declaration');
                change(decl, '');
            }
            if (!usedCols.size) continue;
            const insert =
                name === 'constructor'
                    ? body.body.find((n) => text(n).startsWith('this.spawn(')).start
                    : body.start + 1;
            edits.push([
                insert,
                insert,
                '\n    const ' + [...usedCols].map((c) => '$soa_' + c + '=this.#data.' + c).join(', ') + ';\n    ',
            ]);
        }
        const initial = apply(src, edits);
        const { code, folds } = fold ? foldTags(initial) : { code: initial, folds: 0 };
        if (plain && /#unit|new Unit/.test(code)) throw Error('unlowered reference');
        parseJS(code);
        return {
            code,
            report: {
                status: 'compiled',
                profile: plain ? 'slime-class' : 'slime-view',
                sha256: sha(src),
                lazy,
                inline,
                folds,
                fields: Object.fromEntries(cols),
                counts,
                retained,
            },
        };
    } catch (e) {
        return skip(e.message);
    }
}
module.exports = { compile, apply, walk, parseJS, sha };
// Fuse three reads of a stable numeric tag within the same iteration.
// Accepted only for the reviewed closed worker with type 0 reserved for missing units.
// All optional reads are conditions. In the <=2 case the same tag was checked truthy.
function foldTags(code) {
    const edits = [],
        ast = parseJS(code),
        txt = (n) => code.slice(n.start, n.end);
    const battle = ast.body.find((n) => n.id?.name === 'Battle');
    for (const method of battle.body.body) {
        if (!['step', 'join'].includes(method.key.name)) continue;
        walk(method.value.body, (n) => {
            if (
                n.type === 'LogicalExpression' &&
                n.operator === '||' &&
                n.left.object?.name === '$soa_type' &&
                n.right.name === 'undefined'
            ) {
                edits.push([n.start, n.end, txt(n.left)]);
            }
            if (n.type === 'BlockStatement') {
                for (let i = 1; i < n.body.length; i++) {
                    const prev = n.body[i - 1],
                        cur = n.body[i],
                        decl = cur.declarations?.[0];
                    if (
                        prev.type !== 'IfStatement' ||
                        prev.consequent.type !== 'ContinueStatement' ||
                        decl?.init?.object?.name !== '$soa_type'
                    )
                        continue;
                    const ref = txt(decl.init),
                        test = txt(prev.test);
                    if (test !== '!' + ref + ' || ' + ref + ' === 4') continue;
                    edits.push([
                        prev.start,
                        cur.end,
                        txt(cur) + '\n      if (!' + decl.id.name + ' || ' + decl.id.name + ' === 4) continue;',
                    ]);
                }
            }
        });
    }
    return { code: apply(code, edits), folds: edits.length };
}
