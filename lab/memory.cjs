// Run every sample in a fresh V8 isolate. Count the retained JS heap and
// backing buffers once, excluding RSS and the overlapping external counter.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { compile } = require('../compiler.cjs');
function usage() {
    global.gc();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
}
function sample(mode) {
    const source = fs.readFileSync('../examples/slime.js', 'utf8');
    const { code, report } = compile(source, { typed: mode === 'E' });
    if (report.status !== 'compiled' || !!report.numeric !== (mode === 'E')) throw Error('Unexpected build');
    const Battle = new Function(code + ';return Battle')();
    new Battle(5000, 0, [0, 0, 0], 0);
    const before = usage();
    const game = new Battle(50000, 0, [0, 0, 0], 0);
    const delta = usage() - before;
    if (game.ally !== 50000 || game.enemy !== 50000) throw Error('size');
    return delta;
}
if (process.argv[2]) console.log(sample(process.argv[2]));
else
    for (const mode of ['J', 'E']) {
        const bytes = Array.from({ length: 5 }, () =>
            Number(execFileSync(process.execPath, ['--expose-gc', __filename, mode], { encoding: 'utf8' })),
        ).sort((a, b) => a - b);
        console.log(mode, 'median MiB after construction', (bytes[2] / 1048576).toFixed(2), bytes);
    }
