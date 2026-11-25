#!/usr/bin/env node
// Optional AI backend: an OpenAI-style /v1/chat/completions endpoint in front
// of the `claude` CLI on this machine, so the site can use a Claude
// subscription instead of OpenRouter. Each request is one plain completion:
// no tools, no settings, no saved session. Meant to sit behind a tunnel, so
// every request needs the bearer token in BRIDGE_TOKEN.
//
//   BRIDGE_TOKEN=... node scripts/claude_bridge.mjs
//
// max_tokens and temperature are accepted and ignored (the CLI has no such flags).

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BODY = 12 * 1024 * 1024; // a page-region PNG as base64 fits well inside
const MAX_RUNNING = 3;
const TIMEOUT_MS = 120000;
const DEFAULT_MODEL = 'sonnet';

// OpenAI chat messages -> { system, content } for one Claude user turn.
export function toClaudeInput(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('messages must be a non-empty array');
  const text = c => (typeof c === 'string' ? c : c.filter(p => p.type === 'text').map(p => p.text).join('\n'));
  const system = messages.filter(m => m.role === 'system').map(m => text(m.content)).join('\n\n');
  const turns = messages.filter(m => m.role !== 'system');
  const content = [];
  for (const m of turns) {
    // Earlier turns of a conversation are replayed as labelled text.
    let label = turns.length > 1 ? (m.role === 'assistant' ? 'Assistant: ' : 'User: ') : '';
    const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    for (const p of parts) {
      if (p.type === 'text') {
        content.push({ type: 'text', text: label + p.text });
        label = '';
      } else if (p.type === 'image_url') {
        const d = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(p.image_url && p.image_url.url);
        if (!d) throw new Error('Only base64 data: image URLs are supported');
        content.push({ type: 'image', source: { type: 'base64', media_type: d[1], data: d[2] } });
      }
    }
  }
  if (!content.length) throw new Error('No user content in messages');
  return { system, content };
}

const digest = s => createHash('sha256').update(String(s)).digest();

export function createBridge({ token, origins = [], bin = 'claude' }) {
  if (!token || token.length < 24) throw new Error('BRIDGE_TOKEN must be set (24+ characters)');
  const want = digest('Bearer ' + token);
  const cwd = mkdtempSync(join(tmpdir(), 'claude-bridge-')); // empty: no project files or CLAUDE.md
  let running = 0;

  return http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin && origins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    const fail = (status, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message } }));
    };
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (!timingSafeEqual(digest(req.headers.authorization || ''), want)) return fail(401, 'Bad or missing bridge token');
    if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/chat/completions') return fail(404, 'Not found');
    if (running >= MAX_RUNNING) return fail(429, 'The bridge is busy');

    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(413, 'Request too large');
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let body, input;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        input = toClaudeInput(body.messages);
      } catch (e) {
        return fail(400, e.message);
      }
      const model = /^(sonnet|opus|haiku|claude-[a-z0-9.-]+)$/.test(body.model) ? body.model : DEFAULT_MODEL;
      const child = spawn(bin, [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--include-partial-messages', '--tools', '', '--setting-sources', '', '--strict-mcp-config',
        '--disable-slash-commands', '--no-session-persistence', '--model', model,
        '--system-prompt', input.system || 'You are a helpful assistant.',
      ], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
      running++;
      let settled = false;
      let sse = false;
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
      const finish = (error, text) => {
        if (settled) return;
        settled = true;
        running--;
        clearTimeout(timer);
        child.kill();
        if (res.writableEnded || res.destroyed) return;
        if (sse) {
          if (error) res.write(`data: ${JSON.stringify({ error: { message: error } })}\n\n`);
          res.end('data: [DONE]\n\n');
        } else if (error) fail(502, error);
        else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
        }
      };
      if (body.stream) {
        sse = true;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        res.write(': started\n\n');
      }
      res.on('close', () => finish('client went away'));
      child.on('error', e => finish('Could not start claude: ' + e.message));
      child.on('exit', code => finish('claude exited without a reply (code ' + code + ')'));
      child.stdin.on('error', () => {}); // the exit handler reports a dead child
      child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: input.content } }) + '\n');
      createInterface({ input: child.stdout }).on('line', line => {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch (e) {
          return;
        }
        const delta = ev.type === 'stream_event' && ev.event.type === 'content_block_delta' && ev.event.delta;
        if (sse && delta && delta.type === 'text_delta' && !settled) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: delta.text } }] })}\n\n`);
        }
        if (ev.type === 'result') finish(ev.is_error ? 'claude: ' + (ev.result || ev.subtype) : null, ev.result);
      });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = +(process.env.BRIDGE_PORT || 8791);
  const origins = (process.env.BRIDGE_ORIGINS || 'https://why-academy.gainullin.workers.dev,http://localhost:8787').split(',');
  createBridge({ token: process.env.BRIDGE_TOKEN, origins, bin: process.env.CLAUDE_BIN || 'claude' })
    .listen(port, '127.0.0.1', () => console.log('claude bridge on http://127.0.0.1:' + port));

  // A quick tunnel gets a new URL on every start. Report the current one
  // (from cloudflared's metrics port) to the site, which forwards to it.
  const { BRIDGE_REGISTER_URL: registerUrl, BRIDGE_TUNNEL_METRICS: metrics } = process.env;
  if (registerUrl && metrics) {
    let last = '';
    const report = async () => {
      let state;
      try {
        const { hostname } = await (await fetch(metrics + '/quicktunnel', { signal: AbortSignal.timeout(5000) })).json();
        const resp = await fetch(registerUrl, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + process.env.BRIDGE_TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://' + hostname }),
          signal: AbortSignal.timeout(15000),
        });
        state = resp.ok ? 'registered https://' + hostname : 'register failed: HTTP ' + resp.status;
      } catch (e) {
        state = 'register failed: ' + e.message;
      }
      if (state !== last) console.log(last = state);
    };
    report();
    setInterval(report, 60000);
  }
}
