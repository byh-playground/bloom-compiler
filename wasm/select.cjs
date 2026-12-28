// Run only on replayable fixtures. Never invoke both engines on live game state.
function median(samples) {
    const sorted = samples.toSorted((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)];
}
function choose(js, wasm, match, margin) {
    const a = median(js),
        b = median(wasm);
    return { js: a, wasm: b, match, backend: match && b < a * (1 - margin) ? 'wasm' : 'js' };
}
function compare(a, b) {
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
        if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
        const View = ((a.byteOffset | b.byteOffset | a.byteLength) & 3) === 0 ? Uint32Array : Uint8Array;
        const length = a.byteLength / View.BYTES_PER_ELEMENT;
        const x = new View(a.buffer, a.byteOffset, length),
            y = new View(b.buffer, b.byteOffset, length);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
        return true;
    }
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => compare(v, b[i]));
    return Object.is(a, b);
}
function options({ warmup = 10, samples = 21, margin = 0.05, now = () => performance.now() } = {}) {
    if (
        !Number.isSafeInteger(warmup) ||
        warmup < 0 ||
        !Number.isSafeInteger(samples) ||
        samples < 1 ||
        !(margin >= 0 && margin < 1)
    )
        throw RangeError('Invalid calibration options');
    return { warmup, samples, margin, now };
}
// Methods here are independent pure batches. Bind once; no branch in the hot path.
function measureBatches(js, wasm, fixtures, config) {
    const { warmup, samples, margin, now } = options(config);
    const api = {},
        report = {};
    for (const [key, { inputs, length }] of Object.entries(fixtures)) {
        const out = [new Float64Array(length), new Float64Array(length)],
            times = [[], []];
        const engines = [js, wasm];
        let match = true,
            error;
        for (let t = -warmup; t < samples && match; t++) {
            for (let j = 0; j < 2; j++) {
                const i = (t + j) & 1;
                try {
                    const start = now();
                    engines[i][key](out[i], ...inputs);
                    if (t >= 0) times[i].push(now() - start);
                } catch (e) {
                    if (!i) throw e;
                    error = e.message;
                    match = false;
                    break;
                }
            }
            match = match && compare(...out);
        }
        report[key] = { ...choose(...times, match, margin), error };
        const selected = report[key].backend === 'wasm' ? wasm : js;
        api[key] = selected[key].bind(selected);
    }
    return { api, report };
}
// Stateful methods form one consistency group. Profile each boundary on fresh
// replicas and choose a factory for the next world, never migrate a live world.
function measureWorld(factories, replay, config) {
    const { warmup, samples, margin, now } = options(config);
    const worlds = [factories.js()];
    try {
        worlds.push(factories.wasm());
    } catch (e) {
        return { create: factories.js, report: { backend: 'js', match: false, error: e.message, methods: {} } };
    }
    if (worlds[0] === worlds[1]) throw Error('Independent replay instances required');
    const totals = [[], []],
        methods = new Map();
    let match = true,
        error;
    for (let t = 0; t < warmup + samples && match; t++) {
        const observations = [];
        for (let j = 0; j < 2; j++) {
            const i = (j + t) & 1;
            let sum = 0;
            try {
                observations[i] = replay(worlds[i], t, (name, fn) => {
                    const start = now(),
                        value = fn(),
                        elapsed = now() - start;
                    sum += elapsed;
                    if (t >= warmup) {
                        if (!methods.has(name)) methods.set(name, [[], []]);
                        methods.get(name)[i].push(elapsed);
                    }
                    return value;
                });
            } catch (e) {
                if (!i) throw e;
                error = e.message;
                match = false;
                break;
            }
            if (t >= warmup) totals[i].push(sum);
        }
        match = match && observations[0] !== undefined && compare(...observations);
    }
    if (!methods.size) match = false;
    const report = {
        ...choose(...totals, match, margin),
        error,
        methods: Object.fromEntries([...methods].map(([k, a]) => [k, choose(...a, match, margin)])),
    };
    return { report, create: factories[report.backend] };
}

const { session } = require('./device.cjs');
function selectWorld(factories, replay, config = {}) {
    if (!config.plan) return measureWorld(factories, replay, config);
    options(config);
    const cache = session(config, null, config.size, null);
    let report = cache.hit;
    if (!report) {
        const result = measureWorld(factories, replay, cache.config);
        report = { ...result.report, prediction: cache.prediction, source: 'measurement' };
        cache.commit(report);
    }
    function create() {
        if (report.backend === 'wasm') {
            try {
                return factories.wasm();
            } catch (e) {
                cache.clear();
                report.backend = 'js';
                report.error = e.message;
                report.match = false;
            }
        }
        return factories.js();
    }
    return { report, create };
}
function selectBatches(js, wasm, fixtures, config = {}) {
    if (!config.plan) return measureBatches(js, wasm, fixtures, config);
    options(config);
    const api = {},
        report = {};
    for (const [key, fixture] of Object.entries(fixtures)) {
        const shape = fixture.inputs.map((v) =>
            typeof v === 'number' ? 'scalar' : wasm?.buffers?.includes(v) ? 'resident' : v?.constructor?.name,
        );
        const cache = session(config, key, fixture.length, shape);
        let result = cache.hit;
        if (!result || (result.backend === 'wasm' && typeof wasm?.[key] !== 'function')) {
            const measured = measureBatches(js, wasm, { [key]: fixture }, cache.config);
            result = { ...measured.report[key], source: 'measurement', prediction: cache.prediction };
            cache.commit(result);
        }
        const target = result.backend === 'wasm' ? wasm : js;
        api[key] = target[key].bind(target);
        report[key] = result;
    }
    return { api, report };
}
module.exports = { selectBatches, selectWorld };
