import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// lib/shared-core.js is a browser script: run it with just what it touches at load.
function loadCommon(prefs = {}) {
  const ctx = {
    URL,
    console,
    localStorage: { getItem: k => prefs[k] ?? null, setItem() {}, removeItem() {} },
    document: { addEventListener() {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL('../lib/shared-core.js', import.meta.url), 'utf8'), ctx);
  return ctx.WhyCommon;
}

test('notebook server: https origins (and localhost) only, no trailing slash', () => {
  const n = loadCommon().normalizeNotebookServer;
  assert.equal(n(''), '');
  assert.equal(n('notebook.example.com'), 'https://notebook.example.com');
  assert.equal(n(' https://notebook.example.com/ '), 'https://notebook.example.com');
  assert.equal(n('https://x.example/jupyter/'), 'https://x.example/jupyter');
  assert.equal(n('http://localhost:8890'), 'http://localhost:8890');
  for (const bad of ['http://notebook.example.com', 'https://a:b@x.example', 'https://x.example/?q=1', 'javascript:alert(1)', 'https://']) {
    assert.equal(n(bad), null, bad);
  }
});

test('notebook server: a bad stored value reads as none', () => {
  assert.equal(loadCommon({ notebookServer: 'http://evil.example' }).notebookServer(), '');
  assert.equal(loadCommon({ notebookServer: 'https://nb.example/' }).notebookServer(), 'https://nb.example');
});
