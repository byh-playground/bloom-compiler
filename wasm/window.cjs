const { walk } = require('../ast.cjs');
// Expand small, read-only rectangles in source order. Larger or dynamic
// walks retain the original loops. Bound code size independently of the game.
function offsets(range, base) {
    const { lower, upper, step, inclusive } = range;
    if ([lower, upper, step].some((v) => v.base !== base) || !step.scale) return;
    const values = [];
    for (let i = -lower.scale; i < upper.scale + Number(inclusive); i += step.scale) {
        if (values.length >= 25) return;
        values.push(i);
    }
    return values.length ? values : undefined;
}
function windowPlan(n, ir, ranges, links, locals) {
    const col = n.body;
    const row = n.init?.declarations?.[0],
        k = col?.init?.declarations?.[0];
    if (!ranges.has(row) || !ranges.has(k) || col.body?.type !== 'BlockStatement') return;
    if (
        n.init.kind !== 'let' ||
        col.init.kind !== 'let' ||
        row.init?.operator !== '-' ||
        k.init?.left?.name !== row.id.name
    )
        return;
    const loop = col.body.body.at(-1);
    if (
        loop?.type !== 'ForStatement' ||
        !col.body.body
            .slice(0, -1)
            .every((s) => ['let', 'const'].includes(s.kind) && s.declarations.every((d) => d.init?.type === 'Literal'))
    )
        return;
    const j = loop.init?.declarations?.[0];
    if (!links.has(j) || j.init.property.name !== k.id.name || j.init.object.type !== 'Identifier') return;
    // An all-negative window skips every guard. A preceding side effect
    // (even a counter update) must therefore disable this shortcut.
    let guard = loop.test;
    while (guard.operator === '&&') guard = guard.left;
    if (guard.operator !== '>=' || guard.left.name !== j.id.name || guard.right.value !== 0) return;
    const center = row.init.left.name,
        stride = ranges.get(row).step.base;
    if (!stride) return;
    const rows = offsets(ranges.get(row), stride),
        cols = offsets(ranges.get(k), undefined);
    if (!rows || !cols || rows.length * cols.length > 25 || Math.max(...rows.map(Math.abs), ...cols.map(Math.abs)) > 25)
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
    return {
        rows,
        cols,
        head: j.init,
        grid: locals.get(grid).x,
        center: locals.get(center).x,
        stride: locals.get(stride).x,
    };
}
function renderWindow(plan, inner, slow) {
    const { rows, cols } = plan;
    const delta = (v, unit) =>
        v === 0 ? '' : (v > 0 ? '+' : '-') + (unit && Math.abs(v) === 1 ? '' : Math.abs(v) + (unit ? '*' : '')) + unit;
    const values = rows.flatMap((r) => cols.map((c) => 'cells[c' + delta(r, 'w') + delta(c, '') + ']'));
    const before = Math.max(0, -rows[0]) + '*w+' + Math.max(0, -cols[0]);
    const after = Math.max(0, rows.at(-1)) + '*w+' + Math.max(0, cols.at(-1));
    // Load each head once. Skip the traversal when every head is empty.
    // Borders retain the checked lookup semantics, including negative indices.
    return (
        '{let cells=&self.grid[' +
        plan.grid +
        ' as usize];let w=' +
        plan.stride +
        ' as usize;let c=' +
        plan.center +
        ' as usize;' +
        'if w>0 && w<=usize::MAX/64 && c<cells.len() && c>=' +
        before +
        ' && c+' +
        after +
        '<cells.len(){let heads=[' +
        values.join(',') +
        '];if !heads.iter().all(|&v|v<0){for head in heads{' +
        inner +
        '}}}else{std::hint::cold_path();' +
        slow +
        '}}'
    );
}
module.exports = { windowPlan, renderWindow };
