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

function observeWrite(e, p) {
    if (p.type === 'AssignmentExpression') {
        if (p.operator === '=') e.observe(p.right);
        else if (['&&=', '||=', '??='].includes(p.operator)) e.reason = 'short-circuit assignment';
        else if (['&=', '|=', '^=', '<<=', '>>='].includes(p.operator)) e.values.push(-2147483648, 2147483647);
        else e.double = true;
    } else if (p.type === 'UpdateExpression')
        e.updates.add((p.prefix ? 'pre' : 'post') + (p.operator === '++' ? 'Inc' : 'Dec'));
    else e.reason = 'possible indirect assignment';
}
module.exports = { Evidence, observeWrite };
