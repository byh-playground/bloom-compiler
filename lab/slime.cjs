const fs = require('node:fs'),
    path = require('node:path');
const { WasmBackend } = require('../wasm/emit.cjs');
const example = fs.readFileSync(path.join(__dirname, '../examples/slime.js'), 'utf8');
const backend = new WasmBackend();
function build(source = example, dir = path.join(__dirname, '../dist/wasm')) {
    return require('../wasm/build.cjs').build(source, dir, {}, 'slime');
}
if (require.main === module) console.log(build().manifest);
module.exports = { example, build, backend };
