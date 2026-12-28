const fs = require('node:fs'),
    path = require('node:path'),
    { execFileSync } = require('node:child_process');
const { factory } = require('./host.cjs');
const { ProgramIR } = require('../ir.cjs');
const { SlimeBackend } = require('./emit.cjs');
const example = fs.readFileSync(path.join(__dirname, '../examples/slime.js'), 'utf8');
function build(input = example, dir = path.join(__dirname, '../dist/wasm')) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'slime.wasm');
    const adapter = path.join(dir, 'slime.mjs');
    for (const p of [file, adapter, path.join(dir, 'manifest.json'), path.join(dir, 'slime.rs')])
        fs.rmSync(p, { force: true });
    const ir = input instanceof ProgramIR ? input : new ProgramIR(input);
    const source = ir.source;
    const { rust, insertion, ...manifest } = new SlimeBackend().generate(ir);
    fs.writeFileSync(path.join(dir, 'slime.rs'), rust);
    execFileSync('rustfmt', ['slime.rs'], { cwd: dir, stdio: 'inherit' });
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
            'slime.rs',
            '-o',
            'slime.wasm',
        ],
        { cwd: dir, stdio: 'inherit' },
    );
    const binary = fs.readFileSync(file);
    const module = new WebAssembly.Module(binary);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    // Expose the initial worker slots only in the generated adapter.
    const js =
        source.slice(0, insertion) + ' readSlots(){return this.#' + manifest.store + ';} ' + source.slice(insertion);
    fs.writeFileSync(
        adapter,
        js + '\nexport const createBattle=(' + factory.toString() + ')(Battle,' + JSON.stringify(manifest) + ');\n',
    );
    return { module, manifest, adapter, ir };
}
if (require.main === module) console.log(build().manifest);
module.exports = { build, example };
