// Adapt both independent scripts to the original worker's buffer and leader API.
const fs = require('node:fs');
const { html, get } = require('./build.cjs');
const adapt = (source) => {
    const result = source
        .replace('class Battle {', 'class Battle { unit(id){return this.#unit(id)}')
        .replace('pack(p) {', 'pack(buffer){return this.#pack(new Float32Array(buffer))} #pack(p) {');
    if (
        !result.includes('#pack(p)') ||
        !result.includes('unit(id){return this.#unit(id)}') ||
        /<\/script/i.test(source)
    )
        throw Error('Incompatible worker interface');
    return result;
};
const tag = (key) => '<script id=source' + key + ' type=text/plain>\n';
const plain = fs.readFileSync('../examples/slime.js', 'utf8');
const optimized = fs.readFileSync('../dist/slime.js', 'utf8');
const app = html
    .replace(tag('B') + get('sourceB'), () => tag('P') + adapt(plain))
    .replace(tag('C') + get('sourceC'), () => tag('E') + adapt(optimized))
    .replace('v0.2 ABC', 'v0.4 APE')
    .replace("B:'접근마다 검사', C:'제거할 때 무효화'", "P:'클래스 원본', E:'메서드별 자동 변환'")
    .replace("variant='C'", "variant='E'")
    .replaceAll("'ABC'", "'APE'")
    .replace('A·B·C', 'A·P·E')
    .replace('C · 성능 비교', 'E · 성능 비교');
fs.writeFileSync('../dist/slime.html', app);
