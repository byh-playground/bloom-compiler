const memory = new Map();
const fallback = {
    getItem: (k) => memory.get(k),
    setItem: (k, v) => memory.set(k, v),
    removeItem: (k) => memory.delete(k),
};
function storage() {
    try {
        return globalThis.localStorage ?? fallback;
    } catch {
        return fallback;
    }
}
function environment() {
    const nav = globalThis.navigator;
    const node = globalThis.process?.versions;
    return [
        nav?.userAgent,
        nav?.hardwareConcurrency,
        nav?.deviceMemory,
        globalThis.process?.arch,
        node?.v8,
        node?.node,
        typeof WebAssembly,
    ];
}
// Cost units are relative. An inconclusive static estimate keeps the original
// measurement budget. A short run still has to agree byte for byte.
function predict(plan, name, size, resident) {
    const model = name === null ? plan.model : plan.methods[name];
    if (!model || !(size > 0)) throw Error('Missing workload for execution plan');
    const js = model.jsPerRow * size;
    const wasm = model.boundary + size * (model.wasmPerRow + (resident ? 0 : model.transferPerRow));
    return { js, wasm, backend: js <= wasm ? 'js' : 'wasm', confident: Math.min(js, wasm) < 0.8 * Math.max(js, wasm) };
}
function session(config, name, size, shape) {
    const { plan, device = '', variant = '', ttl = 14 * 86400000, refresh = false, margin = 0.05 } = config;
    if (
        !plan?.id ||
        plan.version !== 1 ||
        plan.kind !== (name === null ? 'world' : 'batch') ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        !(ttl >= 0) ||
        !Number.isFinite(ttl) ||
        !(margin >= 0 && margin < 1)
    )
        throw RangeError('Invalid execution plan');
    const prediction = predict(
        plan,
        name,
        size,
        shape?.every((s) => s === 'resident' || s === 'scalar'),
    );
    const db = config.storage ?? storage();
    const key =
        'bloom:v1:' +
        JSON.stringify([
            plan.id,
            environment(),
            device,
            variant,
            name,
            size,
            shape,
            margin,
            config.warmup,
            config.samples,
        ]);
    const now = Date.now();
    function clear() {
        try {
            db.removeItem(key);
        } catch {
            /* optional storage */
        }
    }
    let hit;
    if (!refresh && ttl) {
        try {
            const item = JSON.parse(db.getItem(key) ?? 'null');
            const r = item?.report;
            if (
                item?.key === key &&
                Number.isSafeInteger(item.saved) &&
                item.saved <= now &&
                now - item.saved < ttl &&
                r?.match === true &&
                Number.isFinite(r.js) &&
                Number.isFinite(r.wasm) &&
                r.js >= 0 &&
                r.wasm >= 0 &&
                r.backend === (r.wasm < r.js * (1 - margin) ? 'wasm' : 'js')
            )
                hit = { ...r, source: 'cache', prediction };
        } catch {
            /* Ignore malformed data and storage errors. */
        }
    }
    const budget = prediction.confident ? { warmup: name === null ? 1 : 3, samples: 3 } : {};
    function commit(report) {
        if (!report.match || !ttl) {
            clear();
            return;
        }
        try {
            db.setItem(key, JSON.stringify({ key, saved: now, report }));
        } catch {
            /* Profiling must work with storage disabled. */
        }
    }
    return { hit, clear, commit, prediction, config: { ...budget, ...config, plan: undefined } };
}
module.exports = { session };
