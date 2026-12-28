const fs = require('node:fs'),
    { compile, sha } = require('../compiler.cjs');
const file = 'BLOOM-Slime-Horde-v0.2-ABC.html',
    html = fs.readFileSync(file, 'utf8');
const output = 'BLOOM-Slime-Horde-v0.3-ACD.html';
const get = (id) => html.split('<script id=' + id + ' type=text/plain>\n')[1]?.split('</script>')[0] ?? '';
const C = get('sourceC'),
    A = get('sourceA'),
    trial = get('trial');
function build() {
    const { code, report } = compile(C, {
        enabled: !process.argv.includes('--off'),
    });
    if (
        report.status !== 'compiled' ||
        sha(html) !== 'a3a39136e58366815895739a28eea14fb31bec0f49f0e9485bb9c1a9b83936d5'
    ) {
        fs.writeFileSync(output, html);
        fs.writeFileSync(
            'transform.json',
            JSON.stringify({
                status: 'original',
                reason: report.reason || 'unknown host',
            }),
        );
        console.log('original', report.reason || 'unknown host');
        return;
    }
    const app = html
        .replace(
            '<script id=sourceB type=text/plain>\n' + get('sourceB'),
            () => '<script id=sourceD type=text/plain>\n' + code,
        )
        .replace('v0.2 ABC', 'v0.3 ACD')
        .replace("B:'접근마다 검사', C:'제거할 때 무효화'", "C:'원본 클래스', D:'자동 변환 · 지연 생성'")
        .replace("variant='C'", "variant='D'")
        .replaceAll("'ABC'", "'ACD'")
        .replace('A·B·C', 'A·C·D')
        .replace('C · 성능 비교', 'D · 성능 비교');
    fs.writeFileSync(output, app);
    fs.writeFileSync('transform.json', JSON.stringify(report, null, 2));
    console.log(report);
}
if (require.main === module) build();
module.exports = { file, output, html, get, C, A, trial };
