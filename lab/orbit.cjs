const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { compile, ProgramIR } = require('../compiler.cjs');
const { build } = require('../wasm/build.cjs');
const source = fs.readFileSync(path.join(__dirname, '../examples/orbit.js'), 'utf8');
async function main() {
    const ir = new ProgramIR(source);
    const { code, report } = compile(ir);
    assert.equal(report.mode, 'columns');
    const { module, adapter, manifest } = build(ir, path.join(__dirname, '../dist/orbit'), { outputs: { draw: 3 } });
    assert.deepEqual(manifest.ir, report.ir);
    const { createOrbit } = await import(pathToFileURL(adapter));
    const JS = new Function(code + ';return Orbit')();
    function run(n, ticks, verify, offset = 0) {
        const games = [createOrbit(null, n), new JS(n), createOrbit(module, n)];
        assert(games[2].columns);
        const buffers = games.map(() => new Float32Array(3 * n)),
            times = games.map(() => []);
        const sizes = [];
        for (let t = 0; t < ticks; t++) {
            const x = 400 + 300 * Math.sin(t * 0.05),
                y = 300 + 230 * Math.cos(t * 0.09);
            for (let j = 0; j < 3; j++) {
                const i = (j + t + offset) % 3,
                    g = games[i];
                const start = performance.now();
                g.steer(x, y);
                g.advanceFrame();
                sizes[i] = g.draw(buffers[i]);
                times[i].push(performance.now() - start);
            }
            if (verify)
                for (let i = 1; i < 3; i++) {
                    assert.equal(sizes[i], sizes[0]);
                    for (const key of ['x', 'y', 'shield', 'score', 'frame'])
                        assert.equal(games[i][key], games[0][key], key + ' ' + t);
                    const bytes = (a) => Buffer.from(a.buffer, 0, 12 * sizes[0]);
                    assert(bytes(buffers[0]).equals(bytes(buffers[i])), 'output ' + i + ' tick ' + t);
                    if (i === 2 && (t % 40 === 0 || t === ticks - 1)) {
                        const slots = games[0].readSlots();
                        for (let k = 0; k < n; k++) {
                            assert.equal(Boolean(slots[k]), Boolean(games[i].live[k]));
                            if (slots[k])
                                for (const name of Object.keys(manifest.schema))
                                    assert.equal(games[i].columns[name][k], slots[k][name]);
                        }
                    }
                }
        }
        assert.equal(games[0].frame, ticks);
        assert(games[0].score > 0 && games[0].shield < 50000);
        console.log(n, ticks, games[0].score, games[0].shield, sizes);
        return times;
    }
    if (!process.argv.includes('--bench')) return run(process.argv.includes('--large') ? 100000 : 3000, 320, true);
    run(10000, 200, false);
    const samples = [[], [], []];
    for (let r = 0; r < 3; r++) run(100000, 320, false, r).forEach((a, i) => samples[i].push(...a));
    console.log(
        samples.map((a) => {
            a.sort((x, y) => x - y);
            return [a[479], a[911]];
        }),
    );
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
