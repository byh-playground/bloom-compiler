'use strict';
const { parse } = require('acorn');
const parseJS = (s) => parse(s, { ecmaVersion: 'latest', sourceType: 'module' });
function walk(n, visit, p = null) {
    if (!n?.type || visit(n, p) === false) return;
    for (const v of Object.values(n)) {
        if (Array.isArray(v)) for (const item of v) walk(item, visit, n);
        else if (v?.type) walk(v, visit, n);
    }
}
function apply(src, edits) {
    let right = src.length;
    for (const [at, end, code] of edits.sort((a, b) => b[0] - a[0])) {
        if (end > right) throw Error('overlapping edits');
        src = src.slice(0, at) + code + src.slice(end);
        right = at;
    }
    return src;
}
module.exports = { walk, apply, parseJS };
