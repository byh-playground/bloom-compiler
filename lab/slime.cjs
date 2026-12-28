const fs = require('node:fs'),
    path = require('node:path');
const { WasmBackend } = require('../wasm/emit.cjs');
const example = fs.readFileSync(path.join(__dirname, '../examples/slime.js'), 'utf8');
const options = {
    constructorDefaults: [null, 0, [0, 0, 0], 0],
    indexArrays: true,
    indexFields: ['cellId', 'partnerId', 'targetId'],
    indexState: ['gw', 'count', 'cap', 'tick', 'st', 'mt'],
    entryPoints: ['step', 'pack', 'divide', 'join'],
    arrays: ['a', 'e', 'food', 'front', 'guard', 'queue', 'next', 'tech'],
    stacks: ['free'],
    host: ['input'],
    outputs: { pack: 6 },
};
const backend = new WasmBackend(options);
function build(source = example, dir = path.join(__dirname, '../dist/wasm')) {
    return require('../wasm/build.cjs').build(source, dir, options, 'slime');
}
if (require.main === module) console.log(build().manifest);
module.exports = { example, build, backend, options };
