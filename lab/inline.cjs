const assert = require('node:assert/strict');
const { example, backend } = require('./slime.cjs');
const { ProgramIR } = require('../compiler.cjs');
const { WasmBackend } = require('../wasm/emit.cjs');
const ir = new ProgramIR(example);
const { abi, schema, passes } = backend.generate(ir);
assert.deepEqual(abi.constructorDefaults, [null, 0, [0, 0, 0], 0]);
assert.deepEqual(abi.host, ['input']);
assert.deepEqual(abi.stacks, ['free']);
assert.deepEqual(abi.arrays, ['a', 'e', 'food', 'front', 'guard', 'queue', 'next', 'tech']);
assert.equal(passes.gridType, 'i32');
for (const k of ['targetId', 'partnerId', 'cellId']) assert.equal(schema[k], 'i32');
for (const k of ['count', 'tick', 'cap', 'gw', 'mt', 'st']) assert.equal(abi.state[k], 'i32');
assert.equal(abi.state.kills, 'f64');
const output = abi.exports.find((e) => e.name === 'pack');
assert.equal(output.output, 6);
assert.equal(output.limit, 'count');
assert.throws(() => new WasmBackend({ arrays: [] }).generate(ir), /Unsupported WASM option/);
for (const [before, after] of [
    ['@bloom defaults [null, 0, [0, 0, 0], 0]', '@bloom defaults [null]'],
    ['@bloom defaults [null, 0, [0, 0, 0], 0]', '@bloom defaults [null,0,[0,1e999],0]'],
    ['/** @bloom output f32 */', ''],
    ['return k / 6', 'return k / 5'],
    ['p[k++] = t', 'if(t)p[k++] = t'],
    ['p[k++] = t', 'p[++k] = t'],
    [
        'let k = 0;\n        for (let i = this.count - 1; i >= 0; i--) {\n            let t',
        'let k=0;for(let i=0;i<2;i++){let t',
    ],
    ['input(k, v) {', 'input(k,v=this.hidden){'],
    ['input(k, v) {', 'input(k,v=this.spawn()){'],
    ['input(k, v) {', 'input(k,v){const self=this;this.tick=self.hidden;'],
    ['input(k, v) {', 'input(k,v){const {hidden}=this;this.tick=hidden;'],
    ["['a', 'e', 'food']", "['a','a','food']"],
    ["['a', 'e', 'food']", "['a',runtime,'food']"],
    ['this.free = [];', 'this.free = []; /** @bloom stack i32 */this.free=[];'],
    ['this.free = [];', '; this.free=[];'],
    ['/** @bloom stack i32 */', ''],
    ['/** @bloom array i32 */', ''],
]) {
    const bad = example.replace(before, after);
    assert.notEqual(bad, example, before);
    assert.throws(() => backend.generate(bad), /Unsupported|@bloom/, before);
}
console.log('Inline storage, defaults, host and output checks passed');

assert.throws(
    () =>
        backend.generate(
            example.replaceAll('array i32', 'array f64').replace('this.tech = tech;', 'this.tech = new Uint8Array(3);'),
        ),
    /conflicting typed view/,
);
const { build } = require('../wasm/build.cjs');
const os = require('node:os'),
    fs = require('node:fs'),
    path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'removed-'));
try {
    for (const key of [
        'arrays',
        'arrayTypes',
        'indexArrays',
        'host',
        'outputs',
        'outputLimits',
        'stacks',
        'constructorDefaults',
        'indexFields',
        'indexState',
        'integers',
        'entryPoints',
        'kernels',
        'className',
    ]) {
        const options = { [key]: [] };
        assert.throws(() => new WasmBackend(options), /Unsupported WASM option/);
        for (const input of [ir, 'class Empty{}', 'class K{/** @bloom optimize */ static f(){return 1}}'])
            assert.throws(() => build(input, dir, options), /Unsupported WASM option/);
    }
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
