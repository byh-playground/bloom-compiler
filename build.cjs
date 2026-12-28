const fs = require('node:fs');
const { compile } = require('./compiler.cjs');
const source = fs.readFileSync('examples/slime.js', 'utf8');
const { code, report } = compile(source, {
    enabled: !process.argv.includes('--off'),
    typed: !process.argv.includes('--untyped'),
});
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/slime.js', code);
fs.writeFileSync('dist/report.json', JSON.stringify(report, null, 2));
console.log(report);
