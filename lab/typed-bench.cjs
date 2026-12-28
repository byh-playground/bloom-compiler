const assert = require('node:assert/strict');
const fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path');
const { pathToFileURL } = require('node:url');
const { build, compileRust } = require('../wasm/build.cjs');
const { example } = require('./slime.cjs'),
    input = require('./replay.cjs');
const keys = ['a', 'e', 'food', 'front', 'guard', 'next', 'queue', 'tech'];
const types = [...Array(6).fill(Int32Array), Uint16Array, Uint8Array];
const short = process.argv.includes('--check');
const n = short ? 250 : 50000;
const ticks = short ? 64 : 320;
const rounds = short ? 1 : 3;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-slime-'));
function specialist() {
    let rust = fs.readFileSync(path.join(dir, 'game.rs'), 'utf8');
    for (const name of ['near', 'build', 'mapTargets']) {
        const start = rust.indexOf('    #[inline(always)]\n    fn owner_' + name + '(');
        assert(start >= 0);
        const end = rust.indexOf('\n    }', start);
        assert(end > start);
        rust = rust.slice(0, start) + rust.slice(end + 6);
    }
    fs.writeFileSync(
        path.join(dir, 'manual.rs'),
        rust + fs.readFileSync(path.join(__dirname, 'slime-specialist.rs.in'), 'utf8'),
    );
    compileRust(dir, 'manual');
    return new WebAssembly.Module(fs.readFileSync(path.join(dir, 'manual.wasm')));
}
function state(g) {
    const out = new Float32Array(6 * g.cap);
    return {
        g,
        out,
        tick: new Function('g', 'input', 'out', 'return t=>{input(g,t);g.step();return g.pack(out)}')(g, input, out),
    };
}
function compare(ref, s, t) {
    assert.equal(s.count, ref.count);
    const bytes = (a) => Buffer.from(a.out.buffer, 0, a.count * 24);
    assert(bytes(ref).equals(bytes(s)), 'pack ' + t);
    for (const k of ['tick', 'ally', 'enemy', 'count', 'kills']) assert.equal(s.g[k], ref.g[k], k);
    const a = ref.g.free,
        b = s.g.free;
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i]);
    if (t % 80 === 0 || t === ticks - 1)
        for (const k of keys) {
            const x = ref.g[k],
                y = s.g[k];
            assert.equal(x.length, y.length);
            for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) assert.fail(k + ' ' + i + ' tick ' + t);
        }
}
async function run() {
    const src = example
        .replace(/array i32(?= \*\/\s*this.tech =)/, 'array u8')
        .replace(/array i32(?= \*\/\s*this.queue =)/, 'array u16');
    assert.equal(src.replace(/array (u8|u16)/g, 'array i32'), example);
    const { module: compiled, manifest: m, adapter } = build(src, dir);
    assert.deepEqual(m.abi.dense, keys.slice(0, 6));
    assert.deepEqual(m.abi.banks.own_u16, ['queue']);
    assert(m.passes.windows && m.passes.links && m.passes.indexFlow);
    const { createBattle } = await import(pathToFileURL(adapter));
    const manual = specialist();
    if (process.argv.includes('--methods'))
        return require('./method-bench.cjs')({ dir, adapter, n, ticks, rounds, compare, short });
    const engines = [compiled, manual].map((mod, i) => ({
        name: i ? 'manual' : 'compiled',
        times: [],
        make() {
            const g = createBattle(mod, n);
            assert(g.columns);
            assert(g.queue.length <= 65536);
            keys.forEach((k, j) => assert.equal(g[k].constructor, types[j]));
            return state(g);
        },
    }));
    const Battle = Function(example + ';return Battle')();
    const js = state(new Battle(n, 0, [0, 0, 0], 0));
    const jsTimes = [];
    const check = engines.map((e) => e.make());
    for (let t = 0; t < ticks; t++) {
        const start = performance.now();
        js.count = js.tick(t);
        if (t >= 30) jsTimes.push(performance.now() - start);
        for (const s of check) {
            s.count = s.tick(t);
            compare(js, s, t);
        }
    }
    console.log('JS, compiled and manual matched', ticks, js.count, js.g.queue.length);
    if (short) return;
    function stats(a) {
        let b = a.slice().sort((x, y) => x - y);
        return [0.5, 0.95].map((p) => +b[Math.ceil(b.length * p) - 1].toFixed(3));
    }
    console.log('JS reference (validation run)', jsTimes.length, stats(jsTimes));
    console.log(
        'Array bytes',
        keys.reduce((sum, k) => sum + check[0].g[k].byteLength, 0),
    );
    for (const file of ['manual', 'game']) console.log(file, fs.statSync(path.join(dir, file + '.wasm')).size);
    for (let r = 0; r < rounds; r++) {
        global.gc?.();
        const states = engines.map((e) => e.make());
        for (let t = 0; t < ticks; t++) {
            for (let j = 0; j < states.length; j++) {
                const i = (j + t + r) % 2,
                    s = states[i],
                    start = performance.now();
                s.count = s.tick(t);
                if (t >= 30) engines[i].times.push(performance.now() - start);
            }
            compare(states[0], states[1], t);
        }
        console.log(
            'Round',
            r,
            engines.map((e) => stats(e.times.slice(-290))),
        );
    }
    for (const e of engines)
        console.log(
            e.name,
            e.times.length,
            stats(e.times),
            'field',
            stats(e.times.filter((_, i) => ((i % 290) + 31) % 8 === 0)),
        );
}
run()
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    });
