// Serialized into the generated ES module. Allocate everything before taking views.
function factory(Owner, manifest) {
    const types = { f32: Float32Array, f64: Float64Array, u8: Uint8Array, i32: Int32Array };
    const { schema, abi } = manifest;
    return function create(module, ...args) {
        abi.constructorDefaults.forEach((v, i) => {
            if (args[i] === undefined && v !== null) args[i] = structuredClone(v);
        });
        const initial = new Owner(...args);
        if (!module) return initial;
        const slots = initial.readSlots(),
            cap = slots.length;
        const fields = Object.entries(abi.state);
        const supported = (v, t) =>
            t === 'bool' ? typeof v === 'boolean' : typeof v === 'number' && Object.is(new types[t]([v])[0], v);
        if (!cap || fields.some(([k, t]) => initial[k] !== undefined && !supported(initial[k], t))) return initial;
        if (
            abi.arrays.some(
                (k) =>
                    (!Array.isArray(initial[k]) && !ArrayBuffer.isView(initial[k])) ||
                    !initial[k].every(
                        (v) => typeof v === 'number' && (manifest.passes.gridType !== 'i32' || Object.is(v | 0, v)),
                    ),
            ) ||
            abi.stacks.some(
                (k) =>
                    !Array.isArray(initial[k]) ||
                    initial[k].length > cap ||
                    !initial[k].every((v) => Object.is(v | 0, v)),
            )
        )
            return initial;
        if (new Set(abi.arrays.map((k) => initial[k])).size !== abi.arrays.length) return initial;
        const m = new WebAssembly.Instance(module, { env: Math }).exports;
        const width = Math.max(0, ...abi.exports.map((s) => s.output || 0));
        if (width * cap > 2147483647) return initial;
        const w = m.init(cap, width, abi.stacks.length);
        const ptrs = abi.arrays.map((k) => m.add_array(w, initial[k].length));
        const memory = m.memory.buffer;
        const world = { columns: {} };
        let index = 0;
        for (const [k, t] of Object.entries(schema)) {
            const col = (world.columns[k] = new types[t](memory, m.ptr(w, index++), cap));
            if (t === 'f64' && manifest.passes.tombstones.includes(k)) col.fill(NaN);
            for (let i = 0; i < cap; i++)
                if (slots[i]) {
                    const value = slots[i][k];
                    col[i] = value;
                    if (!Object.is(col[i], value)) return initial;
                }
        }
        world.live = new Uint8Array(memory, m.ptr(w, index++), cap);
        for (let i = 0; i < cap; i++) world.live[i] = Number(Boolean(slots[i]));
        world.out = new Float32Array(memory, m.ptr(w, index), cap * width);
        abi.arrays.forEach((k, i) => {
            world[k] = new types[manifest.passes.gridType](memory, ptrs[i], initial[k].length);
            world[k].set(initial[k]);
        });
        abi.stacks.forEach((k, i) => {
            for (const v of initial[k]) m.push(w, i, v);
            Object.defineProperty(world, k, {
                get: () => new Int32Array(memory, m.stack_ptr(w, i), m.stack_len(w, i)),
            });
        });
        fields.forEach(([k, t], i) => {
            Object.defineProperty(world, k, {
                get: () => (t === 'bool' ? Boolean(m['get_' + i](w)) : m['get_' + i](w)),
                set: (v) => {
                    m['set_' + i](w, v);
                },
            });
            if (initial[k] !== undefined) world[k] = initial[k];
        });
        for (const s of abi.exports) {
            const fn = m[s.key];
            world[s.name] = s.output
                ? function (out = world.out) {
                      const count = fn(w);
                      if (out !== world.out) out.set(world.out.subarray(0, count * s.output));
                      return count;
                  }
                : function (...values) {
                      const input = s.signature.map((t, i) => {
                          const v = values[i] === undefined ? abi.defaults[s.name][i] : values[i];
                          if (typeof v !== (t === 'bool' ? 'boolean' : 'number'))
                              throw TypeError('Unsupported argument ' + s.name);
                          return v;
                      });
                      const result = fn(w, ...input);
                      return s.result === 'bool' ? Boolean(result) : result;
                  };
        }
        for (const k of abi.host) world[k] = Owner.prototype[k];
        return world;
    };
}
module.exports = { factory };
