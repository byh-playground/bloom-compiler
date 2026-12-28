const assert = require('node:assert/strict');
const { compile, parseJS } = require('../compiler.cjs');
const fs = require('node:fs');
const source = `
/** @bloom entity */
class Particle {
    x=1;
    y=-3;
    get total(){return this.x+this.y}
    drift(v){this.x+=v}
    noisy(){ return observe(this); }
}
class Pool {
    #items;
    #at(index){return this.#items[index]}
    constructor(){this.#items=new Array(8).fill(null)}
    /** @bloom optimize */
    add(i){this.#items[i]=new Particle()}
    /** @bloom optimize */
    remove(i){this.#items[i]=null}
    /** @bloom optimize */
    move(i,v){const p=this.#at(i);p.drift(v);return p.total}
    /** @bloom optimize */
    read(i){return this.#at(i)?.x}
    /** @bloom optimize */
    item(i){return this.#at(i)}
    /** @bloom optimize */
    emit(i){const q=this.#at(i);return q.noisy()}
    /** @bloom optimize */
    dynamic(i,key,v){const p=this.#at(i);p[key]=v}
    /** @bloom optimize */
    nested(i){const p=this.#at(i);return ()=>p.x}
    /** @bloom optimize */
    swap(i){const p=this.#at(i);this.remove(i);this.add(i);p.x+=7;return p.x}
    /** @bloom optimize */
    fail(i){const p=this.#at(i);this.remove(i);p.x++;throw new Error("stop")}
    /** @bloom optimize */
    shadow(i){const p=this.#at(i);{const p={x:8};if(p.x!==8)throw Error()}return p.y}
    /** @bloom optimize */
    guard(i){const p=this.#at(i);return !p}
    /** @bloom optimize */
    absent(i){return this.#at(i).x}
}`;
const out = compile(source);
function method(src, name) {
    const m = parseJS(src)
        .body.at(-1)
        .body.body.find((m) => m.key.name === name);
    return src.slice(m.start, m.end);
}
assert.equal(out.report.status, 'compiled', out.report.reason);
for (const name of ['item', 'dynamic', 'nested', 'emit', 'shadow']) {
    assert.equal(method(out.code, name), method(source, name));
    assert(out.report.methods.some((m) => m.name === name && m.status === 'original' && m.reason));
}
for (const name of ['add', 'remove', 'move', 'read', 'swap', 'fail', 'guard', 'absent']) {
    assert.notEqual(method(out.code, name), method(source, name), name);
}
for (const src of [source, out.code]) {
    const pool = new Function('observe', src + ';return new Pool()')((x) => x);
    assert.equal(pool.item(0), null);
    assert.equal(pool.item(100), undefined);
    assert.equal(pool.read(0), undefined);
    assert.throws(() => pool.absent(0), TypeError);
    assert(pool.guard(0));
    pool.add(0);
    const a = pool.item(0),
        get = pool.nested(0);
    assert.equal(a, pool.emit(0));
    assert.deepEqual(Object.keys(a), ['x', 'y']);
    pool.dynamic(0, 'x', 0.25);
    assert.equal(pool.move(0, 2), -0.75);
    assert.equal(get(), 2.25);
    assert.equal(pool.shadow(0), -3);
    assert.equal(pool.swap(0), 9.25);
    assert.notEqual(a, pool.item(0));
    assert.equal(get(), 9.25);
    a.x = 31;
    assert.equal(pool.read(0), 1);
    const second = pool.item(0);
    assert.throws(() => pool.fail(0), /stop/);
    pool.add(0);
    assert.equal(second.x, 2);
    assert.equal(pool.read(0), 1);
    pool.dynamic(0, 'x', -0);
    assert(Object.is(pool.read(0), -0));
    pool.dynamic(0, 'x', 'text');
    assert.equal(pool.read(0), 'text');
}
for (const bad of [
    source.replace('x=1', 'x=sideEffect()'),
    source.replace('return this.#items[index]', 'return this.#items[index+1]'),
    source.replace('new Particle()', 'new Particle(1)'),
    source.replace('return this.#at(i)}', 'return this.#items}'),
    source.replace('move(i,v)', 'move(i,$bcCol_x)'),
]) {
    assert.notEqual(bad, source);
    assert.equal(compile(bad).code, bad);
}
const game = fs.readFileSync('../examples/slime.js', 'utf8');
const changed = game.replace('this.mass - part', 'audit(this) - part').replace('2.35', '99');
const partial = compile(changed);
assert.equal(partial.report.status, 'compiled');
assert.equal(method(changed, 'divide'), method(partial.code, 'divide'));
assert.notEqual(method(changed, 'step'), method(partial.code, 'step'));
console.log('Mixed methods, aliases, detached instances and exception cleanup passed');
const scan = require('./mixed.cjs').mixedInput(game);
const automatic = compile(scan);
assert.equal(automatic.report.mode, 'objects');
assert.equal(method(automatic.code, 'pack'), method(scan, 'pack'));
assert.notEqual(method(automatic.code, 'step'), method(scan, 'step'));
assert.equal(compile(scan, { storage: 'columns' }).report.mode, 'columns');
const writer = source.replace('add(i){', 'add(i){log(i);');
const safe = compile(writer);
assert.equal(safe.report.mode, 'objects');
assert.equal(method(writer, 'add'), method(safe.code, 'add'));
const scoped = source.replace(
    'move(i,v){',
    'move(i,v){{const globalAlias=this.#at(i);globalAlias.x++}globalAlias.x++;',
);
assert.equal(method(scoped, 'move'), method(compile(scoped).code, 'move'));
const different = game
    .replaceAll('Unit', 'Piece')
    .replaceAll('Battle', 'World')
    .replaceAll('mass', 'health')
    .replace('2.35', '77')
    .replace('>= 20', '>= 3');
assert.equal(compile(different).report.mode, 'columns');
