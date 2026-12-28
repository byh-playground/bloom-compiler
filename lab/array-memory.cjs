const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { compile, ProgramIR } = require('../compiler.cjs');
const { build } = require('../wasm/build.cjs');
const types = [
    'Int8Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'Int16Array',
    'Uint16Array',
    'Int32Array',
    'Uint32Array',
    'Float32Array',
    'Float64Array',
];
module.exports = async function checkMemory(dir, base) {
    const init =
        types.map((t, i) => 'this.v' + i + '=new ' + t + '(n);').join('') +
        `
 const buffer=new ArrayBuffer(n*8);
 this.words=new Float64Array(buffer);
 this.bytes=new Uint8Array(buffer, 1, n*8-1);
 this.words[1]=3.25;
 this.tail=this.words.subarray(1);
 this.same=this.words;
 this.empty=this.tail.subarray(n);`;
    const methods =
        types
            .map((t, i) => '/** @bloom optimize */ write' + i + '(i,v){this.v' + i + '[i]=v;return this.v' + i + '[i]}')
            .join('\n') +
        `
 /** @bloom optimize */ setWord(i,v){this.words[i]=v;return this.tail[i]}
 /** @bloom optimize */ setByte(i,v){this.bytes[i]=v;return this.words[0]}
 /** @bloom optimize */ fillTail(v){this.tail.fill(v);return this.tail.length}
 /** @bloom optimize */ alias(){return this.same===this.words}
 /** @bloom optimize */ distinct(){return this.tail===this.words}
 /** @bloom optimize */ increment(i,v){this.bytes[i]+=v;return this.bytes[i]}
 /** @bloom optimize */ end(i){return this.empty[i]}
`;
    const source = base
        .replace('constructor(n){', 'constructor(n){' + init)
        .replace(' /** @bloom optimize */\n occupied(i)', methods + ' /** @bloom optimize */ occupied(i)');
    const ir = new ProgramIR(source),
        js = compile(ir);
    assert.equal(js.report.mode, 'columns');
    const b = build(ir, dir);
    assert.deepEqual(js.report.ir, b.manifest.ir);
    const { createField } = await import(pathToFileURL(b.adapter));
    const Owner = Function(js.code + ';return Field')();
    for (const n of [4, 8193]) {
        const original = createField(null, n),
            compiled = new Owner(n),
            w = createField(b.module, n);
        assert(w.columns && w.live);
        const plan = js.bindMemory(compiled);
        assert.equal(plan.regions.length, 10);
        assert.equal(plan.views.length, 14);
        assert.deepEqual(plan.regions.at(-1).spans, [[0, n * 8]]);
        const gap = new Uint8Array(16);
        const sparse = require('../memory.cjs').bindMemory(
            { a: gap.subarray(1, 3), b: gap.subarray(7, 11) },
            ['a', 'b'],
            {},
            { a: 'Uint8Array', b: 'Uint8Array' },
        );
        assert.deepEqual(sparse.regions[0].spans, [
            [1, 3],
            [7, 11],
        ]);
        assert.equal(
            require('../memory.cjs').bindMemory({ a: new DataView(gap.buffer) }, ['a'], {}, { a: 'Uint8Array' }),
            null,
        );
        assert.equal(
            require('../memory.cjs').bindMemory(
                { a: new Uint8Array(new SharedArrayBuffer(8)) },
                ['a'],
                {},
                { a: 'Uint8Array' },
            ),
            null,
        );
        assert.equal(b.manifest.passes.storage, 'static');
        assert.equal(plan.views.find((v) => v.name === 'tail').offset, 8);
        assert.equal(plan.views.find((v) => v.name === 'bytes').offset, 1);
        assert.equal(w.tail[0], 3.25);
        assert.equal(w.words, w.same);
        assert.equal(w.words.buffer, w.bytes.buffer);
        assert.equal(w.tail.byteOffset - w.words.byteOffset, 8);
        assert.equal(w.bytes.byteOffset - w.words.byteOffset, 1);
        assert.equal(w.bytes.buffer, w.live.buffer);
        const compare = (method, ...args) => {
            const expect = original[method](...args);
            for (const g of [compiled, w]) assert.equal(g[method](...args), expect, method + ' ' + args);
        };
        compare('alias');
        compare('distinct');
        compare('end', 0);
        for (const [j, t] of types.entries()) {
            assert.equal(w['v' + j].constructor.name, t);
            for (const x of [
                0,
                -0,
                0.5,
                1.5,
                2.5,
                254.5,
                255,
                256,
                -1,
                1 / 3,
                2 ** 31,
                2 ** 32 + 1,
                -2147483649,
                Number.MAX_VALUE,
                NaN,
                Infinity,
                -Infinity,
            ]) {
                for (const i of [0, 1, n - 1, n, -1, 0.5, NaN]) compare('write' + j, i, x);
            }
            assert.deepEqual(w['v' + j], original['v' + j]);
        }
        for (const x of [42, 1 / 3, -0, NaN, Infinity, Number.MAX_VALUE]) {
            compare('setWord', 1, x);
            compare('setWord', 0, x);
            compare('setByte', 0, 42);
            compare('increment', 0, 255);
            compare('fillTail', x);
            assert.deepEqual(w.bytes, original.bytes);
            assert.deepEqual(w.tail, original.tail);
        }
    }
    console.log('Shared IR, JS columns and WASM matched for nine array types and overlapping views');
};
