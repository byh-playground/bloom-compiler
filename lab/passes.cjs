const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const { example, options } = require('./slime.cjs');
const { build } = require('../wasm/build.cjs');
const { compile, ProgramIR } = require('../compiler.cjs');
const { selectWorld } = require('../wasm/select.cjs');
const input = require('./replay.cjs');
function runner(b) {
    const out = new Float32Array(b.cap * 6);
    return {
        b,
        out,
        tick(t) {
            input(b, t);
            b.step();
            return b.pack(out);
        },
    };
}
async function load(file) {
    const { createBattle } = await import(pathToFileURL(file + '.mjs'));
    const mod = new WebAssembly.Module(fs.readFileSync(file + '.wasm'));
    return (n) => {
        const b = createBattle(mod, n);
        assert(b.columns, 'unexpected fallback');
        return runner(b);
    };
}
function metrics(values) {
    const sorted = values.toSorted((a, b) => a - b);
    return [0.5, 0.95].map((q) => Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(3)));
}
async function main(dir) {
    const ir = new ProgramIR(example);
    const JS = new Function(compile(ir).code + ';return Battle')();
    const engines = { js: (n) => runner(new JS(n, 0, [0, 0, 0], 0)) };
    if (process.env.BLOOM_REFERENCE)
        engines.dedicated = await load(path.resolve(process.env.BLOOM_REFERENCE, 'dist/wasm/slime'));
    let plan;
    if (process.env.BLOOM_PREVIOUS)
        engines.previous = await load(path.resolve(process.env.BLOOM_PREVIOUS, 'dist/wasm/slime'));
    for (const [name, precision, lifetime] of [
        ['base', false, false],
        ['precision', true, false],
        ['lifetime', false, true],
        ['both', true, true],
    ]) {
        if (process.argv.includes('--focus') && name !== 'both') continue;
        const dest = path.join(dir, name);
        const { manifest } = build(ir, dest, {
            ...options,
            entryPoints: precision ? options.entryPoints : undefined,
            precision,
            lifetime,
        });
        assert.equal(manifest.passes.precision, precision);
        assert.equal(manifest.passes.lifetime, lifetime);
        if (name === 'both') plan = manifest.plan;
        engines[name] = await load(path.join(dest, 'game'));
    }
    const bench = process.argv.includes('--bench');
    const n = bench || process.argv.includes('--large') ? 50000 : 500;
    const begin = performance.now();
    const selection = selectWorld(
        { js: () => engines.js(n), wasm: () => engines.both(n) },
        ({ b, out }, t, measure) => {
            measure('input', () => input(b, t));
            measure('step', () => b.step());
            const size = measure('pack', () => b.pack(out));
            return [
                size,
                b.ally,
                b.enemy,
                b.tick,
                b.kills,
                b.count,
                out.subarray(0, size * 6),
                Int32Array.from(b.free),
            ];
        },
        { plan, size: n * 2 },
    );
    assert(selection.report.match);
    console.log('selection ms', performance.now() - begin, JSON.stringify(selection.report));
    engines.auto = () => selection.create();
    const names = Object.keys(engines);
    const samples = names.map(() => []);
    function run(size, ticks, r) {
        const states = names.map((k) => engines[k](size));
        for (let t = 0; t < ticks; t++) {
            const counts = [];
            for (let j = 0; j < names.length; j++) {
                const i = (j + t + r + names.length) % names.length;
                const start = performance.now();
                counts[i] = states[i].tick(t);
                if (r >= 0) samples[i].push(performance.now() - start);
            }
            if (!bench) {
                const bytes = (s) => Buffer.from(s.out.buffer, 0, counts[0] * 24);
                const reference = bytes(states[0]);
                for (let i = 1; i < names.length; i++) {
                    const state = states[i],
                        label = names[i] + ' tick ' + t;
                    assert.equal(counts[i], counts[0], label);
                    assert(reference.equals(bytes(state)), label);
                    for (const key of ['tick', 'kills', 'ally', 'enemy', 'count'])
                        assert.equal(state.b[key], states[0].b[key], label + ' ' + key);
                    assert.deepEqual(Array.from(state.b.free), states[0].b.free, label);
                }
            }
            if (size === 50000 && t === 319) for (const count of counts) assert.equal(count, 90373);
        }
    }
    if (bench) {
        run(n, 30, -1);
        for (let r = 0; r < 3; r++) run(n, 320, r);
        console.log(Object.fromEntries(names.map((k, i) => [k, metrics(samples[i])])));
    } else {
        run(n, 320, 0);
        console.log('320 ticks matched', names);
    }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-passes-'));
main(dir)
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    });
