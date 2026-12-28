import { pathToFileURL } from 'node:url';
import path from 'node:path';
if (!process.argv[2]) throw Error('Pass the v0.4 checkout path');
import fs from 'node:fs';
import assert from 'node:assert/strict';
import input from './replay.cjs';
const engines = [];
for (const root of [process.argv[2], process.cwd()]) {
    const src = path.resolve(root, 'dist/wasm/slime');
    const { createBattle } = await import(pathToFileURL(src + '.mjs'));
    const module = new WebAssembly.Module(fs.readFileSync(src + '.wasm'));
    engines.push((n) => createBattle(module, n));
}
const ms = [[], []];
for (let r = -1; r < 3; r++) {
    const games = engines.map((fn) => fn(r < 0 ? 5000 : 50000));
    const views = games.map((g) => new Float32Array(g.cap * 6));
    for (let t = 0; t < (r < 0 ? 200 : 320); t++) {
        const sizes = [];
        for (let j = 0; j < 2; j++) {
            const i = (j + r + t) & 1,
                g = games[i],
                start = performance.now();
            input(g, t);
            g.step();
            sizes[i] = g.pack(views[i]);
            if (r >= 0) ms[i].push(performance.now() - start);
        }
        assert.equal(sizes[0], sizes[1]);
        assert(Buffer.from(views[0].buffer, 0, sizes[0] * 24).equals(Buffer.from(views[1].buffer, 0, sizes[1] * 24)));
    }
}
for (const a of ms) {
    a.sort((a, b) => a - b);
    console.log(a[479], a[911]);
}
