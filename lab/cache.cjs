const assert = require('node:assert/strict');
const { selectWorld, selectBatches } = require('../wasm/select.cjs');
const { WasmBackend } = require('../wasm/emit.cjs');
const { example, options } = require('./slime.cjs');
const { passes } = new WasmBackend(options).generate(example);
assert.equal(passes.windows, 1);
assert(passes.indexFlow > 0);
assert.equal(new WasmBackend({ ...options, windows: false, indexFlow: false }).generate(example).passes.windows, 0);
assert.equal(new WasmBackend(options).generate(example.replace('b = j;', 'b = j; g[k]=j;')).passes.windows, 0);
const data = new Map();
const storage = { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
const model = { jsPerRow: 100, wasmPerRow: 60, transferPerRow: 50, boundary: 512 };
let clock = 0,
    runs = 0,
    fail = false,
    delta = 0;
const plan = { version: 1, kind: 'world', id: 'fixture', model: { ...model, transferPerRow: 0 } };
const config = { plan, size: 1000, device: 'a', storage, now: () => clock };
const factories = {
    js: () => ({ cost: 2, value: 0 }),
    wasm: () => {
        if (fail) throw Error('disabled');
        return { cost: 1, value: delta };
    },
};
const replay = (g, t, measure) =>
    measure('step', () => {
        runs++;
        clock += g.cost;
        return [t, new Uint8Array([1, 2, g.value])];
    });
const select = (extra = {}) => selectWorld(factories, replay, { ...config, ...extra });
assert.equal(select().report.backend, 'wasm');
assert.equal(runs, 8);
assert.equal(select().report.source, 'cache');
assert.equal(runs, 8);
const key = [...data.keys()][0];
for (const change of [
    { refresh: true },
    { device: 'b' },
    { variant: 'alt' },
    { size: 999 },
    { plan: { ...plan, id: 'rebuild' } },
    { margin: 0.2 },
    { samples: 7 },
])
    assert.equal(select(change).report.source, 'measurement');
for (const bad of [
    '{',
    JSON.stringify({ ...JSON.parse(data.get(key)), saved: 1 }),
    JSON.stringify({ ...JSON.parse(data.get(key)), report: { match: true, backend: 'wasm', js: 0, wasm: 1 } }),
]) {
    data.set(key, bad);
    assert.equal(select().report.source, 'measurement');
}
const cached = select();
fail = true;
assert.equal(cached.create().cost, 2);
assert(!data.has(key));
assert.equal(select().report.match, false);
fail = false;
delta = 1;
assert.equal(select().report.match, false);
assert(!data.has(key));
delta = 0;
assert.equal(
    select({
        storage: new Proxy(
            {},
            {
                get() {
                    throw Error('disabled');
                },
            },
        ),
    }).report.match,
    true,
);
assert.throws(() => select({ samples: 0 }), RangeError);
const input = new Float64Array(1000);
const batch = { ...config, plan: { ...plan, kind: 'batch', methods: { one: model } } };
const js = {
    one(out) {
        clock += 1;
        out[0] = 1;
    },
};
const wasm = {
    buffers: [],
    one(out) {
        clock += 2;
        out[0] = 1;
    },
};
const run = () => selectBatches(js, wasm, { one: { inputs: [input], length: 1000 } }, batch).report.one;
assert.equal(run().source, 'measurement');
assert.equal(run().source, 'cache');
wasm.buffers.push(input);
const measured = run();
assert.equal(measured.source, 'measurement');
assert.equal(measured.prediction.backend, 'wasm');
assert.equal(measured.backend, 'js');
assert.equal(run().source, 'cache');
console.log('Device plans, fallback, invalidation and lowering guards matched');
