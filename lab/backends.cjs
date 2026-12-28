const { ProgramIR, compile } = require('../compiler.cjs');
const { build, example } = require('../wasm/build.cjs');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const input = require('../wasm/replay.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function variants(ir) {
    const engines = {};
    for (const [key, ranges, lifetime] of [
        ['base', false, false],
        ['range', true, false],
        ['life', false, true],
        ['both', true, true],
    ]) {
        const result = compile(ir, { ranges, lifetime });
        assert.equal(result.report.mode, 'columns');
        assert(result.report.numeric);
        assert.deepEqual(result.report.ir, ir.summary());
        engines[key] = result;
    }
    return engines;
}
function runner(code) {
    // Keep independent call sites for each generated class.
    return new Function(code + ';return (' + factory.toString() + ')(Battle)')();
}
function factory(Battle) {
    return function (n) {
        const b = new Battle(n, 0, [0, 0, 0], 0);
        const out = new Float32Array(b.cap * 6);
        return {
            b,
            out,
            tick(t, input) {
                input(b, t);
                b.step();
                return b.pack(out);
            },
        };
    };
}
async function main(dir) {
    const ir = new ProgramIR(example);
    const variantsByName = variants(ir);
    const w = build(ir, dir);
    assert.deepEqual(w.manifest.ir, ir.summary());
    const { createBattle } = await import(pathToFileURL(w.adapter));
    const engines = { original: runner(example) };
    for (const [key, result] of Object.entries(variantsByName)) engines[key] = runner(result.code);
    engines.wasm = (n) => {
        const b = createBattle(w.module, n);
        assert(b.columns);
        const out = new Float32Array(b.cap * 6);
        return {
            b,
            out,
            tick(t, input) {
                input(b, t);
                b.step();
                return b.pack(out);
            },
        };
    };
    const keys = Object.keys(engines);
    const run = (n, ticks, offset, check) => {
        const states = keys.map((k) => engines[k](n)),
            times = keys.map(() => []);
        global.gc?.();
        for (let t = 0; t < ticks; t++) {
            const counts = [];
            for (let j = 0; j < keys.length; j++) {
                const i = (offset + t + j) % keys.length;
                const state = states[i];
                const start = check ? 0 : performance.now();
                counts[i] = state.tick(t, input);
                if (!check) times[i].push(performance.now() - start);
            }
            if (check) {
                const bytes = (s) => Buffer.from(s.out.buffer, 0, counts[0] * 24);
                const reference = bytes(states[0]);
                for (let i = 1; i < states.length; i++) {
                    const s = states[i],
                        label = keys[i] + ' tick ' + t;
                    assert.equal(counts[i], counts[0], label);
                    assert(reference.equals(bytes(s)), label);
                    for (const f of ['tick', 'count', 'ally', 'enemy', 'kills'])
                        assert.equal(s.b[f], states[0].b[f], label + ' ' + f);
                    assert.deepEqual(Array.from(s.b.free), states[0].b.free, label);
                }
            }
            if (n === 50000 && t === 319) for (const size of counts) assert.equal(size, 90373);
        }
        return times;
    };
    if (!process.argv.includes('--bench')) {
        run(process.argv.includes('--large') ? 50000 : 500, 320, 0, true);
        console.log('Matched 320 snapshots, counters and free lists:', keys);
        return;
    }
    run(5000, 200, 0, false);
    const samples = keys.map(() => []);
    const metrics = (a) => {
        const sorted = a.toSorted((a, b) => a - b);
        return [0.5, 0.95].map((p) => Number(sorted[Math.ceil(a.length * p) - 1].toFixed(3)));
    };
    for (let round = 0; round < 3; round++) {
        const times = run(50000, 320, round * 2, false);
        for (const [i, a] of times.entries()) samples[i].push(...a);
        console.log(round, JSON.stringify(times.map(metrics)));
    }
    console.log('p50/p95 ms', Object.fromEntries(keys.map((k, i) => [k, metrics(samples[i])])));
}
if (require.main === module) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-ir-'));
    main(dir)
        .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
        .catch((e) => {
            console.error(e);
            process.exitCode = 1;
        });
}
module.exports = { variants };
