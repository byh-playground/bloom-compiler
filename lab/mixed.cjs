// Exercise the object boundary in a full scan, with the original packing loop intact.
function mixedInput(source) {
    const changed = source.replace(
        'pack(p) {',
        'pack(p) { const inspect = () => this.#unit(0); if(!inspect())throw Error();',
    );
    if (changed === source) throw Error('Missing pack fixture');
    return changed;
}
module.exports = { mixedInput };
