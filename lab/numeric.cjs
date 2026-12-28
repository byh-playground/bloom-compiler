const assert = require('node:assert/strict');
const { compile } = require('../compiler.cjs');
// Inspect emitted storage only in this test, without exposing a new gameplay API.
const source = `
/** @bloom entity */
class RecordItem {
    small=1;
    signed=-1;
    single=0;
    fraction=0.1;
    wide=2147483649;
    untouched=0;
    mixed=0;
    sum=1;
    advance(){return this.small++}
    setFloat(v){this.single=Math.fround(v)}
}
class Scene {
    #pool;
    #find(i){return this.#pool[i]}
    constructor(){this.#pool=new Array(2).fill(null)}
    /** @bloom optimize */
    spawn(i){this.#pool[i]=new RecordItem()}
    /** @bloom optimize */
    erase(i){this.#pool[i]=null}
    /** @bloom optimize */
    get(i){return this.#find(i)}
    /** @bloom optimize */
    read(i){return this.#find(i)?.small}
    /** @bloom optimize */
    set(i,v){return this.#find(i).small=v}
    /** @bloom optimize */
    setSigned(i,v){return this.#find(i).signed=v}
    /** @bloom optimize */
    setDouble(i,v){return this.#find(i).fraction=v}
    /** @bloom optimize */
    setSingle(i,v){this.#find(i).setFloat(v)}
    /** @bloom optimize */
    increment(i){return this.#find(i).advance()}
    /** @bloom optimize */
    decrement(i){return --this.#find(i).small}
    /** @bloom optimize */
    addDuringGrowth(i){return this.#find(i).sum+=this.allocate()}
    /** @bloom optimize */
    together(i){return this.#find(i).sum+=this.#find(i).sum*=2}
    /** @bloom optimize */
    conditional(i){return this.#find(i).mixed||='empty'}
    /** @bloom optimize */
    update(i,v){this.#find(i).sum+=v}
    /** @bloom optimize */
    chain(i,v){return this.#find(i).small=this.#find(i).signed=v}
    /** @bloom optimize */
    text(i){this.#find(i).mixed='string'}
    /** @bloom optimize */
    grow(i){this.#find(i).signed=this.allocate()}
    /** @bloom optimize */
    allocate(){for(let k=2;k<80;k++)this.spawn(k);return 42}
}`;
const compiled = compile(source);
assert.equal(compiled.report.status, 'compiled', compiled.report.reason);
assert.equal(compile(source, { typed: false }).report.numericFallback, 'disabled');
const shadow = compile('const Float32Array = null;\n' + source);
assert.equal(shadow.report.mode, 'columns');
assert.equal(shadow.report.numeric, undefined);
assert(shadow.report.numericFallback);
const expected = {
    small: 'Uint8Array',
    signed: 'Int32Array',
    single: 'Float32Array',
    fraction: 'Float64Array',
    wide: 'Float64Array',
    untouched: 'Uint8Array',
    mixed: 'Array',
    sum: 'Float64Array',
};
for (const [key, type] of Object.entries(expected)) assert.equal(compiled.report.numeric[key].type, type, key);
const withInspector = compiled.code.replace('class Scene {', 'class Scene { columns(){return this.#$bcData} ');
const make = (code) => new Function(code + ';return new Scene()')();
const scene = make(withInspector);
scene.spawn(0);
for (const [key, type] of Object.entries(expected)) assert.equal(scene.columns()[key].constructor.name, type, key);
const old = scene.get(0);
assert.equal(scene.read(1), undefined);
assert.equal(scene.read(500), undefined);
scene.setSingle(0, 1 / 3);
assert.equal(old.single, Math.fround(1 / 3));
scene.grow(0);
assert.equal(old.signed, 42);
assert.equal(scene.columns().signed.constructor, Int32Array);
assert(scene.columns().signed.length >= 80);
old.single = 0.1;
assert.equal(old.single, 0.1);
assert(Array.isArray(scene.columns().single));
assert.equal(scene.columns().small.constructor, Uint8Array);
assert.equal(scene.set(0, 255), 255);
assert.equal(scene.increment(0), 255);
assert.equal(old.small, 256);
assert(Array.isArray(scene.columns().small));
assert.equal(scene.read(1), undefined);
scene.update(0, 'x');
assert.equal(old.sum, '1x');
scene.text(0);
assert.equal(old.mixed, 'string');
scene.erase(0);
scene.spawn(0);
old.small = 66;
assert.equal(scene.read(0), 1);
for (const code of [source, compiled.code, compile(source, { typed: false }).code]) {
    const s = make(code);
    s.spawn(0);
    const view = s.get(0);
    assert.equal(s.addDuringGrowth(0), 43);
    assert.equal(s.together(0), 129);
    assert.equal(s.conditional(0), 'empty');
    s.set(0, 0);
    assert.equal(s.decrement(0), -1);
    assert.equal(s.chain(0, 4294967296), 4294967296);
    assert.equal(view.signed, 4294967296);
    assert.equal(view.small, 4294967296);
}
for (const v of [
    -0,
    -1,
    256,
    0.1,
    2 ** 31,
    -(2 ** 31) - 1,
    NaN,
    Infinity,
    -Infinity,
    Number.MIN_VALUE,
    null,
    undefined,
    1n,
    Symbol('token'),
    'ok',
    {},
]) {
    const s = make(withInspector);
    s.spawn(0);
    assert(Object.is(s.set(0, v), v));
    assert(Object.is(s.read(0), v));
    s.setSigned(0, v);
    assert(Object.is(s.get(0).signed, v));
    s.setDouble(0, v);
    assert(Object.is(s.get(0).fraction, v));
    s.get(0).single = v;
    assert(Object.is(s.get(0).single, v));
    s.grow(0);
    assert(Object.is(s.read(0), v));
    assert(Object.is(s.get(0).single, v));
}
console.log('Typed values, widening, optional reads, growth, original handles and recycled rows matched');
