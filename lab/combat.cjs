'use strict';
const fs = require('node:fs'),
    path = require('node:path'),
    assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { compileRust } = require('../wasm/build.cjs');
const { measure, percentile } = require('./paired-worlds.cjs');
function kernel(code) {
    const start = code.indexOf('    #[inline(always)]\n    fn owner_near(');
    const end = code.indexOf('\n    }', start);
    assert(start >= 0 && end > start);
    return code.slice(start, end + 6);
}
module.exports = async function combat({ dir, adapter, n, ticks, compare, state, short, compiled }) {
    const game = fs.readFileSync(path.join(dir, 'game.rs'), 'utf8');
    const manual = game.replace(kernel(game), () =>
        kernel(fs.readFileSync(path.join(__dirname, 'slime-specialist.rs.in'), 'utf8')),
    );
    assert.notEqual(manual, game);
    function build(name, code) {
        fs.writeFileSync(path.join(dir, name + '.rs'), code);
        compileRust(dir, name);
        return new WebAssembly.Module(fs.readFileSync(path.join(dir, name + '.wasm')));
    }
    const source = fs.readFileSync(adapter, 'utf8').replace('return world;', 'world.probe={m,w};return world;');
    const file = path.join(dir, 'combat.mjs');
    fs.writeFileSync(file, source);
    const { createBattle } = await import(pathToFileURL(file));
    const make = (mod) => () => {
        const g = createBattle(mod, n);
        assert(g.columns && g.queue.length <= 65536);
        return state(g);
    };
    const current = make(compiled),
        hand = make(build('near_only', manual));
    measure('untouched ticks, only near differs', { current, repeat: current, hand }, ticks, compare, short);
    const variants = [game, manual].map((s, i) =>
        make(
            build(
                'probe' + i,
                s
                    .replace('fn owner_near(', 'fn search(')
                    .replace('struct World {', 'struct World {queries:Vec<[i32;6]>,query_count:usize,query_mode:i32,')
                    .replace(
                        'Box::new(World {',
                        'Box::new(World {queries:vec![[0;6];cap*3],query_count:0,query_mode:0,',
                    ) + fs.readFileSync(path.join(__dirname, 'combat-probe.rs.in'), 'utf8'),
            ),
        ),
    );
    const tape = [],
        counts = [],
        seen = new Int32Array(current().g.cap);
    const record = variants.map((fn) => fn()),
        ref = current();
    let total = 0;
    for (let t = 0; t < ticks; t++) {
        ref.count = ref.tick(t);
        const traces = record.map((s) => {
            const { m, w } = s.g.probe,
                ptr = m.begin_queries(w, 0);
            s.count = s.tick(t);
            compare(ref, s, t);
            return new Int32Array(m.memory.buffer, ptr, 6 * m.query_count(w));
        });
        assert.deepEqual(traces[0], traces[1], 'near arguments/answer ' + t);
        const row = traces[0].slice();
        let count = 0;
        for (let j = 0; j < row.length; j += 6) {
            const unit = row[j];
            assert(unit >= 0 && unit < seen.length);
            const first = seen[unit] !== t + 1;
            seen[unit] = t + 1;
            row[j + 4] |= Number(first) << 1;
            count += Number(first);
        }
        tape.push(row);
        counts.push(count);
        total += row.length / 6;
    }
    console.log(
        'live queries',
        total,
        'first per slot/tick',
        counts.reduce((a, b) => a + b, 0),
    );
    function replay(i, mode) {
        return () => {
            const s = variants[i](),
                { m, w } = s.g.probe;
            s.before = (t) => new Int32Array(m.memory.buffer, m.begin_queries(w, mode), tape[t].length).set(tape[t]);
            s.after = (t) => assert.equal(m.query_count(w) * 6, tape[t].length);
            return s;
        };
    }
    const a = replay(0, 1);
    const rows = measure(
        'first search per slot, remaining calls replayed',
        { current: a, repeat: a, hand: replay(1, 1), replay: replay(0, 2) },
        ticks,
        compare,
        short,
    );
    if (short) return;
    const usable = rows.flatMap((row, i) => {
        const n = counts[30 + (i % (ticks - 30))];
        return n ? [row.slice(0, 3).map((ms) => ((ms - row[3]) * 1e6) / n)] : [];
    });
    console.log(
        'estimated ns/search vs replay, current/repeat/hand',
        [0, 1, 2].map((j) => {
            const a = usable.map((v) => v[j]);
            return { median: percentile(a), negativeFraction: a.filter((v) => v < 0).length / a.length };
        }),
    );
};
