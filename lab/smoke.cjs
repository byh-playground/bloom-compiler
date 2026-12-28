const fs = require('fs'),
    vm = require('node:vm'),
    assert = require('assert/strict');
let html = fs.readFileSync('BLOOM-Slime-Horde-v0.3-ACD.html', 'utf8');
let code = {};
for (let m of html.matchAll(/<script(?: id=(\w+) type=text\/plain)?>([\s\S]+?)<\/script>/g)) {
    new vm.Script(m[2]);
    code[m[1] || 'main'] = m[2];
}
for (let k of 'ACD') {
    let messages = [];
    let c = vm.createContext({
        performance,
        setTimeout: () => {},
        clearTimeout: () => {},
        postMessage: (o) => messages.push(o),
    });
    vm.runInContext(code['source' + k] + code.thread, c);
    c.onmessage({ data: { key: 'new', args: [500, 0, [0, 0, 0], 0] } });
    c.onmessage({ data: { key: 'split', v: true } });
    c.onmessage({ data: { key: 'run', v: true } });
    assert.equal(messages[0].n, 1000);
    assert.equal(messages[1].hp, 310);
    assert.equal(messages[1].ally, 501);
    console.log(k, 'game worker OK');
}
