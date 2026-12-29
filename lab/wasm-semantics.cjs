const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { build } = require('../wasm/build.cjs');
const src = `/** @bloom entity */
class Particle { size=0; update(n){this.size=n} }
class Field {
 #cells;
 #get(n){return this.#cells[n]}
 constructor(n){this.#cells=new Array(n).fill(null)}
 /** @bloom optimize */
 add(i,v){this.#cells[i]=new Particle();this.#get(i).update(v)}
 /** @bloom optimize */
 drop(i){this.#cells[i]=null}
 /** @bloom optimize */
 occupied(i){const a=this.#get(i);return !!a}
 /** @bloom optimize */
 sample(i){const a=this.#get(i);if(!a)return -1;return a.size}
}`;

module.exports = async function audit(dir) {
    function compare(id, js, wasm) {
        assert.deepEqual(
            ArrayBuffer.isView(wasm) ? Array.from(wasm) : wasm,
            ArrayBuffer.isView(js) ? Array.from(js) : js,
            id,
        );
    }
    async function run(id, s, opts, check) {
        const b = build(s, path.join(dir, id), opts),
            { createField } = await import(pathToFileURL(b.adapter));
        const w = createField(b.module, 4);
        assert.equal(Boolean(w.columns), true, id + ' engine');
        compare(id, check(createField(null, 4)), check(w));
        return b.manifest.passes;
    }
    const add = (method) => src.replace(' occupied(i)', ' ' + method + '\n /** @bloom optimize */ occupied(i)');
    await run(
        'bindings',
        add(`bindings(){
        var x=1; x=1.5; const saved=x; var x=2;
        let y=1; {let y=2; y=2.75; x=y}
        return saved+x+y
    }`),
        {},
        (o) => o.bindings(),
    );
    await run('strict', add('check(i){return (i>0)===1?3:6}'), {}, (o) => [o.check(0), o.check(1)]);
    await run('bool', add('has(i){const found = !!this.#get(i);return found}'), {}, (o) => {
        o.add(1, 3);
        return [o.has(1), typeof o.has(1)];
    });
    await run(
        'typed',
        add('write(i,v){this.list[i]=v;return this.list[i]}').replace(
            'constructor(n){',
            'constructor(n){this.list=new Uint8Array(n);',
        ),
        {},
        (o) => o.write(0, 256),
    );
    await run(
        'alias',
        add('write(i,v){this.list[i]=v;return this.other[i]}').replace(
            'constructor(n){',
            'constructor(n){this.list=new Float64Array(n);this.other=this.list.subarray(0);',
        ),
        {},
        (o) => o.write(0, 42),
    );
    await run(
        'getter',
        add('getSize(i){return this.#get(i)?.area > 0}').replace(' size=0;', ' size=0;get area(){return this.size+1}'),
        {},
        (o) => {
            o.add(0, 5);
            o.drop(0);
            return [o.getSize(0), o.getSize(1)];
        },
    );
    await run(
        'grid',
        add('write(i,v){this.list[i]=v;return Math.max(0,this.list[i-1])}').replace(
            'constructor(n){',
            'constructor(n){/** @bloom array f64 */ this.list=new Array(n).fill(0);',
        ),
        {},
        (o) => o.write(0, 42),
    );
    await run('update', add('calc(i){this.#get(i++).size+=2;return i}'), {}, (o) => {
        o.add(0, 3);
        o.add(1, 7);
        return [o.calc(0), o.sample(0), o.sample(1)];
    });
    await run(
        'missing',
        add('getAlert(){return this.alert}').replace('constructor(n){', 'constructor(n){this.alert=true;'),
        {},
        (o) => [o.getAlert(), typeof o.getAlert()],
    );
    const k =
        'export class K{/** @bloom optimize */ static lo(x,y){return Math.min(x,y)} /** @bloom optimize */ static hi(x,y){return Math.max(x,y)} /** @bloom optimize */ static small(x){return Math.min(0,x)} /** @bloom optimize */ static clamp(x){return Math.max(0,Math.sqrt(x))} /** @bloom optimize */ static toInt(x){return x|0} /** @bloom optimize */ static plus(x,b=1){return x+b}}';

    const b = build(k, path.join(dir, 'batch')),
        { createK, createJS } = await import(pathToFileURL(b.adapter));
    const js = createJS(Function(k.replace('export ', '') + ';return K')()),
        w = createK(b.module, 4, 2);
    for (const [key, input] of [
        ['small', [0, -0, NaN, 1]],
        ['clamp', [-1, 0, 1, 4]],
        ['toInt', [NaN, Infinity, -Infinity, 2 ** 53]],
        ['toInt', [0, 2147483648, 4294967297, -2147483649]],
    ]) {
        const test = (e) => e[key](new Float64Array(4), Float64Array.from(input));
        compare(key, test(js), test(w));
    }
    const edge = [
        0,
        -0,
        Infinity,
        -Infinity,
        NaN,
        Number.MIN_VALUE,
        Number.MAX_VALUE,
        -2147483648,
        2147483648,
        4294967297,
        -2147483649,
        0.1,
        -0.1,
    ];
    const x = new Float64Array(100000 + edge.length ** 2),
        y = new Float64Array(x.length);
    let i = 0;
    for (const a of edge)
        for (const b of edge) {
            x[i] = a;
            y[i++] = b;
        }
    // Generate raw IEEE-754 patterns, including subnormals and large exponents.
    const bits = new BigUint64Array(x.buffer);
    let seed = 657n;
    for (; i < x.length; i++) {
        seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1n);
        bits[i] = seed;
        y[i] = x[i - 1];
    }
    const batch = createK(b.module, x.length, 0);
    for (const key of ['lo', 'hi', 'toInt']) {
        const run = (e) => e[key](new Float64Array(x.length), x, ...(key === 'toInt' ? [] : [y]));
        compare(key, run(js), run(batch));
    }
    const shifted = (e) => {
        let data = Float64Array.of(1, 2, 3, 4, 5);
        return e.plus(data.subarray(1), data.subarray(0, 4), 10);
    };
    compare('overlapping views (independence assumption)', shifted(js), shifted(w));

    await run('postfix', add('calc(i){this.#get(i++).size++;return i}'), {}, (o) => {
        o.add(0, 3);
        o.add(1, 7);
        return [o.calc(0), o.sample(0), o.sample(1)];
    });
    const views = add('write(i,v){this.list[i]=v;return this.other[i]}').replace(
        'constructor(n){',
        'constructor(n){const data=new Float64Array(n*2);this.list=data.subarray(0,n);this.other=data.subarray(n);',
    );
    await run('disjoint', views, {}, (o) => o.write(0, 42));
    const scan = add(`scan(){
 let total=0,center=this.center,width=this.width;
 for(let row=center-width;row<=center+width;row+=width)
 for(let pos=row-2;pos<=row+2;pos++){
 let budget=0;
 for(let cursor=this.head[pos];budget++<5 && cursor>=0;cursor=this.next[cursor]){
 total+=cursor
 }
 total+=budget
 }
 return total
}`).replace(
        'constructor(n){',
        'constructor(n){/** @bloom i32 */this.center=7;/** @bloom i32 */this.width=5;/** @bloom array i32 */this.head=Array.from({length:15},(_,i)=>i);/** @bloom array i32 */this.next=new Array(15).fill(-1);',
    );
    const opts = {};
    await run(
        'parameter-var',
        scan.replace(
            'scan(){',
            `
        check(i){return this.helper(i)}
        helper(i){const x=this.#get(i).size;if(x<0){var i=1;}i=1.5;return i;}
        /** @bloom optimize */ scan(){`,
        ),
        opts,
        (o) => {
            o.add(0, 3);
            return o.check(0);
        },
    );
    const chain = Array.from(
        { length: 8 },
        (_, i) => `link${i}(){return ${i === 7 ? '-1' : 'this.link' + (i + 1) + '()'}}`,
    ).join('\n');
    await run(
        'chain',
        scan.replace('scan(){', `check(){return this.link0()} ${chain} /** @bloom optimize */ scan(){`),
        opts,
        (o) => o.check(),
    );
    assert.match(
        require('node:fs').readFileSync(path.join(dir, 'chain', 'game.rs'), 'utf8'),
        /fn owner_link0\([^)]*\) -> i32/,
    );
    const offsetFixture = scan.replace('constructor(n){', 'constructor(n){this.ids=new Uint16Array(1);').replace(
        'scan(){',
        `
        inspect(i){
            let pos=this.ids[i], offset=pos+1, j=0, total=0;
            if ((j++ ? this.head : this.next)[offset]===-1) total+=10;
            let heads=this.head;
            if (heads[offset]===1) total+=20;
            if (heads[offset]!==1) total+=40;
            for(let k=0;k<heads.length;k++) total+=heads[k];
            return total+j
        }
        /** @bloom optimize */ scan(){`,
    );
    await run('optional-base', offsetFixture, opts, (o) => [o.inspect(-1), o.inspect(0), o.inspect(1)]);
    const dispatch = scan.replace('size=0;', '/** @bloom u8 */ size=0;').replace(
        'scan(){',
        `
        select(i){
            const code=this.#get(i).size;
            const data=code===255?this.next:code===255?this.head:code===0?this.next:this.head;
            return data[3]
        }
        /** @bloom optimize */ scan(){`,
    );
    await run('byte-select', dispatch, opts, (o) =>
        Array.from({ length: 256 }, (_, i) => {
            o.add(0, i);
            return o.select(0);
        }),
    );
    assert.match(require('node:fs').readFileSync(path.join(dir, 'byte-select', 'game.rs'), 'utf8'), /u8;\s*256\]/);
    const single = add('truncate(i){return (this.#get(i).size/8)|0}').replace('size=0;', '/** @bloom f32 */ size=0;');
    await run('single-truncation', single, opts, (o) =>
        [...edge, 2147483520, -2147483520, 4294967808].map((x) => {
            o.add(0, Math.fround(x * 8));
            return o.truncate(0);
        }),
    );
    const checked = scan.replace(
        'scan(){',
        'matches(i){return this.head[i]===0} /** @bloom optimize */ different(i){return this.next[i]!==-1} /** @bloom optimize */ scan(){',
    );
    await run('checked', checked, opts, (o) =>
        [-1, -0, 0.5, 1, NaN, Infinity, 2147483648, 4294967296].map((i) => [o.matches(i), o.different(i)]),
    );
    const passes = await run('range', scan, opts, (o) => o.scan());
    assert.equal(passes.affine, 2);
    assert.equal(passes.links, 1);
    const varied = await run('stride', scan.replace('pos++', 'pos+=2').replace('pos<=row+2', 'pos<row+2'), opts, (o) =>
        o.scan(),
    );
    assert.equal(varied.affine, 2);
    const fractional = await run('fractional', scan.replace('row-2', 'row-1.5'), opts, (o) => o.scan());
    assert.equal(fractional.affine, 1);
    const observed = await run('observable', scan.replace('budget++<5', 'cursor!==-1 && budget++<5'), opts, (o) =>
        o.scan(),
    );
    assert.equal(observed.links, 0);
    const rectangle = scan
        .replace('let total=0', 'let heads=this.head,total=0')
        .replace('this.head[pos]', 'heads[pos]')
        .replace('center-width', 'center-2*width')
        .replace('center+width', 'center+2*width')
        .replace('this.center=7', 'this.center=12')
        .replaceAll('15', '25')
        .replace('let budget=0;', '')
        .replace('budget++<5 && ', '')
        .replace('total+=budget', '')
        .replace('total+=cursor', 'total=total*0.5+cursor');
    const probe = (o) =>
        [12, 0, 24, 7].map((c) => {
            o.center = c;
            return o.scan();
        });
    const wide = await run('rectangle', rectangle, opts, probe);
    assert.equal(wide.windows, 1);
    const large = await run('large', rectangle.replace('row-2', 'row-3'), opts, probe);
    assert.equal(large.windows, 0);
    const side = await run('side', rectangle.replace('cursor>=0', 'total++<100 && cursor>=0'), opts, probe);
    assert.equal(side.windows, 0);
    await require('./array-memory.cjs')(path.join(dir, 'memory'), src);
    await require('./mixed-views.cjs')(path.join(dir, 'mixed'), src);
    await require('./static-arrays.cjs')(path.join(dir, 'static-arrays'), src);
    await require('./independent.cjs')(path.join(dir, 'owned'), src);
    console.log('10 WASM regressions and index, view and numeric edge cases passed');
};
