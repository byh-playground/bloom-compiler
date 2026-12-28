// Optional Node adapter. Use a device-local cache directory, never a shared game save.
const fs = require('node:fs'),
    path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
function fileCache(directory) {
    const file = (key) => path.join(directory, createHash('sha256').update(key).digest('hex') + '.json');
    return {
        getItem(key) {
            try {
                return fs.readFileSync(file(key), 'utf8');
            } catch {
                return null;
            }
        },
        setItem(key, value) {
            fs.mkdirSync(directory, { recursive: true });
            const dest = file(key),
                tmp = dest + '.' + randomUUID();
            try {
                fs.writeFileSync(tmp, value, { flag: 'wx' });
                fs.renameSync(tmp, dest);
            } finally {
                fs.rmSync(tmp, { force: true });
            }
        },
        removeItem(key) {
            fs.rmSync(file(key), { force: true });
        },
    };
}
module.exports = { fileCache };
