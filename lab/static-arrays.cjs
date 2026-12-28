const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { build } = require('../wasm/build.cjs');
const { WasmBackend } = require('../wasm/emit.cjs');
const backend = new WasmBackend();
module.exports = async function verify(dir, base) {
    const init = `/** @bloom array i32 */this.ids=new Array(n).fill(7);
 this.high=new Float64Array(n).fill(2.5);
 this.low=new Float64Array(n).fill(-3.25);
 this.pixels=new Uint8ClampedArray(n);`;
    const fixture = (body, setup = init) =>
        base
            .replace('constructor(n){', 'constructor(n){' + setup)
            .replace(' occupied(i)', body + ' /** @bloom optimize */ occupied(i)');
    const source = fixture(` calc(i){const a=i?this.high:this.low;return this.forward(this.ids,i)+this.forward(a,i)}
 forward(v,i){const alias=v;return this.sampleCell(alias,i)}
 sampleCell(a,i){return a[i]}
 /** @bloom optimize */ viaVar(i){let x=0;x=this.high[i];return x}
 /** @bloom optimize */ viaChoice(i){return i?this.high[i]:this.high[0]}
 /** @bloom optimize */ viaParam(i){return this.identity(this.high[i])}
 identity(x){return x}
 /** @bloom optimize */ indirect(i){return this.forward(this.high,i)}
 /** @bloom optimize */ local(i){const x=this.high[i];return x}
 /** @bloom optimize */ plus(i){this.ids[i]+=1;return this.ids[i]}
 /** @bloom optimize */ present(){return !!this.ids&&!!this.high}
 /** @bloom optimize */ paint(i,v){this.pixels[i]=v;return this.pixels[i]}
 /** @bloom optimize */ choose(i){return i?this.high[i]:this.ids[i]}
 `);
    const result = build(source, dir);
    const rust = fs.readFileSync(path.join(dir, 'game.rs'), 'utf8');
    assert.doesNotMatch(rust, /read_view|write_view|fill_view|bind_view|\.kind\b|\.width\b/);
    assert.match(rust, /fn owner_sampleCell_typed_/);
    assert.match(rust, /fn owner_forward_typed_/);
    assert.match(rust, /load_mem_f64/);
    assert.match(rust, /store_mem_clamped/);
    const { createField } = await import(pathToFileURL(result.adapter));
    const js = createField(null, 4),
        w = createField(result.module, 4);
    assert(w.columns);
    assert.equal(w.present(), true);
    for (const i of [0, 1, 2, 3]) {
        for (const method of ['calc', 'choose', 'plus']) assert.equal(w[method](i), js[method](i));
        for (const v of [-1, 0.5, 1.5, 2.5, 254.5, 256, NaN]) assert.equal(w.paint(i, v), js.paint(i, v));
    }
    for (const method of ['local', 'indirect', 'viaVar', 'viaChoice', 'viaParam']) {
        assert.equal(w[method](5), undefined);
        w.high[0] = NaN;
        assert(Number.isNaN(w[method](0)));
    }
    const external = fixture(
        'store(i,v){this.a[i]=v;return this.b[0]}',
        '/** @bloom array i32 */this.a=a;/** @bloom array f64 */this.b=b;',
    ).replace('constructor(n)', 'constructor(n,a,b)');
    const ext = build(external, path.join(dir, 'external'));
    const factory = (await import(pathToFileURL(ext.adapter))).createField;
    function make(mod) {
        const buf = new ArrayBuffer(16);
        return factory(mod, 4, new Int32Array(buf), new Float64Array(buf));
    }
    const ref = make(null),
        compiled = make(ext.module);
    assert(compiled.columns);
    for (const [i, v] of [
        [1, 1072693248],
        [5, 123],
        [-1, 34],
        [0, 7],
    ])
        assert.equal(compiled.store(i, v), ref.store(i, v));
    assert.equal(compiled.a.byteOffset, compiled.b.byteOffset);
    const bad = [
        fixture('bad(i){return (i?this.ids:this.high)[0]}'),
        fixture('bad(i){let a=this.low;if(i)a=this.pixels;return a[i]}'),
        fixture('bad(i){return this.read(i?this.high:this.pixels,i)} read(a,i){return a[i]}'),
        fixture('bad(i){return this.unknown[i]}', 'this.unknown=new Array(n).fill(1);'),
        fixture('bad(i){return this.unknown[i]}', 'this.unknown=n?new Uint8Array(n):new Float32Array(n);'),
        fixture(
            'bad(i){return this.unknown[i]}',
            'this.unknown=new Uint8Array(n);if(n)this.unknown=new Float32Array(n);',
        ),
        fixture('bad(i){return this.read(this.unknown,i)} read(a,i){return a[i]}', 'this.unknown=n;'),
        ...[
            'this["a"]=new Float32Array(n)',
            'Object.assign(this,{a:new Float32Array(n)})',
            '[this.a]=[new Float32Array(n)]',
        ].map((assign) => fixture('bad(i){return this.a[i]}', 'this.a=new Uint8Array(n);if(n)' + assign + ';')),
        fixture('bad(i){return this.a[i]}', 'let a=new Uint8Array(n);if(n)[a]=[new Float32Array(n)];this.a=a;'),
    ];
    for (const code of [
        'if(n)this.a=new Uint8Array(n);',
        'this.a=new Uint8Array(n);if(n)this.reset(n);',
        'this.a=new Uint8Array(n);for(this.a of [new Float32Array(n)]){}',
        'let a=new Uint8Array(n);for(a of [new Float32Array(n)]){}this.a=a;',
    ])
        bad.push(fixture('bad(i){return this.a[i]} reset(n){this.a=new Float32Array(n)}', code));
    for (const s of bad) assert.throws(() => backend.generate(s), /Unsupported array at \d+:\d+/);
    assert.throws(() => build(bad[0], dir), /conflicting array types/);
    assert.deepEqual(fs.readdirSync(dir), ['external']);
    console.log('Static array diagnostics, specialization and mixed scalar reads passed');
};
