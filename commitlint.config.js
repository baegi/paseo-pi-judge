// @ts-check
// release.yml derives the next version from these types; a free-form message
// touching source still ships as a patch, but a typed one (feat/fix/breaking)
// is what drives the version up properly.
//
// CJS on purpose: this package is not `"type": "module"` (the Paseo plugin
// loader owns module semantics for index.server.ts / index.client.tsx), so a
// `.js` file must stay CommonJS. ESLint's own config is exempt — ESLint always
// parses eslint.config.js as ESM.
module.exports = { extends: ["@commitlint/config-conventional"] };
