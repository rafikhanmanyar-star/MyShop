// Static check for the Electron main process, the installer-facing runtime and their tests (npm run lint:electron).
// Purpose: an UNDEFINED NAME must fail before packaging. 1.2.5-uat shipped `ReferenceError: pg is not defined` (a helper still used a
// variable that a refactor had renamed) and only a physical clean-PC run found it, because the unit tests replaced that helper.
// Only the rules that catch that class of mistake are enabled; this is not a style gate.
// ESLint itself is the project's existing dependency (mobile/package.json, installed by the root postinstall); see scripts/lint-electron.mjs.
const nodeGlobals = Object.fromEntries([
  'require', 'module', 'exports', '__dirname', '__filename', 'process', 'Buffer', 'console', 'global', 'globalThis',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'structuredClone',
  'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal', 'Blob', 'fetch', 'performance',
  'SharedArrayBuffer', 'Atomics', 'WebAssembly',
].map((n) => [n, 'readonly']));
// Code that runs inside Electron windows (preload / renderer helpers).
const browserGlobals = Object.fromEntries(['window', 'document', 'navigator', 'localStorage', 'location', 'alert', 'HTMLElement', 'Event', 'CustomEvent', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'].map((n) => [n, 'readonly']));

export default [
  { ignores: ['**/node_modules/**', 'electron/runtime/fixtures/lint-*.js'] },
  {
    files: ['electron/**/*.js', 'electron/**/*.cjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...nodeGlobals, ...browserGlobals } },
    linterOptions: { reportUnusedDisableDirectives: false },
    rules: {
      'no-undef': 'error',
      'no-const-assign': 'error',
      'no-func-assign': 'error',
      'no-import-assign': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-redeclare': 'error',
      'no-unused-labels': 'error',
    },
  },
];
