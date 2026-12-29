const fs = require('node:fs'),
    path = require('node:path');
const { WasmBackend } = require('../wasm/emit.cjs');
const example = fs.readFileSync(path.join(__dirname, '../examples/slime.js'), 'utf8');
const backend = new WasmBackend();
function build(source = example, dir = path.join(__dirname, '../dist/wasm')) {
    return require('../wasm/build.cjs').build(source, dir, {}, 'slime');
}
if (require.main === module) console.log(build().manifest);
function mixedSource() {
    const src = example
        .replace(/array i32(?= \*\/\s*this.tech =)/, 'array u8')
        .replace(/array i32(?= \*\/\s*this.queue =)/, 'array u16');
    require('node:assert/strict').equal(src.replace(/array (u8|u16)/g, 'array i32'), example);
    return src;
}
module.exports = { mixedSource, example, build, backend };
