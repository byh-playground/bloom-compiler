const { createHash } = require('node:crypto');
// Ignore source locations, but keep raw tokens and the full statement tree.
// Only two audited balance literals are allowed to vary.
function fingerprint(ast) {
    const battle = ast.body.find((n) => n.id?.name === 'Battle');
    const step = battle?.body?.body?.find?.((m) => m.key?.name === 'step');
    const speed = step?.value?.body?.body
        ?.flatMap((s) => s.declarations ?? [])
        .find((d) => d.id.name === 'speed')?.init;
    const unit = ast.body.find((n) => n.id?.name === 'Unit');
    const limit = unit?.body?.body?.find?.((m) => m.key?.name === 'canDivide')?.value?.body?.body?.[0]?.argument?.right
        ?.right;
    const normalized = JSON.stringify(ast, (k, v) => {
        if (k === 'start' || k === 'end') return undefined;
        if (
            v?.type === 'Literal' &&
            typeof v.value === 'number' &&
            ((v === speed && v.value >= 0.1 && v.value <= 10) || (v === limit && v.value >= 20 && v.value <= 100))
        )
            return '$balance';
        return v;
    });
    return createHash('sha256').update(normalized).digest('hex');
}
module.exports = { fingerprint };
