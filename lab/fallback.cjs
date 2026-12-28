const fs = require('node:fs'),
    os = require('node:os'),
    path = require('node:path'),
    { execFileSync } = require('node:child_process'),
    assert = require('node:assert/strict');
const { file, output, html } = require('./build.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bloom-test-'));
try {
    for (const [content, args] of [
        [html, ['--off']],
        [html.replace('sourceC', 'renamedC'), []],
        [html.replace('let revokeView;', 'let revokeView; /*changed*/'), []],
        [html.replace('10만 대전', '10만 테스트'), []],
    ]) {
        fs.writeFileSync(path.join(tmp, file), content);
        execFileSync(process.execPath, [path.resolve('build.cjs'), ...args], {
            cwd: tmp,
        });
        for (let f of [output, file]) assert.equal(fs.readFileSync(path.join(tmp, f), 'utf8'), content);
        assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'transform.json'))).status, 'original');
    }
    console.log('OFF + three changed HTML inputs preserved byte-for-byte');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
