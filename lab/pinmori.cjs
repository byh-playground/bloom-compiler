const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { build } = require('../wasm/build.cjs');
async function main() {
    const source = fs.readFileSync(process.argv[2], 'utf8');
    const original = new vm.SourceTextModule(source);
    // None of the four selected methods uses the imported deterministic math service.
    await original.link(
        () =>
            new vm.SyntheticModule(['deterministicMath'], function () {
                this.setExport(
                    'deterministicMath',
                    new Proxy(
                        {},
                        {
                            get() {
                                throw Error('Unexpected dependency');
                            },
                        },
                    ),
                );
            }),
    );
    await original.evaluate();
    const js = original.namespace.ActorMotion;
    const kernels = ['jumpHeight', 'launchSpeed', 'vertical', 'airFactor'];
    const annotated = kernels.reduce(
        (s, k) => s.replace('static ' + k + '(', '/** @bloom optimize */ static ' + k + '('),
        source,
    );
    const { adapter, module } = build(annotated, path.join(__dirname, '../dist/motion'), {
        className: 'ActorMotion',
        kernels,
    });
    const { createActorMotion, createJS, executionPlan } = await import(pathToFileURL(adapter));
    const size = 100000,
        wasm = createActorMotion(module, size, 6);
    const array = () => new Float64Array(size);
    const distances = Float64Array.from({ length: size }, (_, i) => (i % 731) + i / size);
    const a = kernels.map(array),
        b = kernels.map(array);
    const durations = Float64Array.from({ length: size }, (_, i) => 10 + (i % 50) * 0.5);
    const [distance, elapsed, ...c] = wasm.buffers;
    distance.set(distances);
    elapsed.set(durations);
    function reference() {
        for (let i = 0; i < size; i++) a[0][i] = js.jumpHeight(distances[i]);
        for (let i = 0; i < size; i++) a[1][i] = js.launchSpeed(a[0][i]);
        for (let i = 0; i < size; i++) a[2][i] = js.vertical(a[0][i], a[1][i], durations[i]);
        for (let i = 0; i < size; i++) a[3][i] = js.airFactor(durations[i]);
    }
    function generated() {
        wasm.jumpHeight(b[0], distances);
        wasm.launchSpeed(b[1], b[0]);
        wasm.vertical(b[2], b[0], b[1], durations);
        wasm.airFactor(b[3], durations);
    }
    function resident() {
        wasm.jumpHeight(c[0], distance);
        wasm.launchSpeed(c[1], c[0]);
        wasm.vertical(c[2], c[0], c[1], elapsed);
        wasm.airFactor(c[3], elapsed);
    }
    reference();
    const start = performance.now();
    const batches = createJS(js);
    const fixtures = {
        jumpHeight: { inputs: [distances], length: size },
        launchSpeed: { inputs: [a[0]], length: size },
        vertical: { inputs: [a[0], a[1], durations], length: size },
        airFactor: { inputs: [durations], length: size },
    };
    const { selectBatches } = require('../wasm/select.cjs');
    const full = selectBatches(batches, wasm, fixtures);
    const cold = performance.now();
    const measured = selectBatches(batches, wasm, fixtures, { plan: executionPlan });
    const hit = performance.now();
    const { api, report } = selectBatches(batches, wasm, fixtures, { plan: executionPlan });
    console.log('full/cold/cache ms', cold - start, hit - cold, performance.now() - hit, report);
    for (const key of kernels) {
        assert(full.report[key].match && measured.report[key].match);
        assert.equal(report[key].source, 'cache');
    }
    for (const r of Object.values(report)) assert(r.match);
    function run(engine, rows) {
        engine.jumpHeight(rows[0], distances);
        engine.launchSpeed(rows[1], rows[0]);
        engine.vertical(rows[2], rows[0], rows[1], durations);
        engine.airFactor(rows[3], durations);
    }
    const d = kernels.map(array),
        e = kernels.map(array);
    const automatic = () => run(api, d),
        jsBatch = () => run(batches, e);
    const samples = [[], [], [], [], []];
    for (let t = -60; t < 320; t++) {
        distance[0] = distances[0] = t + 60;
        elapsed[0] = durations[0] = t + 65;
        for (let j = 0; j < 5; j++) {
            const i = (j + t + 60) % 5;
            const fn = [reference, generated, resident, jsBatch, automatic][i];
            const start = performance.now();
            fn();
            if (t >= 0) samples[i].push(performance.now() - start);
        }
        for (let k = 0; k < 4; k++)
            for (const v of [b[k], c[k], d[k], e[k]])
                assert(
                    Buffer.from(a[k].buffer).equals(Buffer.from(v.buffer, v.byteOffset, v.byteLength)),
                    kernels[k] + ' ' + t,
                );
    }
    for (const values of samples) {
        values.sort((x, y) => x - y);
        console.log(values[159], values[303]);
    }
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
