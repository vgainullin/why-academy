// Fixed address for the optional Claude bridge (scripts/claude_bridge.mjs).
//
// The bridge sits behind a Cloudflare quick tunnel, whose URL changes each
// time it starts. The bridge reports its current URL here, and browsers call
// /api/bridge/v1/chat/completions, which forwards to that URL. Both need the
// bridge token; this Worker only knows its SHA-256 (BRIDGE_TOKEN_SHA256).

import { json } from './http.js';
import { sha256Hex } from '../lib/vault/model.js';

// shortcut: the URL lives in the rate-limit KV namespace, give it its own if more bridge state appears
const KEY = 'bridge:url';
const TUNNEL = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;
const fail = (status, message) => json({ error: { message } }, status);

export async function handleBridge(request, env, path) {
  const auth = request.headers.get('Authorization') || '';
  // Hashes of a long random token: comparing them leaks nothing useful.
  if (!env.BRIDGE_TOKEN_SHA256 || !auth.startsWith('Bearer ')
    || (await sha256Hex(new TextEncoder().encode(auth.slice(7)))) !== env.BRIDGE_TOKEN_SHA256) {
    return fail(401, 'Bad or missing bridge token');
  }
  if (path === '/register') {
    const body = await request.json().catch(() => ({}));
    if (!TUNNEL.test(body.url)) return fail(400, 'url must be a trycloudflare.com tunnel');
    // The bridge re-registers every minute; KV writes are limited, so only write changes.
    if ((await env.RATE_LIMIT.get(KEY)) !== body.url) await env.RATE_LIMIT.put(KEY, body.url);
    return json({ ok: true });
  }
  if (path !== '/v1/chat/completions') return fail(404, 'Not found');
  const base = await env.RATE_LIMIT.get(KEY);
  if (!base) return fail(503, 'The Claude bridge has not registered yet');
  try {
    return await fetch(base + path, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: request.body,
    });
  } catch (e) {
    console.error('bridge fetch failed', e);
    return fail(502, 'The Claude bridge is offline');
  }
}
