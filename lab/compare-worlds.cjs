'use strict';
const fs = require('node:fs'),
    path = require('node:path'),
    os = require('node:os'),
    assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { measure } = require('./paired-worlds.cjs');
const input = require('./replay.cjs');
const check = process.argv.includes('--check'),
    ticks = check ? 64 : 320;
if (!check && !process.env.BLOOM_PREVIOUS) throw Error('Set BLOOM_PREVIOUS to a previous checkout');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-worlds-'));
async function run(game) {
    const slime = game === 'slime',
        n = check ? 250 : slime ? 50000 : 100000,
        name = slime ? 'Battle' : 'Orbit';
    const root = path.resolve(__dirname, '..'),
        previous = process.env.BLOOM_PREVIOUS ? path.resolve(process.env.BLOOM_PREVIOUS) : root;
    console.log(
        game,
        previous,
        require(path.join(previous, 'package.json')).version,
        'vs',
        require('../package.json').version,
    );
    const raw = fs.readFileSync(path.join(root, 'examples', game + '.js'), 'utf8');
    const source = slime ? require('./slime.cjs').mixedSource() : raw;
    const makeState = (g) => {
        const out = new Float32Array(slime ? 6 * g.cap : 3 * n);
        const run = slime
            ? 'input(g,t);g.step();return g.pack(out)'
            : 'g.steer(400+300*Math.sin(t*.05),300+230*Math.cos(t*.09));g.advanceFrame();return g.draw(out)';
        return { g, out, tick: Function('g', 'input', 'out', 'return t=>{' + run + '}')(g, input, out) };
    };
    function compare(a, b, t) {
        assert.equal(a.count, b.count);
        const bytes = (s) => Buffer.from(s.out.buffer, 0, s.count * (slime ? 24 : 12));
        assert(bytes(a).equals(bytes(b)), game + ' output ' + t);
        for (const k of slime ? ['count', 'tick', 'ally', 'enemy', 'kills'] : ['x', 'y', 'frame', 'score', 'shield'])
            assert.equal(a.g[k], b.g[k], k + ' ' + t);
        if (slime) assert.deepEqual(Array.from(a.g.free), Array.from(b.g.free));
        if (t % 80 === 0 || t === ticks - 1) {
            if (slime)
                for (const k of ['a', 'e', 'food', 'front', 'guard', 'next', 'queue', 'tech'])
                    assert.deepEqual(Array.from(a.g[k]), Array.from(b.g[k]), k);
            {
                if (a.g.columns) {
                    assert.deepEqual(a.g.live, b.g.live);
                    assert.deepEqual(a.g.columns, b.g.columns);
                    return;
                }
                const slots = a.g.readSlots();
                assert.equal(slots.length, b.g.live.length);
                const fields = Object.keys(b.g.columns);
                for (let i = 0; i < slots.length; i++) {
                    assert.equal(!!slots[i], !!b.g.live[i]);
                    if (slots[i]) for (const k of fields) assert.equal(slots[i][k], b.g.columns[k][i], k);
                }
            }
        }
    }
    if (!check) {
        const generators = [previous, root].map((base) => {
            const { WasmBackend } = require(path.join(base, 'wasm/emit.cjs'));
            const backend = new WasmBackend();
            return () => ({ tick: () => backend.generate(source) });
        });
        measure(
            game + ' source to Rust',
            { previous: generators[0], repeat: generators[0], current: generators[1] },
            60,
            () => {},
        );
    }
    const factories = [];
    let original;
    for (const [i, base] of [previous, root].entries()) {
        const { module, adapter } = require(path.join(base, 'wasm/build.cjs')).build(source, path.join(dir, game + i));
        const create = (await import(pathToFileURL(adapter)))['create' + name];
        original = () => create(null, n);
        factories.push(() => {
            const g = create(module, n);
            assert(g.columns);
            return makeState(g);
        });
    }
    const ref = makeState(original());
    const worlds = factories.map((fn) => fn());
    for (let t = 0; t < ticks; t++) {
        ref.count = ref.tick(t);
        for (const s of worlds) {
            s.count = s.tick(t);
            compare(ref, s, t);
        }
    }
    console.log(game, 'JS matched', ticks, ref.count);
    if (!check) measure(game, { previous: factories[0], repeat: factories[0], current: factories[1] }, ticks, compare);
}
(async () => {
    await run('slime');
    await run('orbit');
})().finally(() => fs.rmSync(dir, { recursive: true, force: true }));
