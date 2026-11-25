// Catches what a syntax check cannot: a name that no longer exists (deleted
// function, leftover reference) and code nothing uses. Not a style linter.
import globals from 'globals';

const rules = { 'no-undef': 'error', 'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }] };

export default [
  { ignores: ['dist/', 'node_modules/', 'tests/e2e/out/', 'tests/feature-reports/', '.wrangler/', 'worker/.wrangler/'] },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: {
    ...globals.browser,
    ...globals.node,
    // Set by <script> tags: the site's own shared modules and its CDN libraries.
    WhyAuth: 'readonly', WhyDebug: 'readonly', WhySync: 'readonly', WhyCommon: 'readonly',
    DrawingCanvas: 'readonly', createTrackSimulation: 'readonly',
    CodeMirror: 'readonly', renderMathInElement: 'readonly', loadPyodide: 'readonly',
    // The browser test kit (scripts/feature_test/testkit.js) and its injected config.
    __wa: 'readonly', __WA_CONFIG: 'readonly',
  } }, rules },
];
