const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { compile, ProgramIR } = require('../compiler.cjs');
const { build } = require('../wasm/build.cjs');
const { WasmBackend } = require('../wasm/emit.cjs');
const { example } = require('./slime.cjs');
const entity = '/** @bloom entity */',
    opt = '/** @bloom optimize */';
const plain = example.replace(/\/\*\* @bloom .*?\*\//g, '');
function untouched(src) {
    const r = compile(src, { enabled: true, storage: 'columns' });
    assert.equal(r.report.status, 'original');
    assert.equal(r.code, src);
}
for (const src of [
    plain,
    example.replaceAll(opt, ''),
    example.replace(entity, ''),
    example.replaceAll('/**', '/*'),
    plain + ';const note="' + opt + '"',
    plain + '; // @bloom optimize',
    example.replace(opt, '/** @bloom optmize */'),
    example.replace(opt, opt + ';'),
    example.replaceAll(opt, '').replace('class Battle {', 'class Battle {' + opt + 'ping(){return 123}'),
])
    untouched(src);
assert.throws(() => new ProgramIR(plain), /@bloom/);
assert.throws(() => new WasmBackend().generate(plain), /@bloom/);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unmarked-'));
try {
    fs.writeFileSync(path.join(dir, 'game.wasm'), 'old');
    const skipped = build(plain, dir);
    assert.equal(skipped.module, null);
    assert.equal(fs.readFileSync(skipped.adapter, 'utf8'), plain);
    assert.deepEqual(fs.readdirSync(dir), ['game.mjs']);
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}
const extra = 'class Other{#a;#lookup(i){return this.#a[i]} callback(){return opaque()}}';
const retained = 'render(){return this.#at(0).x+this.pixels[0]}';
const source =
    extra +
    '\n' +
    entity +
    `
class Unit{x=1; unused(){throw Error()}}
class Board{
 #s;
 #at(i){return this.#s[i]}
 constructor(){this.#s=new Array(1).fill(null);this.#s[0]=new Unit();this.pixels=new Uint8Array(1)}
 ${opt} update(){return this.advance()}
 advance(){const a=this.#at(0);a.x++;return a.x}
 view(){return this.#at(0)}
 ${retained}
}`;
const ir = new ProgramIR(source);
assert.deepEqual(ir.summary().roots, ['update']);
assert.deepEqual(
    ir.summary().methods.map((m) => m.name),
    ['constructor', 'update', 'advance'],
);
assert.deepEqual(ir.arrays, []);
const result = compile(ir);
assert.equal(result.report.mode, 'columns');
assert(result.code.includes(extra) && result.code.includes(retained));
assert.equal(new Function(result.code + ';const b=new Board();b.update();return b.render()')(), 2);
const modulePlan = new WasmBackend().generate(ir);
assert.deepEqual(
    modulePlan.abi.exports.map((e) => e.name),
    ['update'],
);
assert(!modulePlan.methods.includes('render'));
assert.throws(() => new WasmBackend({ entryPoints: ['advance'] }).generate(ir), /Unsupported WASM option/);
for (const op of ['delete p.view().x', 'Object.freeze(p.view())', 'Object.defineProperty(p.view(),"x",{value:42})']) {
    untouched(source + 'function fix(p){' + op + '}');
    untouched(source.replace(retained, 'render(){' + op.replace('p.view()', 'this.#at(0)') + '}'));
}
for (const name of ['WeakMap', 'Object', 'Math', 'Array']) untouched('function ' + name + '(){}' + source);
const kernel = 'export class K{static cold(x){return x}' + opt + 'static hot(x){return x+1}}';
assert.deepEqual(new WasmBackend().generate(kernel).methods, ['hot']);
assert.throws(() => new WasmBackend({ className: 'K', kernels: ['cold'] }).generate(kernel), /Unsupported WASM option/);
for (const key of ['"hot"', '["hot"]', 'hot'])
    assert.throws(() => new WasmBackend().generate(kernel.replace('cold', key)), /Duplicate|computed/);
assert.deepEqual(compile(example).report.ir.roots, ['divide', 'join', 'step', 'pack']);
console.log('Explicit roots, dependencies, unmarked paths, storage safety and JS/WASM scopes passed');
const math = source.replace('a.x++', 'a.x=Math.fround(1.01)').replace(retained, 'render(){Math.fround=n=>n}');
assert.equal(compile(math).report.numericFallback, 'numeric intrinsic is not stable');
assert.throws(() => new WasmBackend().generate(math), /intrinsic/);
