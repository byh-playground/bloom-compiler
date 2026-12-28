const fs = require('node:fs'),
    path = require('node:path'),
    { execFileSync } = require('node:child_process');
const { StaticIR, batchFactory, javascriptBatches } = require('./static.cjs');
const { factory, rowCopier } = require('./host.cjs');
const { ProgramIR } = require('../ir.cjs');
const { WasmBackend } = require('./emit.cjs');
function build(input, dir, options = {}, name = 'game') {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('Unsupported artifact name');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name + '.wasm');
    const adapter = path.join(dir, name + '.mjs');
    for (const p of [file, adapter, path.join(dir, 'manifest.json'), path.join(dir, name + '.rs')])
        fs.rmSync(p, { force: true });
    const backend = new WasmBackend(options);
    const prepared = input instanceof ProgramIR || input instanceof StaticIR;
    const scope = prepared ? input.scope : require('../scope.cjs').directives(input);
    if (!scope) {
        fs.writeFileSync(adapter, input);
        return { adapter, module: null, manifest: { status: 'original', reason: 'no @bloom optimize' } };
    }
    const ir = prepared ? input : scope.isStatic ? new StaticIR(input, scope) : new ProgramIR(input, scope);
    const source = ir.source;
    const { rust, insertion, ...manifest } = backend.generate(ir);
    fs.writeFileSync(path.join(dir, name + '.rs'), rust);
    execFileSync('rustfmt', [name + '.rs'], { cwd: dir, stdio: 'inherit' });
    compileRust(dir, name);
    const binary = fs.readFileSync(file);
    const module = new WebAssembly.Module(binary);
    manifest.plan = require('./cost.cjs').costPlan(ir, manifest, binary);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    // Expose the initial worker slots only in the generated adapter.
    const js = ir.constants
        ? null
        : source.slice(0, insertion) + ' readSlots(){return this.#' + manifest.store + ';} ' + source.slice(insertion);
    fs.writeFileSync(
        adapter,
        (ir.constants
            ? javascriptBatches(manifest) +
              '\nexport const create' +
              manifest.owner +
              '=(' +
              batchFactory.toString() +
              ')(' +
              JSON.stringify(manifest) +
              ');'
            : js +
              '\nexport const create' +
              manifest.owner +
              '=(' +
              factory.toString() +
              ')(' +
              manifest.owner +
              ',' +
              JSON.stringify(manifest) +
              ',' +
              rowCopier(manifest.schema) +
              ',' +
              (manifest.abi.spans.length ? require('../memory.cjs').bindMemory.toString() : 'null') +
              ',' +
              JSON.stringify(require('../formats.cjs').byCode) +
              ');\n') +
            '\nexport const executionPlan=' +
            JSON.stringify(manifest.plan) +
            ';\n',
    );
    return { module, manifest, adapter, ir };
}
function compileRust(dir, name) {
    execFileSync(
        'rustc',
        [
            '--edition=2021',
            '--crate-type=cdylib',
            '--target=wasm32-unknown-unknown',
            '-Copt-level=3',
            '-Clto=fat',
            '-Cpanic=abort',
            '-Cstrip=symbols',
            '-Aunused',
            '-Anon_snake_case',
            name + '.rs',
            '-o',
            name + '.wasm',
        ],
        { cwd: dir, stdio: 'inherit' },
    );
}
module.exports = { build, compileRust };
