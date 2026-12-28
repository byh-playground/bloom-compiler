const { C, trial } = require('./build.cjs'),
    { compile } = require('../compiler.cjs'),
    fs = require('fs');
const stage = process.argv[3] || 'final';
const options = {
    prelim: { inline: false, fold: false },
    inline: { fold: false },
    final: {},
};
if (!Object.hasOwn(options, stage)) throw Error('bad stage');
const opt = compile(C, options[stage]);
if (opt.report.status !== 'compiled') throw Error('fallback');
const plain = fs.readFileSync('../examples/slime.js', 'utf8');
const compiled = compile(plain);
if (compiled.report.status !== 'compiled') throw Error('unexpected fallback');
const engines = { P: plain, E: compiled.code, D: opt.code };
const orders = ['PED', 'EDP', 'DPE', 'DEP', 'EPD', 'PDE'];
const run = new Function(trial + ';return trial')();
const packTrial = new Function(
    trial.replace('new ArrayBuffer(b.cap*24)', 'new Float32Array(b.cap*6)') + ';return trial',
)();
const results = [];
const filename = process.argv[2] || 'times.json';
for (const order of orders)
    for (const key of order) {
        const cls = new Function(engines[key] + ';return Battle')();
        const measure = key === 'D' ? run : packTrial;
        measure(cls, 5000, 200);
        global.gc();
        const r = { key, ...measure(cls) };
        if (r.end !== '49210/36431/13569/320/90373') throw Error(r.end);
        console.log(key, r.p50, r.p95, r.total);
        results.push(r);
        fs.writeFileSync(filename, JSON.stringify({ node: process.version, stage, results }, null, 2));
    }
