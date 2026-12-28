const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { compile, ProgramIR } = require('../compiler.cjs');
const { build } = require('../wasm/build.cjs');

module.exports = async function mixed(dir, base) {
    const source = base
        .replace(
            'constructor(n){',
            `constructor(n,ids){
 /** @bloom array i32 */ this.ids=ids;
 /** @bloom array f64 */ this.weights=new Array(n).fill(0.125);
 const buffer=new ArrayBuffer(n*8);
 /** @bloom array i32 */ this.words=new Int32Array(buffer,4,n);
 this.bytes=new Uint8Array(buffer,5,n*4-1);
 this.tail=this.words.subarray(1);
 this.same=this.words;
 this.scale=new Float32Array(n);
 `,
        )
        .replace(
            ' occupied(i)',
            ` put(i,v){this.ids[i]=v;return this.ids[i]}
 /** @bloom optimize */ read(i){return this.ids[i]}
 /** @bloom optimize */ copy(i){this.words[i]=this.ids[i];return this.bytes[i]}
 /** @bloom optimize */ alias(){return this.same===this.words}
 /** @bloom optimize */ byte(i,v){this.bytes[i]=v;return this.tail[0]}
 /** @bloom optimize */ mul(i,v){this.scale[i]=v;this.weights[i]+=this.scale[i];return this.weights[i]}
 /** @bloom optimize */ fill(v){this.ids.fill(v);return this.ids.length}
 /** @bloom optimize */ occupied(i)`,
        );
    const ir = new ProgramIR(source),
        js = compile(ir),
        result = build(ir, dir);
    assert.equal(result.manifest.passes.storage, 'static');
    assert.deepEqual(result.manifest.ir, js.report.ir);
    const { createField } = await import(pathToFileURL(result.adapter));
    const Owner = Function(js.code + ';return Field')();
    for (const n of [4, 8193]) {
        const make = () => Array.from({ length: n }, (_, i) => i - 2);
        const ref = createField(null, n, make()),
            compiled = new Owner(n, make()),
            w = createField(result.module, n, make());
        assert(w.columns && w.ids instanceof Int32Array && w.weights instanceof Float64Array);
        const plan = js.bindMemory(compiled);
        for (const [name, width] of [
            ['ids', 4],
            ['weights', 8],
        ]) {
            const v = plan.views.find((x) => x.name === name);
            assert.equal(plan.regions[v.storage].bytes, n * width);
        }
        assert.equal(w.words, w.same);
        assert.equal(w.tail.byteOffset - w.words.byteOffset, 4);
        assert.equal(w.bytes.byteOffset - w.words.byteOffset, 1);
        const test = (k, ...args) => {
            const expected = ref[k](...args);
            for (const g of [compiled, w]) assert.equal(g[k](...args), expected, k);
        };
        test('alias');
        test('read', n);
        test('read', 0);
        test('put', 1, -2147483648);
        test('copy', 1);
        test('byte', 3, 255);
        test('put', n - 1, 2147483647);
        test('copy', n - 1);
        test('mul', 0, 1 / 3);
        test('fill', -1);
        for (const key of ['ids', 'weights', 'scale', 'words', 'bytes', 'tail'])
            assert.deepEqual([...w[key]], [...ref[key]]);
    }
    for (const a of [[0.1], [-0], [2147483648], [NaN], new Array(3), new Uint32Array(4)])
        assert(!createField(result.module, 4, a).columns);
    console.log('Mixed i32, f64, shared typed views, offsets and invalid inputs passed');
};
