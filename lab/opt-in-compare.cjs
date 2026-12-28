const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { example } = require('./slime.cjs');
const input = require('./replay.cjs');
const { compile } = require('../compiler.cjs');
const root = path.resolve(process.env.BLOOM_BASELINE);
const original = fs.readFileSync(path.join(root, 'examples/slime.js'), 'utf8');
const strip = (s) => s.replace(/^ *\/\*\* @bloom [^\n]*? \*\/\n/gm, '');
assert.equal(example, original);
const html = 'lab/BLOOM-Slime-Horde-v0.2-ABC.html';
assert.equal(
    strip(fs.readFileSync(path.join(__dirname, '..', html), 'utf8')),
    strip(fs.readFileSync(path.join(root, html), 'utf8')),
);
assert.equal(compile(strip(original)).code, strip(original));
const previous = require(path.join(root, 'compiler.cjs')).compile(original);
const next = compile(example);
assert.equal(previous.report.mode, 'columns');
assert.equal(next.report.mode, 'columns');
assert.equal(strip(next.code), strip(previous.code));
async function wasm(b, src, dir) {
    const { adapter, module } = b.build(src, dir, {}, 'slime');
    const { createBattle } = await import(pathToFileURL(adapter));
    return {
        binary: fs.readFileSync(path.join(dir, 'slime.wasm')),
        make: (n) => {
            const g = createBattle(module, n);
            assert(g.columns);
            return g;
        },
    };
}
function js(src) {
    const Battle = new Function(src + ';return Battle')();
    return (n) => new Battle(n, 0, [0, 0, 0], 0);
}
async function run(dir) {
    const old = await wasm(require(path.join(root, 'wasm/build.cjs')), original, path.join(dir, 'prev'));
    const current = await wasm(require('../wasm/build.cjs'), example, path.join(dir, 'now'));
    console.log(
        'Identical game source. Stripped JS identical. WASM byte identical:',
        old.binary.equals(current.binary),
    );
    const engines = {
        original: js(original),
        previousJS: js(previous.code),
        optInJS: js(next.code),
        previousWasm: old.make,
        optInWasm: current.make,
    };
    const pair = process.argv.includes('--pair');
    if (pair || process.argv.includes('--mixed')) {
        // Exercise the view path separately. The two primary builds still use identical files.
        const mixed = example.replace('@bloom array i32', '@bloom array f64');
        assert.equal(strip(mixed), strip(original));
        engines.previousMixedWasm = (
            await wasm(require(path.join(root, 'wasm/build.cjs')), mixed, path.join(dir, 'previous-mixed'))
        ).make;
        const test = await wasm(require('../wasm/build.cjs'), mixed, path.join(dir, 'mixed'));
        const probe = test.make(10);
        assert(probe.tech instanceof Float64Array && probe.next instanceof Int32Array);
        engines.mixedWasm = test.make;
    }
    if (pair) {
        for (const name of Object.keys(engines)) {
            if (name !== 'optInWasm' && name !== 'mixedWasm') delete engines[name];
        }
    }
    const times = Object.keys(engines).map(() => []);
    for (let r = 0; r < (pair ? 5 : 3); r++) {
        global.gc?.();
        const states = Object.values(engines).map((make) => {
            const g = make(50000);
            const out = new Float32Array(6 * g.cap);
            const tick = new Function('g', 'input', 'out', 'return t=>{input(g,t);g.step();return g.pack(out)}')(
                g,
                input,
                out,
            );
            return { g, out, tick };
        });
        for (let t = 0; t < 320; t++) {
            for (let j = 0; j < states.length; j++) {
                const i = (j + t + r) % states.length,
                    s = states[i],
                    start = performance.now();
                s.count = s.tick(t);
                if (t >= 30) times[i].push(performance.now() - start);
            }
            const [ref, ...others] = states;
            const bytes = (s) => Buffer.from(s.out.buffer, 0, s.count * 24);
            for (const s of others) {
                assert.equal(s.count, ref.count);
                assert(bytes(ref).equals(bytes(s)), 'pack ' + t);
                for (const k of ['tick', 'ally', 'enemy', 'count', 'kills']) assert.equal(s.g[k], ref.g[k], k);
                assert.equal(s.g.free.length, ref.g.free.length);
                const free = s.g.free;
                for (let k = 0; k < ref.g.free.length; k++) assert.equal(free[k], ref.g.free[k]);
            }
        }
        console.log('Matched', r + 1, states[0].count);
    }
    for (const [i, name] of Object.keys(engines).entries()) {
        const samples = times[i].sort((a, b) => a - b);
        console.log(
            name,
            samples.length,
            ...[0.5, 0.95].map((q) => samples[Math.ceil(samples.length * q) - 1].toFixed(3)),
        );
    }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-diff-'));
run(dir)
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
