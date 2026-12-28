const { directives } = require('../scope.cjs');
const { walk } = require('../ast.cjs');
// Read numeric static methods directly from an ES module. Never evaluate imports.
class StaticIR {
    constructor(source, { className, kernels }, scope = directives(source)) {
        this.source = source;

        if (!scope?.isStatic || (className && scope.owner.id.name !== className))
            throw Error('Unsupported kernel selection: expected @bloom optimize');
        const { owner } = scope;
        kernels ??= scope.names;
        if (!kernels.length || kernels.some((k) => !scope.names.includes(k)))
            throw Error('Unsupported unmarked kernel');
        this.scope = scope;
        this.layout = { owner };
        this.methods = new Map();
        this.fields = new Map();
        this.operations = new Map();
        this.constants = new Map();
        for (const n of owner.body.body) {
            if (!n.static || n.computed || n.key?.type !== 'Identifier') continue;
            if (n.type === 'PropertyDefinition' && Number.isFinite(n.value?.value))
                this.constants.set(n.key.name, n.value.value);
            if (n.type === 'MethodDefinition' && kernels.includes(n.key.name))
                this.methods.set(n, { name: n.key.name, node: n, entity: false, parents: new WeakMap() });
        }
        if (kernels.some((k) => ![...this.methods.values()].some((e) => e.name === k)))
            throw Error('Unknown numeric kernel');
        for (const { node, parents } of this.methods.values())
            walk(node.value, (n, p) => {
                parents.set(n, p);
                if (
                    n.type === 'MemberExpression' &&
                    n.object.type === 'ThisExpression' &&
                    (p.left === n ||
                        (p.argument === n && p.type === 'UpdateExpression') ||
                        !this.constants.has(n.property.name))
                )
                    throw Error('Unsupported static state');
            });
    }
    summary() {
        return {
            version: 1,
            owner: this.layout.owner.id.name,
            kernels: [...this.methods.values()].map((e) => e.name),
            constants: Object.fromEntries(this.constants),
        };
    }
}
function batches(table) {
    return [...table.values()]
        .map((s) => {
            if (s.result !== 'f64' || s.signature.some((t) => t !== 'f64')) throw Error('Unsupported batch signature');
            const args = s.signature.map((_, i) => 'self.grid[a' + i + '][i]');
            const params = s.signature.map((_, i) => 'a' + i + ':usize').join(',');
            return (
                '#[no_mangle] extern "C" fn batch_' +
                s.key +
                '(&mut self,n:usize,out:usize,' +
                params +
                '){for i in 0..n{let v=self.' +
                s.key +
                '(' +
                args.join(',') +
                ');self.grid[out][i]=v;}}'
            );
        })
        .join('\n');
}
function batchFactory(manifest) {
    return function create(module, capacity, resident = 0) {
        if (!Number.isSafeInteger(capacity) || capacity <= 0) throw RangeError('Invalid capacity');
        const m = new WebAssembly.Instance(module, { env: Math }).exports;
        const w = m.init(1, 0, 0);
        const count = Math.max(...manifest.abi.exports.map((e) => e.signature.length));
        if (!Number.isSafeInteger(resident) || resident < 0) throw RangeError('Invalid resident count');
        const ptrs = Array.from({ length: count + 1 + resident }, () => m.add_array(w, capacity));
        const views = ptrs.map((p) => new Float64Array(m.memory.buffer, p, capacity));
        const api = { buffers: views.slice(count + 1) };
        // Only full resident views can bypass copying. Equal byte ranges
        // may be represented by different subarray objects.
        const ids = new Map(api.buffers.map((view, i) => [view.byteOffset, count + 1 + i]));
        const residentId = (v) =>
            v instanceof Float64Array && v.buffer === m.memory.buffer && v.length === capacity
                ? ids.get(v.byteOffset)
                : undefined;
        for (const s of manifest.abi.exports) {
            api[s.name] = (out, ...inputs) => {
                if (!(out instanceof Float64Array) || out.length > capacity || inputs.length > s.signature.length)
                    throw RangeError('Invalid output or arity');
                const slots = [];
                const fn = m['batch_' + s.key],
                    dest = residentId(out) ?? s.signature.length;
                let forwardAlias = false;
                for (let i = 0; i < s.signature.length; i++) {
                    const a = inputs[i] === undefined ? manifest.abi.defaults[s.name][i] : inputs[i];
                    if (typeof a !== 'number' && (!(a instanceof Float64Array) || a.length !== out.length))
                        throw TypeError('Invalid batch input');
                    inputs[i] = a;
                    if (
                        typeof a !== 'number' &&
                        a.buffer === out.buffer &&
                        out.byteOffset > a.byteOffset &&
                        out.byteOffset < a.byteOffset + a.byteLength
                    )
                        forwardAlias = true;
                    slots.push(residentId(a) ?? i);
                }
                // A write can affect a later input row. Keep the exact JS
                // iteration order; never snapshot a shifted alias up front.
                if (forwardAlias) {
                    const scratch = s.signature.map((_, i) => i);
                    for (let row = 0; row < out.length; row++) {
                        for (let i = 0; i < inputs.length; i++)
                            views[i][0] = typeof inputs[i] === 'number' ? inputs[i] : inputs[i][row];
                        fn(w, 1, s.signature.length, ...scratch);
                        out[row] = views[s.signature.length][0];
                    }
                    return out;
                }
                for (let i = 0; i < inputs.length; i++) {
                    const a = inputs[i];
                    if (slots[i] !== i) continue;
                    if (typeof a === 'number') views[i].fill(a, 0, out.length);
                    else views[i].set(a);
                }
                fn(w, out.length, dest, ...slots);
                if (dest !== s.signature.length) return out;
                out.set(views[dest].subarray(0, out.length));
                return out;
            };
        }
        return api;
    };
}
module.exports = { StaticIR, batches, batchFactory };

// Generate a fixed-arity JS loop alongside the Rust batch. The original class
// supplies its own defaults and static constants, including the JS fallback.
function javascriptBatches(manifest) {
    return (
        'export function createJS(Owner){return {' +
        manifest.abi.exports
            .map((s) => {
                const names = s.signature.map((_, i) => 'a' + i);
                const args = names.map(
                    (a) => 'typeof ' + a + '==="number"||' + a + '===undefined?' + a + ':' + a + '[i]',
                );
                const specialized = names
                    .flatMap((_, i) => {
                        const count = i + 1;
                        if (manifest.abi.defaults[s.name].slice(count).some((v) => v === null)) return [];
                        const pattern = names
                            .map((name, j) => (j < count ? name + ' instanceof Float64Array' : name + '===undefined'))
                            .join('&&');
                        return [
                            'if(' +
                                pattern +
                                '){for(let i=0;i<out.length;i++)out[i]=Owner.' +
                                s.name +
                                '(' +
                                names
                                    .slice(0, count)
                                    .map((a) => a + '[i]')
                                    .join(',') +
                                ');return out;}',
                        ];
                    })
                    .join('');
                return (
                    s.name +
                    '(out,' +
                    names.join(',') +
                    '){' +
                    names
                        .map(
                            (a, i) =>
                                'if(!(' +
                                (manifest.abi.defaults[s.name][i] !== null ? a + '===undefined||' : '') +
                                'typeof ' +
                                a +
                                '==="number"||(' +
                                a +
                                ' instanceof Float64Array&&' +
                                a +
                                '.length===out.length)))throw TypeError("Invalid batch input");',
                        )
                        .join('') +
                    specialized +
                    'for(let i=0;i<out.length;i++)out[i]=Owner.' +
                    s.name +
                    '(' +
                    args.join(',') +
                    ');return out;}'
                );
            })
            .join(',') +
        '}}'
    );
}
module.exports.javascriptBatches = javascriptBatches;
