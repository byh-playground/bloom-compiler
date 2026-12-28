// Run with BLOOM_BASELINE pointing at a separate checkout with dependencies installed.
const assert = require('node:assert/strict'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    { pathToFileURL } = require('node:url');
const { example } = require('./slime.cjs'),
    input = require('./replay.cjs');
if (!process.env.BLOOM_BASELINE) throw Error('Set BLOOM_BASELINE to a baseline checkout');
// With a third checkout compare three WASM revisions in the same process.
const reference = process.env.BLOOM_REFERENCE;
const builders = [
    ...(reference ? [require(path.resolve(reference, 'wasm/build.cjs'))] : []),
    require(path.resolve(process.env.BLOOM_BASELINE, 'wasm/build.cjs')),
    require('../wasm/build.cjs'),
];
async function compare(dir, name, source, opts, n, width) {
    const make = [];
    for (const [i, b] of builders.entries()) {
        const base = [...(reference ? [reference] : []), process.env.BLOOM_BASELINE][i];
        const prior = base && name === 'Battle' ? require(path.resolve(base, 'lab/slime.cjs')) : null;
        const compiled = b.build(
            prior?.example ?? source,
            path.join(dir, name + i),
            base ? (prior?.options ?? opts) : undefined,
        );
        const create = (await import(pathToFileURL(compiled.adapter)))['create' + name];
        if (i === 0 && !reference) make.push(() => create(null, n));
        make.push(() => create(compiled.module, n));
    }
    const battle = name === 'Battle';
    const times = make.map(() => []);
    const paired = [];
    for (let round = 0; round < (reference ? 7 : 3); round++) {
        const startIndex = times[0].length;
        const games = make.map((f) => f());
        assert((!reference || games[0].columns) && games[1].columns && games[2].columns);
        const out = games.map((g) => new Float32Array(width * (battle ? g.cap : n)));
        const sizes = [];
        for (let t = 0; t < 320; t++) {
            const x = 400 + 300 * Math.sin(t * 0.05),
                y = 300 + 230 * Math.cos(t * 0.09);
            for (let j = 0; j < 3; j++) {
                const i = ((reference && round % 2 ? 2 - j : j) + t + round) % 3,
                    g = games[i],
                    start = performance.now();
                if (battle) {
                    input(g, t);
                    g.step();
                    sizes[i] = g.pack(out[i]);
                } else {
                    g.steer(x, y);
                    g.advanceFrame();
                    sizes[i] = g.draw(out[i]);
                }
                if (t >= 30) times[i].push(performance.now() - start);
            }
            const bytes = (i) => Buffer.from(out[i].buffer, 0, width * sizes[i] * 4);
            for (const i of [1, 2]) {
                assert.equal(sizes[i], sizes[0]);
                assert(bytes(i).equals(bytes(0)), name + ' frame ' + t);
                for (const key of battle
                    ? ['ally', 'enemy', 'kills', 'tick', 'count']
                    : ['x', 'y', 'score', 'shield', 'frame'])
                    assert.equal(games[i][key], games[0][key], key);
            }
        }
        if (reference) paired.push(times.map((a) => a.slice(startIndex).sort((x, y) => x - y)[144]));
    }
    if (reference) console.log('Round medians', paired);
    console.log(
        name,
        reference
            ? 'reference, baseline, candidate WASM (p50 / p95 ms)'
            : 'original JS, baseline WASM, candidate WASM (p50 / p95 ms)',
        times.map((a) => {
            a.sort((x, y) => x - y);
            return [0.5, 0.95].map((q) => a[Math.ceil(q * a.length) - 1].toFixed(3));
        }),
    );
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-'));
compare(dir, 'Battle', example, undefined, 50000, 6)
    .then(() =>
        compare(
            dir,
            'Orbit',
            fs.readFileSync(path.join(__dirname, '../examples/orbit.js'), 'utf8'),
            { outputs: { draw: 3 } },
            100000,
            3,
        ),
    )
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
