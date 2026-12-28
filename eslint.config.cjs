const js = require('@eslint/js');
const globals = require('globals');
module.exports = [
    { ignores: ['dist/**'] },
    js.configs.recommended,
    {
        files: ['examples/slime.js', 'examples/orbit.js', 'lab/plain.js'],
        rules: { 'no-unused-vars': ['error', { varsIgnorePattern: '^(Battle|Orbit|simulate)$' }] },
    },
    { languageOptions: { globals: globals.node } },
];
