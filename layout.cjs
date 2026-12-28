// The reviewed simulation keeps instances private. kind=0 denotes an empty slot.
// Numeric storage widths follow the existing simulation's write contracts.
class UnitLayout {
    constructor(view, text) {
        this.fields = new Map();
        this.defaults = new Map();
        for (const item of view.body.body) {
            if (item.type !== 'PropertyDefinition') continue;
            const key = item.key.name;
            const col = key === 'kind' ? 'type' : key;
            this.fields.set(key, col);
            this.defaults.set(col, text(item.value));
        }
    }
    allocate() {
        return (
            'this.#data = {' +
            [...this.defaults.keys()]
                .map((col) => {
                    const type = ['type', 'cooldown', 'flash', 'marked'].includes(col)
                        ? 'Uint8Array'
                        : col.endsWith('Id')
                          ? 'Int32Array'
                          : 'Float32Array';
                    return col + ':new ' + type + '(this.cap)';
                })
                .join(',') +
            '}'
        );
    }
    lower(node, change, text) {
        if (
            node.type === 'CallExpression' &&
            node.callee.property?.name === 'fill' &&
            node.callee.object?.callee?.name === 'Array' &&
            node.arguments[0]?.value === 0
        ) {
            change(node, 'new Int32Array(' + text(node.callee.object.arguments[0]) + ')');
            return false;
        }
        if (node.type !== 'AssignmentExpression') return;
        const left = text(node.left).replace(/\s+/g, '');
        if (left === 'this.#units') change(node, this.allocate());
        else if (left === 'this.#units[i]') {
            const reset = [...this.defaults].map(([col, v]) => 'this.#data.' + col + '[i]=' + v).join(';');
            change(node, node.right.type === 'NewExpression' ? reset : 'this.#data.type[i]=0');
        } else return;
        return false;
    }
}
module.exports = { UnitLayout };
