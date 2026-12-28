const js = require('@eslint/js');
const globals = require('globals');
module.exports = [
    { ignores: ['dist/**'] },
    js.configs.recommended,
    {
        files: ['examples/slime.js', 'lab/plain.js'],
        rules: { 'no-unused-vars': ['error', { varsIgnorePattern: '^(Battle|simulate)$' }] },
    },
    { languageOptions: { globals: globals.node } },
];
