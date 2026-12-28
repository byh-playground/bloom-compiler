// Build-time factory for the trusted sample. No eval or JS field access in the WASM tick.
function factory(Battle, manifest) {
    const types = { f32: Float32Array, f64: Float64Array, u8: Uint8Array, i32: Int32Array };
    class WasmBattle {
        constructor(module, n, initial) {
            const m = new WebAssembly.Instance(module, { env: Math }).exports;
            const w = m.init(n, initial.cap, initial.w, initial.h, initial.gw, initial.a.length);
            this.m = m;
            this.wasmWorld = w;
            this.cap = initial.cap;
            this.w = initial.w;
            this.h = initial.h;
            this.columns = {};
            const units = initial.readSlots();
            const memory = m.memory.buffer;
            let index = 0;
            for (const [name, type] of Object.entries(manifest.schema)) {
                const col = (this.columns[name] = new types[type](memory, m.ptr(w, index++), this.cap));
                if (name === 'next') col.set(initial.next);
                else for (let i = 0; i < initial.count; i++) col[i] = units[i][name];
            }
            for (const name of manifest.grids) {
                this[name] = new Int32Array(memory, m.ptr(w, index++), initial.a.length);
                this[name].set(initial[name]);
            }
            this.out = new Float32Array(memory, m.ptr(w, index), this.cap * 6);
        }
        stat(i) {
            return this.m.stat(this.wasmWorld, i);
        }
        get ally() {
            return this.stat(0);
        }
        get enemy() {
            return this.stat(1);
        }
        get kills() {
            return this.stat(2);
        }
        get tick() {
            return this.stat(3);
        }
        get count() {
            return this.stat(4);
        }
        get free() {
            return new Uint32Array(this.m.memory.buffer, this.stat(6), this.stat(5));
        }
        input(k, v) {
            const w = this.wasmWorld;
            if (k === 'move') this.m.command(w, 0, false, v[0], v[1]);
            else if (k === 'split' || k === 'merge') this.m.command(w, k === 'split' ? 1 : 2, Boolean(v), 0, 0);
        }
        step() {
            this.m.step(this.wasmWorld);
        }
        pack(out = this.out) {
            const n = this.m.pack(this.wasmWorld);
            if (out !== this.out) out.set(this.out.subarray(0, n * 6));
            return n;
        }
    }
    return function create(module, n, stage = 0, tech = [0, 0, 0], kind = 0) {
        const initial = new Battle(n, stage, tech, kind);
        if (
            !module ||
            !Number.isInteger(n) ||
            n <= 0 ||
            stage !== 0 ||
            kind !== 0 ||
            tech.length !== 3 ||
            tech.some((v) => v !== 0)
        )
            return initial;
        return new WasmBattle(module, n, initial);
    };
}
module.exports = { factory };
