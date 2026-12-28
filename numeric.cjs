'use strict';
const { parseJS, walk, apply } = require('./ast.cjs');

// Input is the compiler's lowered program. $bc is reserved, so every indexed
// column reference has a known origin, including calls specialized from helpers.
function column(node) {
    if (node?.type !== 'MemberExpression' || !node.computed) return;
    const base = node.object;
    if (base.type === 'Identifier' && base.name.startsWith('$bcCol_')) return base.name.slice(7);
    if (base.object?.property?.name === '$bcData') return base.property.name;
}

class Evidence {
    values = [];
    unknown = 0;
    rounded = false;
    double = false;
    updates = new Set();
    reason = '';
    observe(n) {
        if (n.type === 'ConditionalExpression') {
            this.observe(n.consequent);
            this.observe(n.alternate);
        } else if (n.type === 'AssignmentExpression' && n.operator === '=') this.observe(n.right);
        else if (n.type === 'Literal') {
            if (typeof n.value === 'number') this.values.push(n.value);
            else this.reason = 'non-number literal';
        } else if (n.type === 'UnaryExpression' && n.operator === '-' && typeof n.argument.value === 'number')
            this.values.push(-n.argument.value);
        else if (
            n.type === 'CallExpression' &&
            n.callee.object?.name === 'Math' &&
            !n.callee.computed &&
            n.callee.property.name === 'fround'
        )
            this.rounded = true;
        else if (n.type === 'BinaryExpression' && ['|', '&', '^', '<<', '>>'].includes(n.operator))
            this.values.push(-2147483648, 2147483647);
        else if (n.type === 'BinaryExpression' && ['+', '-', '*', '/', '**'].includes(n.operator)) this.double = true;
        else if (
            [
                'ObjectExpression',
                'ArrayExpression',
                'FunctionExpression',
                'ArrowFunctionExpression',
                'TemplateLiteral',
            ].includes(n.type)
        )
            this.reason = 'non-number expression';
        else this.unknown++;
    }
    decide() {
        const all = this.values;
        if (this.reason) return { type: 'Array', reason: this.reason };
        let type;
        if (this.double || all.some((v) => !Object.is(Math.fround(v), v) && !Object.is(v | 0, v)))
            type = 'Float64Array';
        else if (this.rounded || all.some((v) => !Object.is(v | 0, v)))
            type = all.every((v) => Object.is(Math.fround(v), v)) ? 'Float32Array' : 'Float64Array';
        else if (all.every((v) => v >= 0 && v <= 255) && (!this.unknown || all.some((v) => v > 0))) type = 'Uint8Array';
        else type = 'Int32Array';
        return { type, unknownWrites: this.unknown, rounded: this.rounded, guard: 'lossless or Array' };
    }
}

const invalid = {
    Uint8Array: '!Object.is(v & 255,v)',
    Int32Array: '!Object.is(v | 0,v)',
    Float32Array: '!Object.is(Math.fround(v),v)',
    Float64Array: 'false',
};

// Only literals and explicitly rounded expressions may skip a runtime range guard.
// The setter still resolves the array after the RHS has finished evaluating.
function exact(expr, type) {
    if (expr.type === 'ConditionalExpression') return exact(expr.consequent, type) && exact(expr.alternate, type);
    if (expr.type === 'CallExpression')
        return (
            expr.callee.object?.name === 'Math' &&
            expr.callee.property?.name === 'fround' &&
            !expr.callee.computed &&
            ['Float32Array', 'Float64Array'].includes(type)
        );
    if (expr.type === 'Literal') return typeof expr.value === 'number';
    return expr.type === 'UnaryExpression' && expr.operator === '-' && typeof expr.argument.value === 'number';
}

class NumericColumns {
    constructor(layout) {
        this.layout = layout;
        this.evidence = new Map([...layout.fields.keys()].map((k) => [k, new Evidence()]));
        for (const item of layout.entity.body.body)
            if (item.type === 'PropertyDefinition') this.evidence.get(item.key.name).observe(item.value);
    }
    analyze(src) {
        const owner = parseJS(src).body.find((n) => n.id?.name === this.layout.owner.id.name);
        const methods = owner.body.body.filter(
            (m) =>
                m.type === 'MethodDefinition' && (!m.key.name?.startsWith('$bc') || m.key.name.startsWith('$bcCall_')),
        );
        for (const method of methods)
            walk(method.value.body, (n, p) => {
                const e = this.evidence.get(column(n));
                if (!e) return;
                if (p.type === 'AssignmentExpression' && p.left === n) {
                    if (p.operator === '=') e.observe(p.right);
                    else if (['&&=', '||=', '??='].includes(p.operator)) e.reason = 'short-circuit assignment';
                    else if (['&=', '|=', '^=', '<<=', '>>='].includes(p.operator))
                        e.values.push(-2147483648, 2147483647);
                    else e.double = true;
                } else if (p.type === 'UpdateExpression')
                    e.updates.add((p.prefix ? 'pre' : 'post') + (p.operator === '++' ? 'Inc' : 'Dec'));
                else if (
                    [
                        'Property',
                        'RestElement',
                        'ArrayPattern',
                        'AssignmentPattern',
                        'ForOfStatement',
                        'ForInStatement',
                    ].includes(p.type)
                )
                    e.reason = 'possible indirect assignment';
            });
        this.report = Object.fromEntries([...this.evidence].map(([k, e]) => [k, e.decide()]));
        this.typed = new Set(Object.keys(this.report).filter((k) => this.report[k].type !== 'Array'));
        return { owner, methods };
    }
    // Read the current backing store on each access. A nested call can grow the
    // pool or widen a column between evaluation of the left and right operands.
    lower(src) {
        const { owner, methods } = this.analyze(src);
        if (!this.typed.size) return src;
        const text = (n) => src.slice(n.start, n.end);
        let temps;
        const render = (root) => {
            const patches = [];
            const replace = (n, v) => patches.push([n.start - root.start, n.end - root.start, v]);
            walk(root, (n) => {
                if (
                    n.type === 'VariableDeclaration' &&
                    n.declarations.length === 1 &&
                    n.declarations[0].id.name?.startsWith('$bcCol_') &&
                    this.typed.has(n.declarations[0].id.name.slice(7))
                ) {
                    replace(n, '');
                    return false;
                }
                const lhs =
                    n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null;
                const key = column(lhs);
                if (this.typed.has(key)) {
                    const row = text(lhs.property);
                    if (n.type === 'AssignmentExpression') {
                        if (n.operator !== '=') {
                            // Capture the reference and old value before the RHS, which can
                            // spawn more rows, recycle a slot or widen the same column.
                            const tmp = '$bcIndex' + temps.length;
                            temps.push(tmp);
                            const op = n.operator.slice(0, -1);
                            replace(
                                n,
                                '(' +
                                    tmp +
                                    '=' +
                                    row +
                                    ',this.#$bcPut_' +
                                    key +
                                    '(' +
                                    tmp +
                                    ',this.#$bcData.' +
                                    key +
                                    '[' +
                                    tmp +
                                    '] ' +
                                    op +
                                    ' (' +
                                    render(n.right) +
                                    ')))',
                            );
                            return false;
                        }
                        const known = exact(n.right, this.report[key].type);
                        replace(
                            n,
                            'this.#$bcPut_' +
                                key +
                                '(' +
                                row +
                                ',(' +
                                render(n.right) +
                                ')' +
                                (known ? ',true' : '') +
                                ')',
                        );
                    } else
                        replace(
                            n,
                            'this.#$bc' +
                                (n.prefix ? 'pre' : 'post') +
                                (n.operator === '++' ? 'Inc_' : 'Dec_') +
                                key +
                                '(' +
                                row +
                                ')',
                        );
                    return false;
                }
                const k = column(n);
                if (this.typed.has(k)) {
                    const index = n.property;
                    const optional =
                        index.type === 'LogicalExpression' && index.operator === '||' && index.right.value === 0;
                    replace(
                        n,
                        'this.#$bcData.' + k + '[' + (optional ? '(' + text(index.left) + '||-1)' : text(index)) + ']',
                    );
                    return false;
                }
            });
            return apply(text(root), patches);
        };
        const edits = methods.map((m) => {
            temps = [];
            const body = m.value.body;
            const output = render(body);
            return [body.start, body.end, temps.length ? '{let ' + temps.join(',') + ';' + output.slice(1) : output];
        });
        const runtime = owner.body.body.filter(
            (m) =>
                m.key?.type === 'PrivateIdentifier' &&
                m.key.name.startsWith('$bc') &&
                !m.key.name.startsWith('$bcCall_'),
        );
        edits.push([runtime[0].start, runtime.at(-1).end, this.layout.runtime(true) + this.runtime()]);
        return apply(src, edits);
    }
    runtime() {
        const keys = [...this.typed];
        const grow = [],
            setters = [],
            cases = [];
        for (const k of keys) {
            const type = this.report[k].type;
            grow.push(
                `if(!this.#$bcCapacity||!Array.isArray(d.${k})){const a=new ${type}(size);if(this.#$bcCapacity)a.set(d.${k});d.${k}=a;}`,
            );
            cases.push(`case '${k}':return this.#$bcPut_${k}(r,v);`);
            setters.push(`#$bcPut_${k}(r,v,known){
                let a=this.#$bcData.${k};
                if(!known&&(typeof v!=='number'||${invalid[type]})&&!Array.isArray(a))a=this.#$bcData.${k}=Array.from(a);
                a[r]=v;return v;
            }`);
            for (const op of this.evidence.get(k).updates) {
                const sign = op.endsWith('Inc') ? '++' : '--';
                setters.push(
                    `#$bc${op}_${k}(r){let v=this.#$bcData.${k}[r];const result=${op.startsWith('pre') ? sign + 'v' : 'v' + sign};this.#$bcPut_${k}(r,v);return result;}`,
                );
            }
        }
        return `
          #$bcCapacity=0;
          #$bcGrow(r,slots){
            const d=this.#$bcData,size=Math.max(r+1,this.#$bcCapacity*2,Math.min(slots+1,4096),16);
            ${grow.join('\n')}
            this.#$bcCapacity=size;
          }
          #$bcWrite(k,r,v){switch(k){${cases.join('\n')}default:this.#$bcData[k][r]=v;}}
          ${setters.join('\n')}
        `;
    }
}
module.exports = { NumericColumns };
