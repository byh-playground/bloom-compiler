const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { compile } = require('../compiler.cjs');
const { build, example } = require('./slime.cjs');
const { selectWorld } = require('../wasm/select.cjs');
const { fileCache } = require('../wasm/file-cache.cjs');
const input = require('./replay.cjs');

async function main(dir) {
    const { module, adapter } = build(example, dir);
    const { createBattle, executionPlan } = await import(pathToFileURL(adapter));
    const JS = new Function(compile(example).code + ';return Battle')();
    const n = process.argv.includes('--large') ? 50000 : 500;
    function wrap(b) {
        return { b, out: new Float32Array(b.cap * 6) };
    }
    const factories = {
        js: () => wrap(new JS(n, 0, [0, 0, 0], 0)),
        wasm: () => {
            const b = createBattle(module, n);
            assert(b.columns);
            return wrap(b);
        },
    };
    function replay({ b, out }, t, measure) {
        measure('input', () => input(b, t));
        measure('step', () => b.step());
        const size = measure('pack', () => b.pack(out));
        return [size, b.ally, b.enemy, b.tick, b.kills, b.count, out.subarray(0, size * 6), Int32Array.from(b.free)];
    }
    const results = { full: [], cold: [], hit: [] };
    let old;
    if (process.env.BLOOM_PREVIOUS) {
        const root = path.resolve(process.env.BLOOM_PREVIOUS);
        const file = path.join(root, 'dist/wasm/slime');
        const previous = await import(pathToFileURL(file + '.mjs'));
        const mod = new WebAssembly.Module(fs.readFileSync(file + '.wasm'));
        const { selectWorld: previousSelect } = require(path.join(root, 'wasm/select.cjs'));
        const PrevJS = new Function(
            require(path.join(root, 'compiler.cjs')).compile(example).code + ';return Battle',
        )();
        old = () =>
            previousSelect(
                { js: () => wrap(new PrevJS(n, 0, [0, 0, 0], 0)), wasm: () => wrap(previous.createBattle(mod, n)) },
                replay,
                { warmup: 12, samples: 23 },
            );
        results.previous = [];
    }
    const config = { plan: executionPlan, size: n * 2, variant: 'default' };
    function run(key, variant) {
        const settings = { ...config, storage: fileCache(path.join(dir, variant)) };
        global.gc?.();
        const start = performance.now();
        const { create, report } =
            key === 'previous'
                ? old()
                : selectWorld(factories, replay, key === 'full' ? { warmup: 12, samples: 23 } : settings);
        const decision = performance.now();
        const game = create();
        const snapshot = replay(game, 0, (_, fn) => fn());
        const first = performance.now();
        assert(report.match);
        if (key !== 'full' && key !== 'previous') assert.equal(report.source, key === 'hit' ? 'cache' : 'measurement');
        results[key].push([decision - start, first - start, report.backend]);
        return snapshot;
    }
    for (let r = 0; r < 3; r++) {
        const dest = 'device' + r;
        const prior = old && r % 2 === 0 ? run('previous', dest) : null;
        const ref = run(r === 0 ? 'cold' : 'full', dest);
        assert.deepEqual(run(r === 0 ? 'full' : 'cold', dest), ref);
        assert.deepEqual(run('hit', dest), ref);
        if (old) assert.deepEqual(prior ?? run('previous', dest), ref);
    }
    for (const [key, rows] of Object.entries(results)) {
        console.log(
            key,
            JSON.stringify(rows),
            'median ms',
            [0, 1].map((i) => rows.map((a) => a[i]).sort((a, b) => a - b)[1]),
        );
    }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-start-'));
main(dir)
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    });
