const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { build } = require('../wasm/build.cjs');
const { byCode } = require('../formats.cjs');
const { compile } = require('../compiler.cjs');

module.exports = async function independent(dir, base) {
    const codes = Object.keys(byCode);
    const fields = codes.map((k) => '/** @bloom array ' + k + ' */ this.b_' + k + '=new Array(n).fill(0);').join('\n');
    const methods = codes
        .map((k) => '/** @bloom optimize */ put_' + k + '(i,v){this.b_' + k + '[i]=v;return this.b_' + k + '[i]}')
        .join('\n');
    const src = base
        .replace(
            'size=0;',
            `size=0;/** @bloom f32 */ x=1;/** @bloom u8 */ t=0;/** @bloom f64 */ weight=1;/** @bloom i32 */ id=1;`,
        )
        .replace('constructor(n){', 'constructor(n){' + fields)
        .replace(
            ' occupied(i)',
            ` move(i,v){const p=this.#get(i);p.x++;p.x--;p.x+=1;p.t=v;p.id=2;return p.x+p.t+p.id}
 /** @bloom optimize */ scan(i){const k=this.b_u16[i];let sum=0;for(let j=0;j<4;j++){let a=k+(j===0?-1:1);if(this.b_i32[a]===0)sum+=1}return sum}
 /** @bloom optimize */ loop(){let total=0;for(let i=0;i<4;i++){if(i===1)continue;if(i===3)break;total+=i}return total}
 ${methods}
 /** @bloom optimize */ occupied(i)`,
        );
    assert.throws(() => build(src.replace('id=1;', 'id=0.25;'), dir), /i32 initializer/);
    const b = build(src, dir);
    const js = compile(src);
    const { createField } = await import(pathToFileURL(b.adapter));
    const g = createField(b.module, 8);
    assert(g.columns);
    assert.deepEqual(b.manifest.abi.spans, []);
    for (const [k, t] of Object.entries({ x: 'f32', t: 'u8', id: 'i32', weight: 'f64' }))
        assert.equal(b.manifest.schema[k], t);
    g.add(0, 1);
    assert.equal(g.move(0, 256), 4);
    assert.equal(g.move(0, -1), 260);
    assert.equal(g.scan(8), 0);
    assert.equal(g.scan(0), 3);
    assert.equal(g.loop(), 2);
    const ref = createField(null, 8);
    assert(js.bindMemory(ref));
    for (const k of codes) {
        const key = 'b_' + k,
            Type = globalThis[byCode[k]];
        assert.equal(g[key].constructor, Type);
        for (const x of [1, 2, 0, 123]) {
            ref[key][3] = x;
            assert.equal(g['put_' + k](3, x), ref[key][3]);
        }
        if (k !== 'i32')
            for (const x of [0.1, 255.5, -1, NaN, Infinity, 2 ** 33 + 1]) {
                const a = new Type([x]);
                assert.equal(g['put_' + k](3, x), a[0]);
            }
    }
    const choice = base
        .replace(
            'constructor(n){',
            'constructor(n){/** @bloom array f64 */ this.a=new Array(n).fill(2);this.b=new Float64Array(n).fill(4);this.fixed=new Float32Array(8);',
        )
        .replace(
            ' occupied(i)',
            ' choose(i){const a=i?this.a:this.b;return a[0]+this.fixed[0]} /** @bloom optimize */ occupied(i)',
        );
    const z = build(choice, path.join(dir, 'choice'));
    const mix = (await import(pathToFileURL(z.adapter))).createField(z.module, 8);
    assert(mix.columns);
    assert.deepEqual(z.manifest.abi.banks.own_f32, ['fixed']);
    assert.equal(mix.choose(0), 4);
    assert.equal(mix.choose(1), 2);
    const ints = choice.replace('array f64', 'array i32').replace('Float64Array(n)', 'Int32Array(8)');
    const w = build(ints, path.join(dir, 'ints'));
    const z2 = (await import(pathToFileURL(w.adapter))).createField(w.module, 8);
    assert(z2.columns);
    assert.equal(z2.choose(0), 4);
    assert.equal(z2.choose(1), 2);
    console.log('Independent typed arrays, columns and shared choices matched');
};
