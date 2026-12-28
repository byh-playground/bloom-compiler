const { A, trial } = require('./build.cjs'),
    { compile } = require('../compiler.cjs'),
    fs = require('fs');
const plain = fs.readFileSync('../examples/slime.js', 'utf8');
const compiled = compile(plain);
if (compiled.report.status !== 'compiled') throw Error('unexpected fallback');
const typedComparison = process.argv.includes('--typed');
const previous = compile(plain, { typed: false });
if (typedComparison && (!compiled.report.numeric || previous.report.status !== 'compiled' || previous.report.numeric))
    throw Error('Expected typed and ordinary columns');
const engines = {
    P: plain,
    E: compiled.code,
    J: previous.code,
    A: process.env.BLOOM_BASELINE ? fs.readFileSync(process.env.BLOOM_BASELINE, 'utf8') : A,
};
const mixed = process.argv.includes('--mixed');
if (mixed) {
    const changed = require('./mixed.cjs').mixedInput(plain);
    const m = compile(changed);
    if (m.report.status !== 'compiled' || !m.report.methods.some((x) => x.name === 'pack' && x.status === 'original'))
        throw Error('expected mixed execution');
    engines.M = m.code;
    engines.U = changed;
}
const orders = mixed
    ? ['UM', 'MU']
    : ['PEA', 'EAP', 'APE', 'AEP', 'EPA', 'PAE'].map((order) => (typedComparison ? order.replace('A', 'J') : order));
const run = new Function(trial + ';return trial')();
const packTrial = new Function(
    trial.replace('new ArrayBuffer(b.cap*24)', 'new Float32Array(b.cap*6)') + ';return trial',
)();
const results = [];
const filename = mixed ? 'mixed.json' : typedComparison ? 'typed.json' : process.argv[2] || 'times.json';
for (const order of orders)
    for (const key of order) {
        const cls = new Function(engines[key] + ';return Battle')();
        const measure = key === 'A' && !process.env.BLOOM_BASELINE ? run : packTrial;
        measure(cls, 5000, 200);
        global.gc();
        const r = { key, ...measure(cls) };
        if (r.end !== '49210/36431/13569/320/90373') throw Error(r.end);
        console.log(key, r.p50, r.p95, r.total);
        results.push(r);
        fs.writeFileSync(
            filename,
            JSON.stringify(
                {
                    node: process.version,
                    baseline: typedComparison ? 'ordinary columns' : process.env.BLOOM_BASELINE ? 'provided' : 'manual',
                    results,
                },
                null,
                2,
            ),
        );
    }

const median = (values) => {
    const sorted = values.toSorted((a, b) => a - b);
    return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
};
for (const key of new Set(results.map((r) => r.key))) {
    const runs = results.filter((r) => r.key === key);
    console.log(
        'median',
        key,
        ...['p50', 'p95', 'total'].map((metric) => median(runs.map((r) => r[metric])).toFixed(3)),
    );
}
