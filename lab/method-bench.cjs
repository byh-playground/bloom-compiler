'use strict';
const fs = require('node:fs'),
    path = require('node:path'),
    assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { compileRust } = require('../wasm/build.cjs');
const input = require('./replay.cjs');

function probe(dir, name) {
    let code = fs.readFileSync(path.join(dir, name + '.rs'), 'utf8');
    for (const method of ['build', 'near', 'mapTargets']) {
        const tag = 'fn owner_' + method + '(';
        assert.equal(code.split(tag).length, 2);
        code = code.replace(tag, 'fn kernel_' + method + '(');
    }
    code = code
        .replace('struct World {', 'struct World {trace:Vec<[i32;6]>,sampler:u32,')
        .replace('Box::new(World {', 'Box::new(World {trace:Vec::with_capacity(cap*3),sampler:0,');
    const file = name + '_probe';
    fs.writeFileSync(
        path.join(dir, file + '.rs'),
        code + fs.readFileSync(path.join(__dirname, 'method-probes.rs.in'), 'utf8'),
    );
    compileRust(dir, file);
    return new WebAssembly.Module(fs.readFileSync(path.join(dir, file + '.wasm')));
}
const q = (a, p = 0.5) => a.slice().sort((x, y) => x - y)[Math.ceil(a.length * p) - 1];
const bytes = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
function instrument(create, mod, n, verify) {
    let started, g;
    const times = [[], [], [], []],
        snapshots = [];
    function stamp(event) {
        if (!(event & 1)) {
            started = performance.now();
            return;
        }
        const elapsed = performance.now() - started;
        const series = times[event >> 1];
        series.push(elapsed);
        if (verify && event < 7 && series.length % 5 === 1) {
            const arrays =
                event === 1 ? [g.a, g.e, g.food, g.next, g.columns.cellId] : [event === 3 ? g.front : g.guard, g.queue];
            for (const array of arrays) snapshots.push(Buffer.from(bytes(array)));
        }
    }
    g = create(mod, n, stamp);
    assert(g.columns && g.queue.length <= 65536);
    const { m, w } = g.probes;
    const ptr = m.trace_ptr(w);
    const out = new Float32Array(g.cap * 6);
    return {
        g,
        times,
        snapshots,
        out,
        step(t, r) {
            times.forEach((a) => (a.length = 0));
            snapshots.length = 0;
            m.reset_trace(w, Math.imul(t + 1, 2654435761) + r);
            input(g, t);
            g.step();
            this.count = g.pack(out);
            assert.equal(m.trace_ptr(w), ptr);
            this.trace = Buffer.from(m.memory.buffer, ptr, m.trace_len(w) * 24);
        },
    };
}
module.exports = async function methods({ dir, adapter, n, ticks, rounds, compare, short }) {
    const js = fs
        .readFileSync(adapter, 'utf8')
        .replace('function create(module, ...args) {', 'function create(module, n, stamp) {const args=[n];')
        .replace('env: Math', 'env: Object.assign(Object.create(Math),{stamp})')
        .replace('return world;', 'world.probes={m,w};return world;');
    const file = path.join(dir, 'probes.mjs');
    fs.writeFileSync(file, js);
    const { createBattle } = await import(pathToFileURL(file));
    const modules = ['game', 'manual'].map((k) => probe(dir, k));
    const data = [[], [], [], []],
        samples = [];
    for (let r = 0; r <= (short ? 0 : rounds); r++) {
        global.gc?.();
        const states = modules.map((mod) => instrument(createBattle, mod, n, r === 0));
        const [a, b] = states;
        let calls = 0,
            builds = 0,
            maps = 0;
        for (let t = 0; t < ticks; t++) {
            for (const state of (t + r) % 2 ? states : [b, a]) state.step(t, r);
            compare(a, b, t);
            assert(a.trace.equals(b.trace), 'near arguments/answer ' + t);
            calls += a.trace.length / 24;
            builds += a.times[0].length / 5;
            maps += (a.times[1].length + a.times[2].length) / 5;
            assert.equal(a.snapshots.length, b.snapshots.length);
            a.snapshots.forEach((v, i) => assert(v.equals(b.snapshots[i]), 'table ' + t));
            for (let k = 0; k < 4; k++) {
                const x = a.times[k],
                    y = b.times[k];
                assert.equal(x.length, y.length);
                if (!r || t < 30) continue;
                if (k === 3) {
                    for (let j = 0; j < x.length; j++) samples.push([(x[j] * 1e6) / 128, (y[j] * 1e6) / 128]);
                    if (x.length) data[k].push([x, y].map((z) => (q(z) * 1e6) / 128));
                } else {
                    assert.equal(x.length % 5, 0);
                    for (let j = 0; j < x.length; j += 5) data[k].push([x, y].map((z) => q(z.slice(j, j + 5))));
                }
            }
        }
        console.log({ r, calls, builds, maps });
        assert(calls && builds && maps);
    }
    if (short) return;
    const report = (name, rows) => {
        assert(rows.length > 0, name);
        const stats = [0, 1].map((i) =>
            [0.5, 0.95].map(
                (p) =>
                    +q(
                        rows.map((v) => v[i]),
                        p,
                    ).toFixed(6),
            ),
        );
        console.log(name, rows.length, stats, 'paired ratio', q(rows.map(([x, y]) => x / y)));
    };
    report('build ms', data[0]);
    report('near ns per warm query (tick medians)', data[3]);
    report('near ns per warm query (all samples)', samples);
    report('mapTargets ms', data[1].concat(data[2]));
    report('front ms', data[1]);
    report('guard ms', data[2]);
};
