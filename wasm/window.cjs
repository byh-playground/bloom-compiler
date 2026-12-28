const { walk } = require('../ast.cjs');
// Recognize a read-only affine 3x3 walk over signed linked-list heads.
// The window may be prefetched only when later probes cannot see writes.
function windowPlan(n, ir, affine, links, locals) {
    const col = n.body;
    const row = n.init?.declarations?.[0],
        k = col?.init?.declarations?.[0];
    if (!affine.has(row) || !affine.has(k) || col.body?.type !== 'BlockStatement') return;
    if (
        n.init.kind !== 'let' ||
        col.init.kind !== 'let' ||
        row.init?.operator !== '-' ||
        k.init?.left?.name !== row.id.name
    )
        return;
    const [counter, loop] = col.body.body;
    if (
        col.body.body.length !== 2 ||
        counter?.kind !== 'let' ||
        counter.declarations.length !== 1 ||
        counter.declarations[0].init?.value !== 0 ||
        loop?.type !== 'ForStatement'
    )
        return;
    const j = loop.init?.declarations?.[0];
    if (!links.has(j) || j.init.property.name !== k.id.name || j.init.object.type !== 'Identifier') return;
    const center = row.init.left.name,
        stride = row.init.right.name;
    if (
        !center ||
        !stride ||
        n.test.right.operator !== '+' ||
        n.test.right.left?.name !== center ||
        n.test.right.right?.name !== stride
    )
        return;
    const grid = j.init.object.name;
    if (locals.get(grid)?.t !== 'grid' || locals.get(center)?.t !== 'i32' || locals.get(stride)?.t !== 'i32') return;
    const reserved = new Set([grid, center, stride, row.id.name, k.id.name]);
    const getters = new Set([...ir.methods.values()].filter((m) => m.node.kind === 'get').map((m) => m.name));
    let safe = true;
    walk(col.body, (v) => {
        if (v.type === 'Identifier' && [row.id.name, k.id.name].includes(v.name) && v !== j.init.property) safe = false;
        if (v.type === 'VariableDeclarator' && reserved.has(v.id.name)) safe = false;
        if (v.type === 'MemberExpression' && !v.computed && getters.has(v.property.name)) safe = false;
        if (v.type === 'CallExpression' && ir.operations.get(v)?.op !== 'lookup') safe = false;
        const target = v.type === 'AssignmentExpression' ? v.left : v.type === 'UpdateExpression' ? v.argument : null;
        if (target && (target.type !== 'Identifier' || reserved.has(target.name))) safe = false;
    });
    if (!safe) return;
    return { head: j.init, grid: locals.get(grid).x, center: locals.get(center).x, stride: locals.get(stride).x };
}
function renderWindow(plan, inner, slow) {
    const values = ['c-w-1', 'c-w', 'c-w+1', 'c-1', 'c', 'c+1', 'c+w-1', 'c+w', 'c+w+1'].map((i) => 'cells[' + i + ']');
    // The bitwise AND has a negative sign precisely when every head is empty.
    // Borders retain the checked lookup semantics, including negative indices.
    return (
        '{let cells=&self.grid[' +
        plan.grid +
        ' as usize];let w=' +
        plan.stride +
        ' as usize;let c=' +
        plan.center +
        ' as usize;' +
        'if w>0 && c>w && c<cells.len() && c+w+1<cells.len(){if (' +
        values.join('&') +
        ')>=0 {for head in [' +
        values.join(',') +
        ']{' +
        inner +
        '}}}else{' +
        slow +
        '}}'
    );
}
module.exports = { windowPlan, renderWindow };
