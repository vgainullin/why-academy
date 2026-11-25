import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toClaudeInput, createBridge } from '../scripts/claude_bridge.mjs';

const TOKEN = 'test-token-0123456789abcdefghij';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

test('toClaudeInput: system prompt, text and image', () => {
  const out = toClaudeInput([
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'image_url', image_url: { url: PNG } }] },
  ]);
  assert.equal(out.system, 'Be terse.');
  assert.deepEqual(out.content, [
    { type: 'text', text: 'Read this' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
  ]);
});

test('toClaudeInput: earlier turns are labelled; remote images refused', () => {
  const out = toClaudeInput([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]);
  assert.deepEqual(out.content.map(p => p.text), ['User: a', 'Assistant: b', 'User: c']);
  assert.throws(() => toClaudeInput([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }]));
  assert.throws(() => toClaudeInput([]));
});

test('bridge: token required, replies and streams through the CLI', async () => {
  // A stand-in for claude: one text delta, then the result.
  const bin = join(mkdtempSync(join(tmpdir(), 'fake-claude-')), 'claude');
  writeFileSync(bin, `#!/bin/sh
cat > /dev/null
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"po"}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"ng"}}}'
echo '{"type":"result","is_error":false,"result":"pong"}'
`);
  chmodSync(bin, 0o755);
  assert.throws(() => createBridge({ token: 'short' }));
  const server = createBridge({ token: TOKEN, origins: ['https://site.example'], bin });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const post = (body, token) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://site.example', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  const messages = [{ role: 'user', content: 'ping' }];
  try {
    assert.equal((await post({ messages })).status, 401);
    assert.equal((await post({ messages }, TOKEN + 'x')).status, 401);
    assert.equal((await post({ messages: [] }, TOKEN)).status, 400);

    const pre = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://site.example' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://site.example');
    const other = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(other.headers.get('access-control-allow-origin'), null);

    const plain = await post({ messages }, TOKEN);
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).choices[0].message.content, 'pong');

    const stream = await post({ messages, stream: true }, TOKEN);
    assert.match(stream.headers.get('content-type'), /event-stream/);
    const text = await stream.text();
    const deltas = text.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)).choices[0].delta.content);
    assert.deepEqual(deltas, ['po', 'ng']);
    assert.ok(text.trimEnd().endsWith('data: [DONE]'));
  } finally {
    server.close();
  }
});
