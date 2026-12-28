const assert = require('node:assert/strict');
const { ProgramIR, compile } = require('../compiler.cjs');
const { example } = require('./slime.cjs');
const { backend } = require('./slime.cjs');
const { variants } = require('./backends.cjs');
const { parseJS, walk } = require('../ast.cjs');
const { bounds, fits, intervals } = require('../ranges.cjs');
const ir = new ProgramIR(example);
const before = ir.describe();
const { base, range, life, both } = variants(ir);
assert.deepEqual(base.report.stats, { nonnull: 0, leaf: 0, range: 0, direct: 0 });
assert(range.report.stats.range > 0 && range.report.stats.direct > 0 && !range.report.stats.nonnull);
assert(life.report.stats.nonnull > 0 && life.report.stats.leaf > 0 && !life.report.stats.direct);
assert.equal(both.code, compile(example).code);
assert.equal(compile(ir, { enabled: false }).code, example);
const wasm = backend.generate(ir);
assert.deepEqual(wasm.ir, both.report.ir);
assert.equal(wasm.rust, backend.generate(example).rust);
assert.deepEqual(ir.describe(), before);
const wide = new ProgramIR(example.replace('class Unit {', 'class Unit { extra=0.1;'));
assert.equal(compile(wide).report.ir.fields.extra, 'Float64Array');
assert.equal(backend.generate(wide).schema.extra, 'f64');

const byte = (s) => fits(bounds(parseJS(s).body[0].expression), 'Uint8Array');
for (const s of ['255', 'v & 255', 'v?0:255', '250+5']) assert(byte(s));
for (const s of ['-0', '256', 'v&511', 'v?1:-1', '255+1', 'v%9', '0.1']) assert(!byte(s));
for (const change of ['j=-1', 'let j=-1', 'cb(()=>j=-1)', '[j]=a', '']) {
    const map = intervals(parseJS('for(let j=0;j<3;j++){' + change + ';a=j%9}'), walk);
    assert.equal(map.size, change ? 0 : 1);
}
const src = `/** @bloom entity */
class Item{x=0}
class Scene{
 #pool;
 #find(i){return this.#pool[i]}
 constructor(){this.#pool=new Array(2).fill(null)}
 /** @bloom optimize */
 spawn(i){this.#pool[i]=new Item()}
 /** @bloom optimize */
 erase(i){this.#pool[i]=null}
 /** @bloom optimize */
 relay(i){this.erase(i)}
 /** @bloom optimize */
 call(fn){fn()}
 /** @bloom optimize */
 forward(fn){this.call(fn)}
 /** @bloom optimize */
 read(i){const p=this.#find(i);if(!p)return -1;return p.x}
 /** @bloom optimize */
 unsafe(i){const p=this.#find(i);return p.x}
 /** @bloom optimize */
 set(i,v){this.#find(i).x=v}
 /** @bloom optimize */
 down(i){const p=this.#find(i);if(!p)return;if(p.x)p.x--}
}`;
const sample = new ProgramIR(src);
const method = (name) => [...sample.methods.values()].find((m) => m.name === name);
assert(method('relay').mutates && method('forward').unknown);
assert(method('read').ops.find((o) => o.op === 'load').guarded);
assert(!method('unsafe').ops.find((o) => o.op === 'load').guarded);
const result = compile(sample);
assert.equal(result.report.mode, 'columns');
const scene = new Function(result.code + ';return new Scene()')();
assert.equal(scene.read(0), -1);
assert.throws(() => scene.unsafe(0), TypeError);
scene.spawn(0);
for (const v of [0, 1, 255, 300, -1, -0, 0.25]) {
    scene.set(0, v);
    scene.down(0);
    assert.equal(scene.read(0), v ? v - 1 : v);
}
scene.relay(0);
assert.equal(scene.read(0), -1);
console.log('Shared IR, effects and bounds passed');
