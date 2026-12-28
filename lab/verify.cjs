const { A, C, trial, output } = require('./build.cjs'),
    { compile } = require('../compiler.cjs');
const assert = require('node:assert/strict'),
    fs = require('fs');
const cmp = compile(C),
    D = cmp.code;
assert.equal(cmp.report.status, 'compiled');
const app = fs.readFileSync(output, 'utf8');
assert(app.includes('<script id=sourceD type=text/plain>\n' + D + '</script>'));
const dirty = C.replace('return this.#data.mass[', 'this.reads++; return this.#data.mass[');
const guarded = compile(dirty);
assert(guarded.code.includes('this.reads++'));
assert(guarded.code.includes('this.mass -= part'));
assert.equal(compile(C, { enabled: false }).code, C);
const input = new Function(trial + ';return input')();
const P = fs.readFileSync('../examples/slime.js', 'utf8'),
    E = fs.readFileSync('../dist/slime.js', 'utf8');
assert.equal(E, compile(P).code);
assert.equal(compile(P).report.status, 'compiled');
assert(E.includes('#$bcView'));
assert.equal(compile(P, { enabled: false }).code, P);
for (const changed of [
    P.replace('x = 0;', 'x = Date.now();'),
    P.replace('new Unit()', 'new Unit(1)'),
    P + ';Battle.prototype.step=null',
    P + '{',
]) {
    assert.notEqual(changed, P);
    assert.equal(compile(changed).code, changed);
}
const tuned = P.replace('2.35', '3.1').replace('>= 20', '>= 25');
const tunedBuild = compile(tuned);
assert.equal(tunedBuild.report.status, 'compiled');
const mixed = require('./mixed.cjs').mixedInput(P);
const mixedBuild = compile(mixed);
assert.equal(mixedBuild.report.status, 'compiled');
assert.equal(mixedBuild.report.methods.find((m) => m.name === 'pack').status, 'original');
assert.equal(mixedBuild.report.methods.find((m) => m.name === 'step').status, 'compiled');
const untyped = compile(P, { typed: false });
assert.equal(untyped.report.status, 'compiled');
assert.equal(untyped.report.numeric, undefined);
const numeric = compile(P).report.numeric;
assert.equal(Object.keys(numeric).length, 14);
const raw = { A, C, D, P, E, M: mixedBuild.code, J: untyped.code };
function open(key) {
    let src = raw[key];
    const field =
        key === 'A'
            ? 'this'
            : key === 'P' || key === 'M'
              ? 'this.#units'
              : key === 'E' || key === 'J'
                ? '[this.#units,this.#$bcData,this.#$bcViews]'
                : 'this.#data';
    return new Function(
        src.replace('class Battle {', 'class Battle { debug(){ return ' + field + '; }') + ';return Battle',
    )();
}
function verify(n, ticks, stage, kind, tech, custom) {
    let bs = Object.keys(raw).map((k) => new (open(k))(n, stage, tech, kind)),
        out = bs.map((b) => new ArrayBuffer(b.cap * 24));
    const columns = 'x y mass ox oy dx dy type cd flash lock seen next target cell pair'.split(' ');
    const keys = 'tick kills ally enemy count split merge absorb mx my st mt'.split(' ');
    function equal(u, v, len, k, t) {
        if (
            !Buffer.from(u.buffer, 0, len * u.BYTES_PER_ELEMENT).equals(
                Buffer.from(v.buffer, 0, len * v.BYTES_PER_ELEMENT),
            )
        )
            throw Error('mismatch ' + [n, k, t]);
    }
    let tick = 0;
    for (let t = 0; t < ticks; t++) {
        for (let b of bs) {
            (custom || input)(b, t);
            b.step();
        }
        let a = bs[0],
            m = a.pack(out[0]);
        tick = a.tick;
        for (let i = 1; i < bs.length; i++) {
            let c = bs[i];
            for (let k of keys) assert.equal(a[k], c[k], k);
            assert.deepEqual(a.free, c.free);
            if (i <= 2) {
                for (let k of columns) equal(a.debug()[k], c.debug()[k], a.cap, k, t);
                for (let k of ['a', 'e', 'food', 'guard', 'front', 'queue']) equal(a[k], c[k], a[k].length, k, t);
            }
            assert.equal(m, c.pack(i <= 2 ? out[i] : new Float32Array(out[i])));
            if ((i === 4 || i === 6) && (n <= 500 || t % 40 === 0 || t === ticks - 1)) {
                const units = bs[3].debug(),
                    [rows, data, handles] = c.debug();
                assert(!handles.some(Boolean));
                for (const [key, column] of Object.entries(data)) {
                    assert.equal(column.constructor.name, i === 4 ? numeric[key].type : 'Array', key + ' at tick ' + t);
                }
                for (let id = 0; id < c.count; id++) {
                    const unit = units[id];
                    if (!unit) {
                        assert.equal(rows[id], 0);
                        continue;
                    }
                    for (const key of Object.keys(unit)) {
                        if (!Object.is(unit[key], data[key][rows[id]])) throw Error([key, id, t]);
                    }
                }
            }
            assert(Buffer.from(out[0], 0, m * 24).equals(Buffer.from(out[i], 0, m * 24)));
        }
        if (!a.enemy || a.mass[0] <= 0) break;
    }
    console.log(
        JSON.stringify({
            n,
            stage,
            kind,
            tick,
            ally: bs[0].ally,
            enemies: bs[0].enemy,
            kills: bs[0].kills,
        }),
    );
    for (let b of bs.slice(1, 3)) {
        const id = b.spawn(2, 1, 1, 10),
            old = b.unit(id);
        assert.equal(old, b.unit(id));
        b.erase(id);
        assert.equal(b.unit(id), null);
        assert.equal(b.spawn(2, 0, 0, 9), id);
        assert.notEqual(old, b.unit(id));
        assert(!old.alive);
        assert.throws(() => old.mass++);
        assert.throws(() => (old.x = 4));
        assert.equal(b.unit(id).mass, 9);
        assert.equal(b.unit(id).x, 0);
    }
}
verify(process.argv.includes('--large') ? 50000 : 1000, 320, 0, 0, [0, 0, 0]);
verify(0, 320, 0, 0, [0, 0, 0]);
verify(500, 400, 0, 2, [1, 2, 1], () => {});
verify(0, 500, 3, 1, [0, 1, 0], () => {});
for (let k = 1; k <= 6; k++) {
    let seed = k,
        seq = Array.from({ length: 200 }, () => {
            seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
            return seed % 17;
        });
    verify(k % 2 ? 500 : process.argv.includes('--large') ? 5000 : 800, 200, 0, k % 3, [k, 2, 2], (b, t) => {
        const r = seq[t];
        if (r < 4) b.input(r < 2 ? 'split' : 'merge', !!(r % 2));
        else if (r < 7) b.input('move', [r - 5, (t % 3) - 1]);
    });
}
console.log('All state, snapshots and stale handle checks passed');

const engines = [tuned, tunedBuild.code].map(
    (src) => new (new Function(src + ';return Battle')())(500, 0, [0, 0, 0], 0),
);
const buffers = engines.map((b) => new Float32Array(b.cap * 6));
for (let t = 0; t < 180; t++) {
    const sizes = engines.map((b, i) => {
        input(b, t);
        b.step();
        return b.pack(buffers[i]);
    });
    assert.equal(sizes[0], sizes[1]);
    assert.deepEqual(buffers[0], buffers[1]);
}
console.log('Tuned build matched 180 snapshots');
