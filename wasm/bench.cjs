const { build } = require('./build.cjs');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const input = require('./replay.cjs');
async function main() {
    const { module, adapter } = build();
    const { createBattle } = await import(pathToFileURL(adapter));
    function run(k, n, ticks) {
        const b = createBattle(k === 'wasm' ? module : null, n);
        const buf = b.out ?? new Float32Array(b.cap * 6);
        let size;
        const ms = [];
        for (let t = 0; t < ticks; t++) {
            const start = performance.now();
            input(b, t);
            b.step();
            size = b.pack(buf);
            ms.push(performance.now() - start);
        }
        const end = [b.ally, b.enemy, b.kills, b.tick, size].join('/');
        ms.sort((a, b) => a - b);
        return {
            k,
            end,
            p50: ms[Math.ceil(ticks * 0.5) - 1],
            p95: ms[Math.ceil(ticks * 0.95) - 1],
            p99: ms[Math.ceil(ticks * 0.99) - 1],
        };
    }
    for (const k of ['js', 'wasm']) run(k, 5000, 200);
    for (const k of ['js', 'wasm', 'wasm', 'js', 'js', 'wasm']) {
        global.gc?.();
        const r = run(k, 50000, 320);
        assert.equal(r.end, '49210/36431/13569/320/90373');
        console.log(JSON.stringify(r));
    }
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
