'use strict';
const { byCode, fieldCodes } = require('./formats.cjs');
const { walk } = require('./ast.cjs');
function expect(ok, what) {
    if (!ok) throw Error('Unsupported @bloom ' + what);
}

// The output ABI counts records. Only infer a stride from one uninterrupted
// suffix of writes, with the same cursor as the returned record count.
function width(m, lookup) {
    const { params, body } = m.value;
    const [init, loop, ret] = body.body;
    const d = init?.declarations?.[0],
        arg = params[0],
        cursor = d?.id;
    const valid = (x) => expect(x, 'output f32 ' + m.key.name);
    valid(
        params.length === 1 &&
            arg.type === 'Identifier' &&
            body.body.length === 3 &&
            init?.declarations?.length === 1 &&
            init.kind === 'let' &&
            cursor.type === 'Identifier' &&
            d.init?.value === 0 &&
            loop?.type === 'ForStatement' &&
            loop.body.type === 'BlockStatement' &&
            ret?.type === 'ReturnStatement' &&
            ret.argument?.operator === '/' &&
            ret.argument.left.name === cursor.name,
    );
    const index = loop.init?.declarations?.[0],
        test = loop.test,
        step = loop.update;
    valid(
        loop.init?.kind === 'let' &&
            loop.init.declarations.length === 1 &&
            index.id.type === 'Identifier' &&
            test?.type === 'BinaryExpression' &&
            test.left.name === index.id.name &&
            step?.type === 'UpdateExpression' &&
            step.argument.name === index.id.name,
    );
    const forward = step.operator === '++';
    valid(
        forward
            ? index.init?.value === 0 && test.operator === '<'
            : index.init?.operator === '-' &&
                  index.init.right?.value === 1 &&
                  test.operator === '>=' &&
                  test.right.value === 0,
    );
    const limit = forward ? test.right : index.init.left;
    valid(
        limit.type === 'MemberExpression' &&
            !limit.computed &&
            limit.object.type === 'ThisExpression' &&
            limit.property.type === 'Identifier',
    );
    const allowed = new Set([cursor, ret.argument.left]);
    const writes = new Set();
    let count = 0;
    for (const s of loop.body.body) {
        const a = s.expression,
            l = a?.left,
            i = l?.property;
        if (
            a?.type === 'AssignmentExpression' &&
            a.operator === '=' &&
            l.computed &&
            l.object.name === arg.name &&
            i?.type === 'UpdateExpression' &&
            !i.prefix &&
            i.operator === '++' &&
            i.argument.name === cursor.name
        ) {
            writes.add(a);
            writes.add(i);
            allowed.add(l.object);
            allowed.add(i.argument);
            count++;
        } else valid(!count);
    }
    walk(body, (n) => {
        if (n.type === 'Identifier' && [arg.name, cursor.name].includes(n.name)) valid(allowed.has(n));
        if (n.type === 'ReturnStatement') valid(n === ret);
        if (n.type === 'AssignmentExpression' || n.type === 'UpdateExpression') valid(n === step || writes.has(n));
        if (n.type === 'CallExpression')
            valid(
                n.callee.object?.name === 'Math' ||
                    (n.callee.object?.type === 'ThisExpression' &&
                        n.callee.property?.type === 'PrivateIdentifier' &&
                        n.callee.property.name === lookup),
            );
        if (n.type.endsWith('Statement') && n.type.includes('For')) valid(n === loop);
    });
    valid(count > 0 && count === ret.argument.right.value);
    return { count, limit: limit.property.name };
}
function defaults(m, text) {
    const values = JSON.parse(text);
    const scalar = (v) => Number.isFinite(v) && !Object.is(v, -0);
    expect(
        Array.isArray(values) &&
            values.length === m.value.params.length &&
            values.every(
                (v, i) =>
                    v === null ||
                    (m.value.params[i].type === 'Identifier' &&
                        (scalar(v) || typeof v === 'boolean' || (Array.isArray(v) && v.every(scalar)))),
            ),
        'defaults',
    );
    return values;
}
function collect(tags, owner, entity, roots) {
    const result = {};
    if (!tags.size) return result;
    const used = new Set();
    // Keep tables derived from a common length together. Tie-break by key,
    // independent of statement order. Opaque constructor inputs come last.
    const families = new Map(),
        groups = [],
        external = [];
    function storage(names, init, tag) {
        for (const name of names) {
            add('arrays', name);
            (result.arrayTypes ??= Object.create(null))[name] = tag.slice(6);
        }
        if (init.type === 'Identifier') {
            external.push(...names);
            return;
        }
        const alloc = init.callee?.property?.name === 'fill' ? init.callee.object : init;
        if (alloc.type === 'NewExpression' && alloc.callee.name === 'Array') (result.independent ??= []).push(...names);
        const length = alloc.type === 'NewExpression' && alloc.callee.name === 'Array' ? alloc.arguments[0] : null;
        const base = length?.object;
        const parent =
            length?.property?.name === 'length' &&
            !length.computed &&
            base?.object?.type === 'ThisExpression' &&
            !base.computed &&
            families.get(base.property.name);
        const group = parent || { keys: names, derived: [] };
        if (parent) parent.derived.push(...names);
        else groups.push(group);
        for (const name of names) families.set(name, group);
    }
    function add(group, name) {
        const key = (group === 'indexFields' ? 'field:' : 'owner:') + name;
        expect(
            /^[A-Za-z_]\w*$/.test(name) && !Object.hasOwn(Object.prototype, name) && !used.has(key),
            'duplicate or invalid ' + name,
        );
        used.add(key);
        (result[group] ??= []).push(name);
    }
    const take = (n) => {
        const tag = tags.get(n.start);
        tags.delete(n.start);
        return tag;
    };
    for (const m of entity?.body.body ?? []) {
        if (!tags.has(m.start)) continue;
        const tag = take(m);
        expect(
            fieldCodes.includes(tag) &&
                m.type === 'PropertyDefinition' &&
                !m.static &&
                !m.computed &&
                m.key.type === 'Identifier',
            'entity field',
        );
        if (tag === 'i32') add('indexFields', m.key.name);
        else (result.fieldTypes ??= Object.create(null))[m.key.name] = tag;
    }
    for (const m of owner.body.body) {
        if (m.static || m.type !== 'MethodDefinition' || m.key.type !== 'Identifier') continue;
        const tag = take(m);
        if (tag === 'host') {
            expect(
                m.kind === 'method' &&
                    !roots.has(m) &&
                    !m.value.async &&
                    !m.value.generator &&
                    owner.body.body.filter((x) => (x.key?.name ?? x.key?.value) === m.key.name && !x.static).length ===
                        1,
                'host',
            );
            add('host', m.key.name);
        } else if (tag === 'output f32') {
            expect(roots.has(m), 'output requires optimize');
            (result.floatOutputs ??= []).push(m.key.name);
        } else if (tag) {
            expect(m.kind === 'constructor' && tag.startsWith('defaults '), 'method ' + tag);
            result.constructorDefaults = defaults(m, tag.slice(9));
        }
        if (m.kind !== 'constructor' && tag !== 'host') continue;
        walk(m.value.body, (n) => {
            if (/Function|Class/.test(n.type)) return false;
            if (!tags.has(n.start)) return;
            const t = take(n);
            if (t?.startsWith('array ') && n.type === 'ForOfStatement') {
                const k = n.left.declarations?.[0]?.id,
                    a = n.body.expression,
                    l = a?.left;
                expect(
                    m.kind === 'constructor' &&
                        k?.type === 'Identifier' &&
                        n.right.type === 'ArrayExpression' &&
                        n.right.elements.length &&
                        a?.type === 'AssignmentExpression' &&
                        a.operator === '=' &&
                        l.computed &&
                        l.object.type === 'ThisExpression' &&
                        l.property.name === k.name,
                    'array keys',
                );
                (result.keyLoops ??= []).push(n.start);
                storage(
                    n.right.elements.map((v) => {
                        expect(typeof v?.value === 'string', 'array key');
                        return v.value;
                    }),
                    a.right,
                    t,
                );
                return;
            }
            const a = n.expression,
                l = a?.left;
            expect(
                n.type === 'ExpressionStatement' &&
                    a?.type === 'AssignmentExpression' &&
                    a.operator === '=' &&
                    !l.computed &&
                    l.object?.type === 'ThisExpression' &&
                    l.property.type === 'Identifier',
                'assignment',
            );
            const name = l.property.name;
            if (t === 'i32') add('indexState', name);
            else {
                expect(m.kind === 'constructor' && (t.startsWith('array ') || t === 'stack i32'), 'storage');
                if (t.startsWith('array ')) storage([name], a.right, t);
                else add('stacks', name);
            }
        });
    }
    expect(!tags.size, 'detached contract');
    if (result.arrays) {
        result.arrays = groups.flatMap((g) => g.keys.concat(g.derived.sort())).concat(external.sort());
    }
    return result;
}
// Never pass an external ABI to the backend, even for an unmarked file.
function flags(input = {}) {
    const result = Object.create(null);
    if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input)))
        throw Error('Unsupported WASM options');
    for (const key of Reflect.ownKeys(input)) {
        if (!['precision', 'lifetime', 'windows', 'indexFlow'].includes(key) || typeof input[key] !== 'boolean')
            throw Error('Unsupported WASM option ' + String(key) + '; use @bloom annotations');
        result[key] = input[key];
    }
    return result;
}
function resolve(ir) {
    const c = ir.scope.contracts ?? {};
    for (const view of ir.arrays ?? []) {
        const type = c.arrayTypes?.[view.name];
        expect(
            (!type || view.type === byCode[type]) &&
                !c.stacks?.includes(view.name) &&
                !c.indexState?.includes(view.name),
            'conflicting typed view ' + view.name,
        );
    }
    const outputs = Object.create(null),
        outputLimits = Object.create(null);
    for (const m of ir.scope.roots)
        if (c.floatOutputs?.includes(m.key.name)) {
            const { count, limit } = width(m, ir.layout.key);
            outputs[m.key.name] = count;
            outputLimits[m.key.name] = limit;
        }
    return { ...c, outputs, outputLimits };
}
module.exports = { collect, resolve, flags };
