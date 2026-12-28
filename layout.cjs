const { walk } = require('./ast.cjs');
function requireShape(ok, msg) {
    if (!ok) throw Error(msg);
}
const self = (n, key) =>
    n?.type === 'MemberExpression' &&
    n.object.type === 'ThisExpression' &&
    n.property.type === 'PrivateIdentifier' &&
    n.property.name === key;
const constant = (n) =>
    (n?.type === 'Literal' && Number.isFinite(n.value)) ||
    (n?.type === 'UnaryExpression' &&
        n.operator === '-' &&
        n.argument.type === 'Literal' &&
        Number.isFinite(n.argument.value));
class Layout {
    constructor(scope, reached, text) {
        const classes = [scope.owner, scope.entity];
        const candidates = [];
        const owner = scope.owner;
        for (const m of owner.body.body) {
            if (!reached.has(m)) continue;
            const block = m.value?.body?.body;
            const arg = block?.[0]?.argument;
            if (
                m.key?.type === 'PrivateIdentifier' &&
                m.kind === 'method' &&
                !m.static &&
                !m.value.async &&
                !m.value.generator &&
                m.value.params.length === 1 &&
                m.value.params[0].type === 'Identifier' &&
                block.length === 1 &&
                block[0].type === 'ReturnStatement' &&
                arg?.computed &&
                !arg.optional &&
                arg.property.type === 'Identifier' &&
                arg.property.name === m.value.params[0].name &&
                self(arg.object, arg.object.property?.name)
            )
                candidates.push({ owner, lookup: m, store: arg.object.property.name });
        }
        requireShape(candidates.length === 1, 'expected one private indexed lookup');
        Object.assign(this, candidates[0]);
        this.key = this.lookup.key.name;
        this.text = text;
        this.writes = new Map();
        this.inspect(classes);
        requireShape(this.entity === scope.entity, 'Wrong @bloom entity');
    }
    inspect(classes) {
        const { owner, lookup, store } = this;
        requireShape(!owner.superClass, 'inherited storage');
        const declaration = owner.body.body.find((m) => m.key?.type === 'PrivateIdentifier' && m.key.name === store);
        requireShape(
            declaration?.type === 'PropertyDefinition' && !declaration.value && !declaration.static,
            'unknown storage declaration',
        );
        let type, init;
        for (const method of owner.body.body) {
            if (method === lookup || method === declaration) continue;
            walk(method, (node, parent) => {
                if (node.type === 'AssignmentExpression' && node.operator === '=') {
                    const { left, right } = node;
                    if (self(left, store)) {
                        const arr = right.callee?.object;
                        requireShape(
                            !init &&
                                method.kind === 'constructor' &&
                                parent.type === 'ExpressionStatement' &&
                                right.type === 'CallExpression' &&
                                right.callee.property?.name === 'fill' &&
                                !right.callee.computed &&
                                arr?.type === 'NewExpression' &&
                                arr.callee.name === 'Array' &&
                                arr.arguments.length === 1 &&
                                right.arguments.length === 1 &&
                                right.arguments[0].type === 'Literal' &&
                                right.arguments[0].value === null,
                            'unknown pool allocation',
                        );
                        init = node;
                        this.empty = right.arguments[0];
                    }
                    if (left.computed && self(left.object, store)) {
                        const fresh = right.type === 'NewExpression';
                        requireShape(
                            parent.type === 'ExpressionStatement' &&
                                (fresh
                                    ? right.callee.type === 'Identifier' && !right.arguments.length
                                    : right.type === 'Literal' && right.value === null),
                            'unsupported slot mutation',
                        );
                        if (fresh) {
                            type ??= right.callee.name;
                            requireShape(type === right.callee.name, 'mixed pool');
                        }
                        this.writes.set(node, { fresh, index: left.property });
                    }
                }
                if (node.type === 'PrivateIdentifier' && node.name === store) {
                    requireShape(
                        parent.object?.type === 'ThisExpression' &&
                            (init?.left === parent || [...this.writes.keys()].some((w) => w.left.object === parent)),
                        'pool shared outside lookup',
                    );
                }
            });
        }
        this.entity = classes.find((n) => n.id.name === type);
        walk(owner, (n, p) => {
            if (
                n.type === 'Identifier' &&
                n.name === type &&
                p.type !== 'NewExpression' &&
                !(p.type === 'MemberExpression' && p.property === n && !p.computed)
            )
                throw Error('ambiguous entity binding');
        });
        requireShape(
            init && this.entity && !this.entity.superClass && this.entity !== owner,
            'unsupported entity class',
        );
        this.fields = new Map();
        this.optional = new Set();
        this.members = new Map();
        for (const item of this.entity.body.body) {
            requireShape(
                !item.computed && !item.static && item.key?.type === 'Identifier' && item.kind !== 'constructor',
                'custom construction or computed key',
            );
            const name = item.key.name;
            requireShape(!this.members.has(name) && !this.fields.has(name) && name !== '__proto__', 'ambiguous member');
            if (item.type === 'PropertyDefinition') {
                requireShape(constant(item.value), 'non-constant field');
                this.fields.set(name, this.text(item.value));
            } else this.members.set(name, item);
        }
        requireShape(this.fields.size, 'no data fields');
    }
    // A numeric row survives nested erase/spawn until the outer lowered method returns.
    // Unconverted code receives one real instance per lifetime, only on demand.
    runtime(numeric = false) {
        const keys = [...this.fields.keys()];
        const store = 'this.#' + this.store;
        return `
    #$bcDepth=0; #$bcDead=[]; #$bcFree=[]; #$bcViews=[null]; #$bcDescriptors;
    #$bcData={${keys.map((k) => k + (this.optional.has(k) ? ':[undefined]' : ':[0]')).join(',')}};
    #$bcSet(i, fresh){
       const slots=${store}, old=slots[i];
       if(old)this.#$bcDead.push(old);
       if(!fresh){slots[i]=0;return}
       const views=this.#$bcViews, r=this.#$bcFree.pop()??views.length;
       ${numeric ? 'if(r>=this.#$bcCapacity)this.#$bcGrow(r,slots.length);' : ''}
       views[r]=null;
       ${keys.map((k) => 'this.#$bcData.' + k + '[r]=' + this.fields.get(k) + ';').join('\n')}
       slots[i]=r;
    }
    #$bcLeave(){
       if(--this.#$bcDepth)return;
       const dead=this.#$bcDead;
       while(dead.length){
          const r=dead.pop(), o=this.#$bcViews[r];
          if(o){
             for(const k of Object.keys(this.#$bcData))
                Object.defineProperty(o,k,{value:this.#$bcData[k][r],writable:true,enumerable:true,configurable:true});
             this.#$bcViews[r]=null;
          }
          ${keys.map((k) => 'this.#$bcData.' + k + '[r]=0;').join('\n')}
          this.#$bcFree.push(r);
       }
    }
    #$bcRequire(r){if(!r)throw new TypeError('Missing entity');return r}
    #$bcView(r){
       if(!r)return r===0?null:r;
       const views=this.#$bcViews;
       if(views[r])return views[r];
       const o=new ${this.entity.id.name}();
       if(!this.#$bcDescriptors)this.#$bcDescriptors=this.#$bcDescribe();
       const {rows,descriptors}=this.#$bcDescriptors;
       rows.set(o,r);
       Object.defineProperties(o,descriptors);
       return views[r]=o;
    }
    #$bcDescribe(){
       ${numeric ? 'const owner=this;' : ''}
       const data=this.#$bcData,rows=new WeakMap(),descriptors=Object.create(null);
       for(const k of Object.keys(data)){
          ${numeric ? '' : 'const column=data[k];'}
          descriptors[k]={enumerable:true,configurable:true,get(){return ${numeric ? 'data[k]' : 'column'}[rows.get(this)]},set(v){${numeric ? 'owner.#$bcWrite(k,rows.get(this),v)' : 'column[rows.get(this)]=v'}}};
       }
       return {rows,descriptors};
    }`;
    }
}
module.exports = { Layout, self, requireShape };
