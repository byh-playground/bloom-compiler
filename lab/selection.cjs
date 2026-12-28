const assert = require('node:assert/strict');
const { selectBatches, selectWorld } = require('../wasm/select.cjs');
const { WasmBackend } = require('../wasm/emit.cjs');
const { example, options } = require('./slime.cjs');
const { schema, passes } = new WasmBackend(options).generate(example);
assert.deepEqual(passes.bytes.sort(), ['cooldown', 'flash', 'kind']);
assert.equal(schema.mass, 'f32');
assert.equal(passes.cursors, 1);
assert.equal(passes.reverse, 1);
assert.equal(passes.links, 1);
assert.equal(passes.affine, 2);
assert.equal(new WasmBackend({ ...options, precision: false }).generate(example).schema.cooldown, 'f64');
assert.equal(
    new WasmBackend(options).generate(example.replace('if (actor.flash) actor.flash--', 'actor.flash--')).schema.flash,
    'f64',
);
assert.equal(
    new WasmBackend(options).generate(
        example.replace('actor.flash = this.#unit(j).flash = 4', 'actor.flash = this.#unit(j).flash = 301'),
    ).schema.flash,
    'f64',
);
assert.equal(
    new WasmBackend(options).generate(example.replace('    spawn(t,', '    /** @bloom optimize */ spawn(t,')).schema
        .kind,
    'f64',
);
assert.throws(() => new WasmBackend({ ...options, entryPoints: ['spawn'] }).generate(example), /unmarked/);
let clock = 0;
const config = { warmup: 1, samples: 5, now: () => clock };
const call =
    (cost, delta = 0) =>
    (out, v) => {
        clock += cost;
        out[0] = v + delta;
        return out;
    };
const fixture = { length: 1, inputs: [1] };
const js = { one: call(3), two: call(1), three: call(3), four: call(1), five: call(1) };
const wasm = {
    one: call(1),
    two: call(2),
    three: call(1, 1),
    four() {
        throw Error('trap');
    },
    five: call(0.99),
};
const choice = selectBatches(js, wasm, Object.fromEntries(Object.keys(js).map((k) => [k, fixture])), config);
assert.deepEqual(
    Object.values(choice.report).map((r) => r.backend),
    ['wasm', 'js', 'js', 'js', 'js'],
);
assert.equal(choice.api.three(new Float64Array(1), 4)[0], 4);
assert(!choice.report.three.match);
assert.equal(choice.report.four.error, 'trap');
const factories = { js: () => ({ n: 0, step: 10, draw: 1 }), wasm: () => ({ n: 0, step: 1, draw: 2 }) };
const selected = selectWorld(
    factories,
    (world, t, measure) => {
        measure('step', () => {
            clock += world.step;
            world.n++;
        });
        measure('draw', () => {
            clock += world.draw;
        });
        return [world.n, t];
    },
    config,
);
assert.equal(selected.report.backend, 'wasm');
assert.equal(selected.report.methods.draw.backend, 'js');
assert.equal(selected.create().n, 0);
assert.equal(selectWorld(factories, (w) => w.step, config).report.backend, 'js');
assert.equal(
    selectWorld(
        {
            ...factories,
            wasm() {
                throw Error('no module');
            },
        },
        () => 0,
        config,
    ).report.backend,
    'js',
);
assert.equal(selectWorld(factories, () => {}, config).report.backend, 'js');
console.log('Precision, lifetimes, dispatch, traps and cold-start state passed');
