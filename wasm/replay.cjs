const fs = require('node:fs'),
    path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../lab/BLOOM-Slime-Horde-v0.2-ABC.html'), 'utf8');
const trial = html.split('<script id=trial type=text/plain>')[1].split('</script>')[0];
module.exports = Function(trial + ';return input')();
