'use strict';
const assert = require('node:assert/strict');
const percentile = (a, p = 0.5) => a.toSorted((x, y) => x - y)[Math.ceil(a.length * p) - 1];
const fixed = (x) => +x.toFixed(5);

// Rotate both directions so every world occupies every position equally.
// Setup, tape loading, comparisons and reporting never enter the timed interval.
function measure(label, factories, ticks, compare, check = false) {
    const names = Object.keys(factories),
        n = names.length,
        rows = [],
        rounds = [];
    for (let r = 0; r < (check ? 1 : n === 3 ? 6 : 4); r++) {
        global.gc?.();
        const states = Object.values(factories).map((make) => make());
        assert(n === 3 || n === 4);
        const order = n === 4 ? [0, 1, 3, 2] : r >= 3 ? [2, 1, 0] : [0, 1, 2];
        const batch = [];
        for (let t = 0; t < ticks; t++) {
            const row = [];
            for (const j of order) {
                const i = (j + t + r) % n,
                    s = states[i];
                s.before?.(t);
                const start = performance.now();
                s.count = s.tick(t);
                row[i] = performance.now() - start;
                s.after?.(t);
            }
            for (let i = 1; i < n; i++) compare(states[0], states[i], t);
            if (t >= 30) {
                rows.push(row);
                batch.push(row);
            }
        }
        rounds.push(names.map((_, i) => fixed(percentile(batch.map((a) => a[i])))));
    }
    console.log(label, names, rounds);
    if (!check)
        for (let i = 0; i < n; i++) {
            const values = rows.map((a) => a[i]);
            console.log(
                names[i],
                values.length,
                'p50/p95 ms',
                fixed(percentile(values)),
                fixed(percentile(values, 0.95)),
                'paired % vs first',
                fixed(percentile(rows.map((a) => 100 * (a[i] / a[0] - 1)))),
            );
        }
    return rows;
}
module.exports = { measure, percentile };
