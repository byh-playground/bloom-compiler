// Serialized into the generated ES module. Allocate everything before taking views.
function factory(Owner, manifest, copyRows, bindMemory, byCode) {
    const types = Object.fromEntries(Object.entries(byCode).map(([k, v]) => [k, globalThis[v]]));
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
        const dense = (a, integral) => {
            for (let i = 0; i < a.length; i++) {
                if (!Object.hasOwn(a, i)) return false;
                const value = a[i];
                if (typeof value !== 'number' || (integral && !Object.is(value | 0, value))) return false;
            }
            return true;
        };
        const declared = manifest.ir.contracts;
        if (
            declared?.arrays?.some(
                (k) => !Array.isArray(initial[k]) && !(initial[k] instanceof globalThis[abi.formats[k]]),
            )
        )
            return initial;
        const layout = abi.spans.length
            ? bindMemory(initial, abi.spans, declared.arrayTypes, abi.formats, byCode)
            : null;
        if (abi.spans.length && !layout) return initial;
        if (
            abi.dense.some(
                (k) =>
                    (!Array.isArray(initial[k]) && !(initial[k] instanceof types[manifest.passes.gridType])) ||
                    !dense(initial[k], declared.arrayTypes[k] === 'i32'),
            ) ||
            abi.stacks.some((k) => !Array.isArray(initial[k]) || initial[k].length > cap || !dense(initial[k], true))
        )
            return initial;
        const owned = [];
        for (const [bank, names] of Object.entries(abi.banks)) {
            const Type = globalThis[abi.formats[names[0]]],
                probe = new Type(1);
            for (const [id, k] of names.entries()) {
                const a = initial[k];
                if (ArrayBuffer.isView(a)) {
                    if (
                        a.constructor !== Type ||
                        !(a.buffer instanceof ArrayBuffer) ||
                        a.buffer.resizable ||
                        a.buffer.detached ||
                        a.byteOffset ||
                        a.byteLength !== a.buffer.byteLength ||
                        abi.arrays.some((other) => other !== k && initial[other]?.buffer === a.buffer)
                    )
                        return initial;
                } else {
                    if (!Array.isArray(a)) return initial;
                    for (let i = 0; i < a.length; i++) {
                        if (!Object.hasOwn(a, i) || typeof a[i] !== 'number') return initial;
                        probe[0] = a[i];
                        if (!Object.is(probe[0], a[i])) return initial;
                    }
                }
                owned.push({ k, bank, id, Type });
            }
        }
        const seen = new Set(),
            independent = [];
        for (const name of [...abi.stacks, ...abi.arrays]) {
            const a = initial[name];
            if (seen.has(a) && (!layout || Array.isArray(a) || abi.dense.includes(name))) return initial;
            seen.add(a);
            // Opaque inputs on the explicit i32 path have no view descriptors.
            if (abi.dense.includes(name) && ArrayBuffer.isView(a)) {
                if (
                    a.constructor !== types[manifest.passes.gridType] ||
                    !(a.buffer instanceof ArrayBuffer) ||
                    a.buffer.resizable ||
                    a.buffer.detached ||
                    abi.spans.some((k) => initial[k].buffer === a.buffer) ||
                    independent.some(
                        (b) =>
                            a.buffer === b.buffer &&
                            a.byteOffset < b.byteOffset + b.byteLength &&
                            b.byteOffset < a.byteOffset + a.byteLength,
                    )
                )
                    return initial;
                independent.push(a);
            }
        }
        const m = new WebAssembly.Instance(module, { env: Math }).exports;
        const width = Math.max(0, ...abi.exports.map((s) => s.output || 0));
        if (width * cap > 2147483647) return initial;
        const w = m.init(cap, width, abi.stacks.length);
        for (const slot of owned) slot.ptr = m['add_' + slot.bank](w, slot.id, initial[slot.k].length);
        const densePtrs = abi.dense.map((k) => m.add_array(w, initial[k].length));
        const ptrs = layout?.regions.map((r) => m.allocate_bytes(w, r.bytes));
        if (layout) {
            for (const v of layout.views) {
                const offset = v.offset - layout.regions[v.storage].start;
                m.bind_span(w, v.storage, offset, v.length, v.identity);
            }
        }
        const memory = m.memory.buffer;
        const world = { columns: {} };
        let index = 0;
        for (const [k, t] of Object.entries(schema)) {
            const col = (world.columns[k] = new types[t](memory, m.ptr(w, index++), cap));
            if (t === 'f64' && manifest.passes.tombstones.includes(k)) col.fill(NaN);
        }
        world.live = new Uint8Array(memory, m.ptr(w, index++), cap);
        if (!copyRows(slots, world.columns, world.live)) return initial;
        world.out = new Float32Array(memory, m.ptr(w, index), cap * width);
        if (layout) {
            layout.regions.forEach((r, i) => {
                for (const [start, end] of r.spans)
                    new Uint8Array(memory, ptrs[i] + start - r.start, end - start).set(
                        new Uint8Array(initial[r.source].buffer, start, end - start),
                    );
            });
            layout.views.forEach((v, i) => {
                if (i !== v.identity) {
                    world[v.name] = world[layout.views[v.identity].name];
                    return;
                }
                const ptr = ptrs[v.storage] + v.offset - layout.regions[v.storage].start;
                const dst = (world[v.name] = new globalThis[abi.formats[v.name]](memory, ptr, v.length));
                if (v.plain) dst.set(initial[v.name]);
            });
        }
        for (const { k, Type, ptr } of owned) {
            world[k] = new Type(memory, ptr, initial[k].length);
            world[k].set(initial[k]);
        }
        abi.dense.forEach((k, i) => {
            world[k] = new types[manifest.passes.gridType](memory, densePtrs[i], initial[k].length);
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
                    if (t === 'i32' && !Object.is(v | 0, v)) throw RangeError('Invalid i32 ' + k);
                    m['set_' + i](w, v);
                },
            });
            if (initial[k] !== undefined) world[k] = initial[k];
        });
        for (const s of abi.exports) {
            const fn = m[s.key];
            world[s.name] = s.output
                ? function (out = world.out) {
                      if (s.limit) {
                          const limit = world[s.limit];
                          if (!Number.isSafeInteger(limit) || limit < 0 || limit > cap)
                              throw RangeError('Invalid output bound ' + s.name);
                      }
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
                      if (abi.missing && Number.isNaN(result) && m.is_missing(w)) return undefined;
                      return s.result === 'bool' ? Boolean(result) : result;
                  };
        }
        for (const k of abi.host) world[k] = Owner.prototype[k];
        return world;
    };
}
// Emit monomorphic loads and traverse sparse slots once, retaining lossless conversion checks.
function rowCopier(schema) {
    const keys = Object.keys(schema).map((k) => JSON.stringify(k));
    const views = keys.map((k, i) => `const c${i}=columns[${k}];`).join('');
    const copy = keys
        .map((k, i) => `const v${i}=u[${k}];c${i}[i]=v${i};if(!Object.is(c${i}[i],v${i}))return false;`)
        .join('');
    return `function(slots,columns,live){${views}for(let i=0;i<slots.length;i++){const u=slots[i];if(!u)continue;live[i]=1;${copy}}return true;}`;
}
module.exports = { factory, rowCopier };
