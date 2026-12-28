const { walk, apply } = require('./ast.cjs');

const { requireShape: check } = require('./layout.cjs');
const identifier = (n) => n?.type === 'Identifier';
const fieldKey = (n, p) => p?.type === 'MemberExpression' && p.property === n && !p.computed;
const unsupported = new Set([
    'FunctionDeclaration',
    'FunctionExpression',
    'ArrowFunctionExpression',
    'ClassExpression',
    'ClassDeclaration',
    'WithStatement',
    'AwaitExpression',
    'YieldExpression',
    'TaggedTemplateExpression',
]);
class MethodPlan {
    constructor(layout, entry, ir, lifetime) {
        this.entry = entry;
        this.ir = ir;
        this.lifetime = lifetime;
        this.nonnull = 0;
        const method = entry.node;
        this.leaf = lifetime && !entry.mutates && !entry.unknown && !entry.aliases.size && !entry.holdsWrite;
        this.layout = layout;
        this.method = method;
        this.aliases = new Map();
        this.scopes = new Map();
        this.patches = [];
        this.helpers = new Map();
        this.columns = new Set();
        this.reads = 0;
        this.writes = 0;
        this.text = layout.text;
    }
    replace(n, v) {
        this.patches.push([n.start, n.end, v]);
    }
    lookup(n) {
        return this.ir.operations.get(n)?.op === 'lookup';
    }
    row(n) {
        if (this.lookup(n)) {
            const arg = this.ir.operations.get(n).index;
            check(
                !n.optional && n.arguments.length === 1 && (identifier(arg) || arg.type === 'Literal'),
                'complex lookup index',
            );
            return 'this.#' + this.layout.store + '[' + this.text(arg) + ']';
        }
        if (identifier(n) && this.aliases.has(n.name)) {
            const scope = this.scopes.get(n.name);
            check(n.start >= scope.start && n.end <= scope.end, 'unrelated binding outside alias scope');
            return n.name;
        }
    }
    collect(body) {
        const { value, kind } = this.method;
        check(!value.async && !value.generator && !this.method.static && !this.method.computed, 'dynamic method');
        const parents = new WeakMap();
        const bindings = new Set(),
            duplicates = new Set();
        const bind = (n) => {
            check(identifier(n), 'destructured binding');
            if (bindings.has(n.name)) duplicates.add(n.name);
            bindings.add(n.name);
        };
        for (const param of value.params) bind(param.type === 'AssignmentPattern' ? param.left : param);
        walk(body, (n, p) => {
            parents.set(n, p);
            if (n.type === 'ArrowFunctionExpression' && kind === 'constructor') return false;
            check(!unsupported.has(n.type), 'nested scope');
            if (n.type === 'CatchClause' && n.param) bind(n.param);
            if (n.type === 'VariableDeclarator') {
                bind(n.id);
                if (this.lookup(n.init)) {
                    check(p.kind === 'const', 'mutable alias');
                    const scope = parents.get(p);
                    check(scope?.type === 'BlockStatement', 'non-block alias');
                    this.scopes.set(n.id.name, scope);
                    this.aliases.set(n.id.name, n);
                }
            }
            if (kind !== 'constructor' && n.type === 'CallExpression' && identifier(n.callee))
                throw Error('unknown call');
            if (n.type === 'CallExpression' && n.callee.computed) throw Error('dynamic call');
            if (n.type === 'UnaryExpression' && n.operator === 'delete') throw Error('delete');
        });
        for (const key of this.aliases.keys()) check(!duplicates.has(key), 'shadowed alias');
        check(kind !== 'set', 'setter');
    }
    // Specialize simple instance methods in their own scope. Never copy local names into a caller.
    helper(member, parameters) {
        const name = member.key.name;
        const { params, body, async, generator } = member.value;
        check(
            !async && !generator && params.length === parameters.length && params.every(identifier),
            'unsupported signature',
        );
        if (member.kind === 'get')
            check(body.body.length === 1 && body.body[0].type === 'ReturnStatement', 'complex getter');
        const refs = new Set(params.filter((_, i) => parameters[i]).map((p) => p.name));
        const key = '$bcCall_' + name + '_' + parameters.map(Number).join('');
        if (this.helpers.has(key)) return key;
        const changes = [];
        const edit = (n, v) => changes.push([n.start - body.start, n.end - body.start, v]);
        const locals = new Set(params.map((p) => p.name));
        walk(body, (n, p) => {
            if (n.type === 'VariableDeclarator') {
                check(identifier(n.id) && !locals.has(n.id.name), 'helper shadowing');
                locals.add(n.id.name);
            }
            if (
                n.type === 'MemberExpression' &&
                (n.object.type === 'ThisExpression' || (identifier(n.object) && refs.has(n.object.name)))
            ) {
                check(!n.computed && !n.optional && this.layout.fields.has(n.property.name), 'unknown helper field');
                check(p.type !== 'CallExpression' || p.callee !== n, 'field used as method');
                const row = n.object.type === 'ThisExpression' ? '$bcSelf' : n.object.name;
                edit(n, 'this.#$bcData.' + n.property.name + '[(' + row + '||this.#$bcRequire())]');
                return false;
            }
            if (n.type === 'CallExpression')
                check(!n.callee.computed && n.callee.object?.name === 'Math', 'observable helper call');
            check(
                !unsupported.has(n.type) &&
                    !['ThisExpression', 'Super', 'NewExpression', 'CatchClause', 'MetaProperty'].includes(n.type) &&
                    !(n.type === 'UnaryExpression' && n.operator === 'delete'),
                'complex helper',
            );
            if (identifier(n) && !fieldKey(n, p))
                check(!refs.has(n.name) && n.name !== 'arguments', 'helper reference escapes');
        });
        this.helpers.set(
            key,
            '#' +
                key +
                '(' +
                ['$bcSelf', ...params.map((p) => p.name)].join(',') +
                ')' +
                apply(this.text(body), changes),
        );
        return key;
    }
    analyze() {
        const { body } = this.method.value;
        let touchesPool = false;
        walk(body, (n) => {
            if (n.type === 'PrivateIdentifier' && (n.name === this.layout.key || n.name === this.layout.store))
                touchesPool = true;
        });
        if (!touchesPool) return;
        this.collect(body);
        walk(body, (n, p) => {
            if (n.type === 'ArrowFunctionExpression') {
                walk(n, (q) => check(!this.lookup(q) && !this.aliases.has(q.name), 'captured alias'));
                return false;
            }
            if (n === this.layout.empty) {
                this.replace(n, '0');
                return false;
            }
            const write = this.ir.operations.get(n);
            if (write?.op === 'create' || write?.op === 'erase') {
                check(identifier(write.index) || write.index.type === 'Literal', 'complex slot index');
                check(!this.aliases.has(write.index.name), 'entity as index');
                this.replace(n, 'this.#$bcSet(' + this.text(write.index) + ',' + write.fresh + ')');
                this.writes++;
                return false;
            }
            if (n.type === 'VariableDeclarator' && this.aliases.get(n.id.name) === n) {
                check(!this.aliases.has(n.init.arguments[0]?.name), 'entity as index');
                this.replace(n.init, this.row(n.init));
                return false;
            }
            const call = n.type === 'CallExpression';
            const access = call ? n.callee : n;
            if (access.type === 'MemberExpression') {
                const row = this.row(access.object);
                if (row !== undefined) {
                    check(!access.computed && (!call || !n.optional), 'computed or optional call');
                    check(!this.aliases.has(access.object.arguments?.[0]?.name), 'entity as index');
                    if (access.optional) check(p?.type === 'ChainExpression', 'extended optional chain');
                    const key = access.property.name;
                    check(access.property.type === 'Identifier', 'private access');
                    const stable = this.lifetime && this.ir.operations.get(access)?.guarded && !access.optional;
                    if (stable) this.nonnull++;
                    const index = stable ? row : '(' + row + '||this.#$bcRequire())';
                    if (!call && this.layout.fields.has(key)) {
                        check(this.ir.operations.get(access)?.field === key, 'missing field operation');
                        this.columns.add(key);
                        if (access.optional) this.layout.optional.add(key);
                        this.replace(n, '$bcCol_' + key + '[' + (access.optional ? '(' + row + '||0)' : index) + ']');
                    } else {
                        const member = this.layout.members.get(key);
                        check(
                            member && member.kind === (call ? 'method' : 'get') && !access.optional,
                            'unsupported entity member',
                        );
                        const args = call ? n.arguments : [];
                        const rows = args.map((a) => this.row(a));
                        for (const [i, a] of args.entries()) {
                            if (rows[i] !== undefined) {
                                check(!this.aliases.has(a.arguments?.[0]?.name), 'entity as index');
                                continue;
                            }
                            walk(a, (q) =>
                                check(
                                    !this.lookup(q) && !this.aliases.has(q.name) && q.type !== 'SpreadElement',
                                    'nested reference argument',
                                ),
                            );
                        }
                        const helper = this.helper(
                            member,
                            rows.map((r) => r !== undefined),
                        );
                        this.replace(
                            n,
                            'this.#' +
                                helper +
                                '(' +
                                [index, ...args.map((a, i) => rows[i] ?? '(' + this.text(a) + ')')].join(',') +
                                ')',
                        );
                    }
                    this.reads++;
                    return false;
                }
            }
            if (this.lookup(n)) throw Error('lookup result escapes');
            if (identifier(n) && this.aliases.has(n.name) && !fieldKey(n, p)) {
                check(p.type === 'UnaryExpression' && p.operator === '!', 'alias escapes');
            }
        });
        if (!this.patches.length) return;
        const start = body.start + 1;
        const inner = apply(
            this.text(body).slice(1, -1),
            this.patches.map(([a, b, v]) => [a - start, b - start, v]),
        );
        const bindings = [...this.columns].map((k) => 'const $bcCol_' + k + '=this.#$bcData.' + k + ';').join('');
        if (this.leaf) return '{' + bindings + inner + '\n}';
        return '{this.#$bcDepth++;try{' + bindings + inner + '\n}finally{this.#$bcLeave()}}';
    }
}
module.exports = { MethodPlan };
