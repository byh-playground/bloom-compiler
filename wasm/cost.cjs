const { createHash } = require('node:crypto');
const { walk } = require('../ast.cjs');
const { version } = require('../package.json');

// Relative work units, not milliseconds. A copy crosses two address spaces.
// Only the calibration budget depends on the estimate. Measurements win.
function costPlan(ir, manifest, binary) {
    const kernels = Boolean(ir.constants);
    const methods = {};
    for (const { node, name, entity } of ir.methods.values()) {
        if (node.kind === 'constructor' || manifest.abi.host.includes(name)) continue;
        let work = 0,
            loops = 0;
        walk(node.value.body, (n) => {
            if (n.type === 'ForStatement') loops++;
            if (['BinaryExpression', 'AssignmentExpression', 'MemberExpression', 'UpdateExpression'].includes(n.type))
                work++;
            if (n.type === 'CallExpression') work += 4;
        });
        const copies = kernels
            ? node.value.params.length + 1
            : (manifest.abi.exports.find((e) => e.name === name)?.output ?? 0);
        methods[(entity ? 'entity.' : '') + name] = { work, loops, copies };
    }
    const model = Object.values(methods).reduce(
        (a, m) => ({ work: a.work + m.work, loops: a.loops + m.loops, copies: a.copies + m.copies }),
        { work: 0, loops: 0, copies: 0 },
    );
    for (const m of [model, ...Object.values(methods)]) {
        m.jsPerRow = m.work + 4 * m.loops;
        m.wasmPerRow = 0.65 * m.work + m.loops;
        m.transferPerRow = 3 * m.copies;
        m.boundary = 512;
    }
    const id = createHash('sha256')
        .update(version)
        .update(ir.source)
        .update(JSON.stringify(manifest))
        .update(binary)
        .digest('hex');
    return { version: 1, id, kind: kernels ? 'batch' : 'world', model, methods };
}
module.exports = { costPlan };
