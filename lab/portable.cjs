const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { build } = require('../wasm/build.cjs');
const { WasmBackend } = require('../wasm/emit.cjs');
const { example } = require('./slime.cjs');
const source = `/** @bloom entity */
class Grain{
 size=0;
 update(n){this.size=n}
}
class Terrain{
 #map;
 #get(n){return this.#map[n]}
 constructor(n){this.#map=new Array(n).fill(null)}
 /** @bloom optimize */
 add(i,v){this.#map[i]=new Grain();this.#get(i).update(v)}
 /** @bloom optimize */
 drop(i){this.#map[i]=null}
 /** @bloom optimize */
 occupied(i){const a=this.#get(i);return !!a}
 /** @bloom optimize */
 sample(i){const a=this.#get(i);if(!a)return -1;return a.size}
}`;
async function test(dir) {
    const { module, adapter } = build(source, dir);
    const { createTerrain } = await import(pathToFileURL(adapter));
    const a = createTerrain(module, 8);
    assert(a.columns);
    assert.equal(a.sample(4), -1);
    assert.equal(a.occupied(4), false);
    for (const v of [0, 1, -1, 256, 0.1, -0, 2 ** 34]) {
        a.add(4, v);
        assert.equal(a.sample(4), v);
        assert.equal(a.occupied(4), true);
        a.drop(4);
        assert.equal(a.sample(4), -1);
        assert.equal(a.occupied(4), false);
    }
    assert.throws(() => a.add(1, 'a'), TypeError);
    const sc = `export class Resistance{
 static base=0.25;
 /** @bloom optimize */ static drag(x,v=this.base){return x*v}
 static external(v){return external(v)}
 }`;
    const numeric = build(sc, path.join(dir, 'static'), { className: 'Resistance', kernels: ['drag'] });
    const { createResistance } = await import(pathToFileURL(numeric.adapter));
    const batched = createResistance(numeric.module, 4, 2);
    const [inlet, outlet] = batched.buffers;
    inlet.set([0, 1, -1, 8]);
    batched.drag(outlet, inlet);
    assert.deepEqual(Array.from(outlet), [0, 0.25, -0.25, 2]);
    assert.throws(() => batched.drag(new Float64Array(5), inlet), RangeError);
    assert.throws(
        () => new WasmBackend({ className: 'Resistance', kernels: ['external'] }).generate(sc),
        /Unsupported/,
    );
    assert.throws(() => build(source.replace('this.size=n', 'this.size=unsupported(n)'), dir), /Unsupported/);
    assert.deepEqual(fs.readdirSync(dir), ['static']);
    // Rename classes, pool, lookup, entity methods, state and dispatch names.
    const names = [
        'Unit',
        'Battle',
        'units',
        'unit',
        'kind',
        'x',
        'y',
        'mass',
        'canDivide',
        'spawn',
        'mapTargets',
        'near',
        'step',
        'input',
        'pack',
        'free',
        'next',
    ];
    const rename = (k) => (names.includes(k) ? 'item' + names.indexOf(k) : k);
    const renamed = example.replace(/\b\w+\b/g, rename);
    const other = build(renamed, path.join(dir, 'renamed'));
    const create = (await import(pathToFileURL(other.adapter)))['create' + rename('Battle')];
    for (const tech of [[0, 0, 0.25], [0, 0, 2147483648], [0, 0].concat(new Array(1)), [0, 0, -0]])
        assert(!create(other.module, 10, 0, tech, 0).columns);
    const one = create(null, 10);
    one.tech[0] = 99;
    assert.equal(create(null, 10).tech[0], 0);
    const bounded = create(other.module, 10);
    assert.throws(() => {
        bounded.count = 0.5;
    }, RangeError);
    bounded.count = bounded.cap + 1;
    assert.throws(() => bounded[rename('pack')](), RangeError);
    for (const args of [[200], [100, 1, [1, 2, 1], 2], [0, 0, [0, 0, 0], 1]]) {
        const ref = create(null, ...args),
            candidate = create(other.module, ...args);
        assert(candidate.columns);
        const out = new Float32Array(ref.cap * 6);
        for (let t = 0; t < 90; t++) {
            for (const g of [ref, candidate]) {
                if (t === 12) g[rename('input')]('split', true);
                g[rename('step')]();
            }
            const size = ref[rename('pack')](out);
            assert.equal(candidate[rename('pack')](), size);
            assert.deepEqual(candidate.out.subarray(0, size * 6), out.subarray(0, size * 6));
        }
    }
    await require('./wasm-semantics.cjs')(path.join(dir, 'semantics'));
    console.log('Independent pool, batch API, renamed classes and alternate modes matched');
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portable-'));
test(tmp)
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }))
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    });
