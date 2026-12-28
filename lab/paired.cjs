// Keep two independent battles in memory. Alternate the order at each tick
// to limit drift from other processes. This is separate from the solo trial.
const { trial } = require('./build.cjs');
const fs = require('node:fs');
const { compile } = require('../compiler.cjs');
const source = fs.readFileSync('../examples/slime.js', 'utf8');
const engines = [false, true].map((typed) => {
    const { code, report } = compile(source, { typed });
    if (report.mode !== 'columns' || !!report.numeric !== typed) throw Error('unexpected lowering');
    return new Function(
        code +
            '\n' +
            trial +
            `
    return function create(n){
        const b=new Battle(n,0,[0,0,0],0);
        const buffer=new Float32Array(b.cap*6);
        return function tick(t){
           input(b,t);b.step();return b.pack(buffer);
        };
    }`,
    )();
});
function replay(order, n, count) {
    const times = [[], []];
    const steps = engines.map((create) => create(n));
    global.gc();
    for (let t = 0; t < count; t++) {
        let size;
        for (let j = 0; j < 2; j++) {
            const i = (order + t + j) & 1;
            const start = performance.now();
            const value = steps[i](t);
            times[i].push(performance.now() - start);
            if (j && value !== size) throw Error('divergent snapshot size');
            size = value;
        }
        if (n === 50000 && t === 319 && size !== 90373) throw Error('unexpected end');
    }
    return times;
}
replay(0, 5000, 200);
const runs = Array.from({ length: 4 }, (_, i) => replay(i, 50000, 320));
const median = (a) => {
    const sorted = a.toSorted((x, y) => x - y);
    return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
};
for (const [i, key] of ['J', 'E'].entries()) {
    const all = runs.flatMap((r) => r[i]).sort((x, y) => x - y);
    console.log(
        key,
        'p50',
        median(all),
        'p95',
        all[Math.ceil(all.length * 0.95) - 1],
        'medians',
        runs.map((r) => median(r[i])),
    );
}
fs.writeFileSync('paired.json', JSON.stringify({ node: process.version, runs }));
