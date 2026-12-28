const { walk, apply, parseJS } = require('./ast.cjs');
const { self } = require('./layout.cjs');
const isLoop = (n) =>
    ['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'].includes(n.type);
function visitsPoolInLoop(method, layout) {
    let scan = false;
    walk(method.value.body, (n) => {
        if (!isLoop(n)) return;
        walk(n, (x) => {
            if (self(x, layout.key)) scan = true;
        });
        return false;
    });
    return scan;
}
// A retained loop would otherwise materialize an entire column store.
// Keep the original object graph and inline only proven trivial lookups.
function lowerLookups(src, layout, plans, reason) {
    const edits = [];
    const methods = plans.map(({ method, result }) => {
        if (result.status === 'original') return result;
        let accesses = 0;
        walk(method.value.body, (n) => {
            if (n.type !== 'CallExpression' || !self(n.callee, layout.key)) return;
            const arg = n.arguments[0];
            if (n.optional || n.arguments.length !== 1 || !['Identifier', 'Literal'].includes(arg.type)) return;
            edits.push([n.start, n.end, 'this.#' + layout.store + '[' + layout.text(arg) + ']']);
            accesses++;
            return false;
        });
        return accesses
            ? { name: result.name, status: 'compiled', accesses }
            : { name: result.name, status: 'original', reason: 'keep object storage' };
    });
    methods.push({
        name: layout.text(layout.lookup.key),
        status: 'original',
        reason: 'object lookup for original callers',
    });
    const code = apply(src, edits);
    parseJS(code);
    return { code, report: { status: edits.length ? 'compiled' : 'original', mode: 'objects', reason, methods } };
}
module.exports = { visitsPoolInLoop, lowerLookups };
