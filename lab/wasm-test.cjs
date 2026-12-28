const { build, example } = require('./slime.cjs');
const { backend } = require('./slime.cjs');
const { strict: assert } = require('node:assert'),
    fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path');
const { pathToFileURL } = require('node:url');
const input = require('./replay.cjs');
const bytes = (a, n) => Buffer.from(a.buffer, a.byteOffset, n * 4);
async function verify(src, dir, n, ticks) {
    const { module, manifest, adapter } = build(src, dir);
    const { createBattle } = await import(pathToFileURL(adapter));
    const ref = createBattle(null, n),
        w = createBattle(module, n);
    assert.equal(manifest.methods.length, 15);
    assert.deepEqual(manifest.ir.roots, ['divide', 'join', 'step', 'pack']);
    assert(w.columns);
    assert(!createBattle(module, 10, 0, [0, 0.5, 0], 0).columns);
    const out = new Float32Array(ref.cap * 6);
    const fields = Object.keys(manifest.schema);
    for (let t = 0; t < ticks; t++) {
        for (const b of [ref, w]) {
            input(b, t);
            b.step();
        }
        const size = ref.pack(out);
        assert.equal(w.pack(), size);
        assert(bytes(w.out, size * 6).equals(bytes(out, size * 6)), 'pack ' + t);
        for (const k of ['ally', 'enemy', 'count', 'tick', 'kills']) assert.equal(w[k], ref[k], k + ' ' + t);
        assert.deepEqual(Array.from(w.free), ref.free);
        if (n > 500 && t % 40 !== 0 && t !== ticks - 1) continue;
        const slots = ref.readSlots();
        for (let i = 0; i < ref.count; i++) {
            assert.equal(w.next[i], ref.next[i]);
            const u = slots[i];
            if (!u) {
                assert.equal(w.live[i], 0);
                continue;
            }
            for (const f of fields)
                if (!Object.is(u[f], w.columns[f][i])) assert.fail([f, t, i, u[f], w.columns[f][i]].join('/'));
        }
        for (const f of manifest.abi.arrays) assert.deepEqual(Array.from(w[f]), Array.from(ref[f]));
    }
    console.log('OK', 2 * n, ticks, w.ally, w.enemy, w.kills);
    return Buffer.from(bytes(w.out, w.pack() * 6));
}
async function main() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-wasm-'));
    try {
        const base = await verify(example, path.join(dir, 'base'), 500, 320);
        await verify(
            example.replace('c = this.#unit(i).cellId,', 'c = i ? this.#unit(i).cellId : 0,'),
            path.join(dir, 'edge'),
            100,
            40,
        );
        await verify(example.replace('class Unit {', 'class Unit { extra=0.1;'), path.join(dir, 'wide'), 100, 30);
        const changed = example.replace('2.35', '3.1').replace('>= 20', '>= 25');
        assert.notDeepEqual(await verify(changed, path.join(dir, 'tuned'), 500, 320), base);
        const unsupported = example.replace('this.mass - part', 'audit(this) - part');
        assert.throws(() => backend.generate(unsupported), /Unsupported/);
        assert.throws(() => build(unsupported, path.join(dir, 'base')), /Unsupported/);
        for (const f of ['slime.wasm', 'slime.mjs', 'slime.rs', 'manifest.json'])
            assert(!fs.existsSync(path.join(dir, 'base', f)));
        assert.throws(() => backend.generate(example.replace('this.free.pop()', 'this.free.shift()')), /Unsupported/);

        if (process.argv.includes('--large')) await verify(example, path.join(dir, 'large'), 50000, 320);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
