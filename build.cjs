const fs = require('node:fs');
const { compile } = require('./compiler.cjs');
const source = fs.readFileSync('examples/slime.js', 'utf8');
const both = process.argv.includes('--both');
if (both) fs.rmSync('dist/ir.json', { force: true });
const built = both ? require('./wasm/build.cjs').build(source, 'dist/wasm', {}, 'slime') : null;
const input = built?.ir ?? source;
const { code, report } = compile(input, {
    ranges: !process.argv.includes('--no-ranges'),
    lifetime: !process.argv.includes('--no-lifetime'),
    enabled: !process.argv.includes('--off'),
    typed: !process.argv.includes('--untyped'),
});
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/slime.js', code);
fs.writeFileSync('dist/report.json', JSON.stringify(report, null, 2));
console.log(report);

if (built?.module) {
    if (report.mode !== 'columns') throw Error('JS columns unavailable');
    const { manifest } = built;
    require('node:assert/strict').deepEqual(manifest.ir, report.ir);
    fs.writeFileSync('dist/ir.json', JSON.stringify(input.describe(), null, 2));
}
