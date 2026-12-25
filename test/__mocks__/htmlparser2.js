// The real htmlparser2. It is ESM-only, and on Node 22 Jest cannot require ESM, so Node's own loader does it.
// A file path is used because the package name leads back to this file.
const path = require('node:path');
const { createRequire } = process.getBuiltinModule('node:module');

const load = createRequire(require.resolve('sanitize-html'));
module.exports = load(path.join(path.dirname(load.resolve('htmlparser2/WritableStream')), 'index.js'));
