'use strict';
const formats = {
    Int8Array: 'i8',
    Uint8Array: 'u8',
    Uint8ClampedArray: 'clamped',
    Int16Array: 'i16',
    Uint16Array: 'u16',
    Int32Array: 'i32',
    Uint32Array: 'u32',
    Float32Array: 'f32',
    Float64Array: 'f64',
};

const byCode = Object.freeze(Object.fromEntries(Object.entries(formats).map(([k, v]) => [v, k])));
const fieldCodes = ['i32', 'f32', 'f64', 'u8'];
const storageTags = new Set([...fieldCodes, ...Object.keys(byCode).map((k) => 'array ' + k)]);
module.exports = { formats: Object.freeze(formats), byCode, storageTags, fieldCodes };
