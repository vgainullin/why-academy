// Why Academy — site + API Worker
//
// Static files are served by Workers Static Assets; only /api/* reaches this
// code (see run_worker_first in wrangler.toml). Because the API shares the
// site's origin, sessions use a first-party HttpOnly cookie.
//
// Endpoints:
//   POST   /api/auth/register/options  - start creating an account (passkey)
//   POST   /api/auth/register/verify   - finish it; sets the session cookie
//   POST   /api/auth/login/options     - start passkey sign-in
//   POST   /api/auth/login/verify      - finish it; sets the session cookie
//   POST   /api/auth/logout            - end the current session
//   POST   /api/passkeys/options       - signed in: add a passkey (another device)
//   POST   /api/passkeys/verify
//   GET    /api/me                     - current user, or 401
//   GET    /api/settings               - synced settings document
//   PUT    /api/settings               - replace settings (optimistic concurrency)
//   POST   /api/feedback               - allowlisted users: feedback -> GitHub issue
//   POST   /api/bugs                   - allowlisted users: bug report (+ screenshot) -> GitHub issue
//   GET    /api/bugshots/:id.png       - a bug report screenshot (public, unguessable id)
//   POST   /api/vault/push             - write vault items (last-write-wins per item)
//   GET    /api/vault/pull?since=N     - vault items with seq > N
//   HEAD   /api/vault/files/:sha256    - does this PDF exist for the account
//   GET    /api/vault/files/:sha256    - download a PDF
//   PUT    /api/vault/files/:sha256    - upload a PDF (body must hash to :sha256)
//   DELETE /api/vault/files/:sha256    - remove a PDF
//   POST   /api/bridge/register        - the Claude bridge reports its tunnel URL (bridge token)
//   POST   /api/bridge/v1/chat/completions - forwarded to the Claude bridge (bridge token)

import { json, readJson, isSameOrigin, clientIp } from './http.js';
import {
  PasskeyError,
  registrationOptions,
  verifyRegistration,
  authenticationOptions,
  verifyAuthentication,
  deleteExpiredChallenges,
  createSignInCode,
  createAccountWithoutPasskey,
  consumeSignInCode,
} from './passkeys.js';
import { createSession, getSession, destroySession, deleteExpiredSessions } from './sessions.js';
import { SettingsSchema, MAX_SETTINGS_BYTES, getSettings, putSettings } from './settings.js';
import { submitFeedback, isUserAllowed } from './feedback.js';
import { handleBridge } from './bridge.js';
import { fileBugReport, MAX_REPORT_BYTES, SHOT_ID, shotKey } from './bugs.js';
import {
  MAX_PUSH_BYTES,
  MAX_PUSH_ITEMS,
  MAX_FILE_BYTES,
  MAX_ACCOUNT_FILE_BYTES,
  FILE_ID,
  partitionItems,
  pushItems,
  pullItems,
  fileKey,
  hasFile,
  accountFileBytes,
  sha256Hex,
  isPdf,
  recordFile,
  forgetFile,
} from './vault.js';

// The reader's own address (passkeys are per host; sign-in codes cross hosts).
const READER_HOST = 'why-reader.openrnd.dev';

const MAX_AUTH_BYTES = 16 * 1024;
const MAX_FEEDBACK_BYTES = 64 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The reader's own host serves the reader at / (same directory, so relative paths hold).
    if (url.pathname === '/' && url.hostname === READER_HOST) return env.ASSETS.fetch(new Request(url.origin + '/reader', request));
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    // Bearer token, no cookie: the bridge itself calls /register with no Origin.
    if (request.method === 'POST' && url.pathname.startsWith('/api/bridge/')) {
      return handleBridge(request, env, url.pathname.slice('/api/bridge'.length));
    }

    if (request.method !== 'GET' && request.method !== 'HEAD' && !isSameOrigin(request)) {
      return json({ error: 'Cross-origin request rejected' }, 403);
    }

    try {
      const shotMatch = url.pathname.match(/^\/api\/bugshots\/([^/]+)\.png$/);
      if (shotMatch && request.method === 'GET') return await handleBugShot(env, shotMatch[1]);

      const fileMatch = url.pathname.match(/^\/api\/vault\/files\/([^/]+)$/);
      if (fileMatch) return await withSession(request, env, (req, e, user) => handleFile(req, e, user, fileMatch[1]));

      const route = request.method + ' ' + url.pathname;
      switch (route) {
        case 'POST /api/auth/register/options': return await handleRegisterOptions(request, env);
        case 'POST /api/auth/register/verify': return await handleRegisterVerify(request, env);
        case 'POST /api/auth/register/nopasskey': return await handleRegisterNoPasskey(request, env);
        case 'POST /api/auth/login/options': return await handleLoginOptions(request, env);
        case 'POST /api/auth/login/verify': return await handleLoginVerify(request, env);
        case 'POST /api/auth/code': return await withSession(request, env, handleNewCode);
        case 'POST /api/auth/code/redeem': return await handleRedeemCode(request, env);
        case 'POST /api/auth/logout': return await handleLogout(request, env);
        case 'POST /api/passkeys/options': return await withSession(request, env, handleAddPasskeyOptions);
        case 'POST /api/passkeys/verify': return await withSession(request, env, handleAddPasskeyVerify);
        case 'GET /api/me': return await withSession(request, env, handleMe);
        case 'GET /api/settings': return await withSession(request, env, handleGetSettings);
        case 'PUT /api/settings': return await withSession(request, env, handlePutSettings);
        case 'POST /api/feedback': return await withSession(request, env, handleFeedback);
        case 'POST /api/bugs': return await withSession(request, env, handleBugReport);
        case 'POST /api/vault/push': return await withSession(request, env, handleVaultPush);
        case 'GET /api/vault/pull': return await withSession(request, env, handleVaultPull);
        default: return json({ error: 'Not found' }, 404);
      }
    } catch (e) {
      if (e instanceof PasskeyError) return json({ error: e.message }, 400);
      console.error('Worker error:', e);
      return json({ error: 'Internal error' }, 500);
    }
  },

  async scheduled(controller, env) {
    const sessions = await deleteExpiredSessions(env.DB);
    const challenges = await deleteExpiredChallenges(env.DB);
    console.log('Expired rows removed: sessions', sessions, 'challenges', challenges);
  },
};

async function withSession(request, env, handler) {
  const session = await getSession(request, env.DB);
  if (!session) return json({ error: 'Not signed in' }, 401);
  const response = await handler(request, env, session.user);
  if (session.setCookie) response.headers.append('Set-Cookie', session.setCookie);
  return response;
}

async function publicUser(user, env) {
  // hasPasskey false: the client warns before a sign-out that would lock the account out.
  const passkey = await env.DB.prepare('SELECT 1 FROM passkeys WHERE account_id = ? LIMIT 1').bind(user.id).first();
  return {
    user: { id: user.id, displayName: user.displayName },
    isAllowlisted: isUserAllowed(user.id, env.ALLOWED_USERS),
    hasPasskey: !!passkey,
  };
}

// ── Auth ──

async function rateLimitAuth(request, env) {
  const { success } = await env.AUTH_LIMITER.limit({ key: clientIp(request) });
  return success ? null : json({ error: 'Too many attempts, try again in a minute' }, 429);
}

async function signedIn(request, env, account) {
  // Signing in again replaces, rather than orphans, the current session.
  await destroySession(request, env.DB);
  const { cookie } = await createSession(env.DB, account.id);
  return json(await publicUser(account, env), 200, { 'Set-Cookie': cookie });
}

async function handleRegisterOptions(request, env) {
  const limited = await rateLimitAuth(request, env);
  if (limited) return limited;
  const { body, error } = await readJson(request, MAX_AUTH_BYTES);
  if (error) return error;
  return json(await registrationOptions(request, env.DB, { displayName: body && body.displayName }));
}

async function handleRegisterVerify(request, env) {
  const limited = await rateLimitAuth(request, env);
  if (limited) return limited;
  const { body, error } = await readJson(request, MAX_AUTH_BYTES);
  if (error) return error;
  const account = await verifyRegistration(request, env.DB, { credential: body && body.credential, displayName: body ? body.displayName : undefined });
  return signedIn(request, env, account);
}

async function handleRegisterNoPasskey(request, env) {
  const limited = await rateLimitAuth(request, env);
  if (limited) return limited;
  const { body, error } = await readJson(request, MAX_AUTH_BYTES);
  if (error) return error;
  return signedIn(request, env, await createAccountWithoutPasskey(env.DB, body && body.displayName));
}

async function handleLoginOptions(request, env) {
  const limited = await rateLimitAuth(request, env);
  if (limited) return limited;
  return json(await authenticationOptions(request, env.DB));
}

async function handleLoginVerify(request, env) {
  const limited = await rateLimitAuth(request, env);
  if (limited) return limited;
  const { body, error } = await readJson(request, MAX_AUTH_BYTES);
  if (error) return error;
  const account = await verifyAuthentication(request, env.DB, { credential: body && body.credential });
  return signedIn(request, env, account);
}

async function handleAddPasskeyOptions(request, env, user) {
  return json(await registrationOptions(request, env.DB, { account: user }));
}

async function handleAddPasskeyVerify(request, env, user) {
  const { body, error } = await readJson(request, MAX_AUTH_BYTES);
  if (error) return error;
  await verifyRegistration(request, env.DB, { account: user, credential: body && body.credential });
  return json({ ok: true });
}

async function handleNewCode(request, env, user) {
  return json({ code: await createSignInCode(env.DB, user.id) });
}

async function handleRedeemCode(request, env) {
  const limited = await rateLimitAuth(request, env);
  if (limited) return limited;
  const { body, error } = await readJson(request, MAX_AUTH_BYTES);
  if (error) return error;
  const accountId = await consumeSignInCode(env.DB, body && body.code);
  if (!accountId) return json({ error: 'Code not valid or expired' }, 400);
  const account = await env.DB.prepare('SELECT id, display_name FROM accounts WHERE id = ?').bind(accountId).first();
  if (!account) return json({ error: 'Code not valid or expired' }, 400);
  return signedIn(request, env, { id: account.id, displayName: account.display_name });
}

async function handleLogout(request, env) {
  const cookie = await destroySession(request, env.DB);
  return json({ ok: true }, 200, { 'Set-Cookie': cookie });
}

async function handleMe(request, env, user) {
  return json(await publicUser(user, env));
}

// ── Settings ──

async function handleGetSettings(request, env, user) {
  return json(await getSettings(env.DB, user.id));
}

async function handlePutSettings(request, env, user) {
  const { success } = await env.API_LIMITER.limit({ key: user.id });
  if (!success) return json({ error: 'Too many requests' }, 429);

  const { body, error } = await readJson(request, MAX_SETTINGS_BYTES + 1024);
  if (error) return error;

  const baseVersion = body && body.baseVersion;
  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    return json({ error: 'baseVersion must be a non-negative integer' }, 400);
  }

  const parsed = SettingsSchema.safeParse(body.data);
  if (!parsed.success) {
    return json({ error: 'Invalid settings', issues: parsed.error.issues.slice(0, 10) }, 400);
  }
  if (new TextEncoder().encode(JSON.stringify(parsed.data)).length > MAX_SETTINGS_BYTES) {
    return json({ error: 'Settings too large' }, 413);
  }

  const result = await putSettings(env.DB, user.id, parsed.data, baseVersion);
  if (!result.ok) return json({ error: 'Version conflict', current: result.current }, 409);
  return json({ version: result.version });
}

// ── Feedback ──

async function handleFeedback(request, env, user) {
  const { body, error } = await readJson(request, MAX_FEEDBACK_BYTES);
  if (error) return error;
  const result = await submitFeedback(env, user, body);
  return json(result.body, result.status);
}

// ── Vault ──

async function handleVaultPush(request, env, user) {
  const { success } = await env.API_LIMITER.limit({ key: user.id });
  if (!success) return json({ error: 'Too many requests' }, 429);

  const { body, error } = await readJson(request, MAX_PUSH_BYTES);
  if (error) return error;
  const raw = body && body.items;
  if (!Array.isArray(raw) || raw.length > MAX_PUSH_ITEMS) {
    return json({ error: `items must be an array of at most ${MAX_PUSH_ITEMS}` }, 400);
  }

  const { items, rejected } = partitionItems(raw);
  if (rejected.length) console.warn('Vault push rejected items', user.id, rejected.slice(0, 5));
  const { stale } = await pushItems(env.DB, user.id, items);
  return json({ stale, rejected });
}

async function handleVaultPull(request, env, user) {
  const since = Number(new URL(request.url).searchParams.get('since') || '0');
  if (!Number.isSafeInteger(since) || since < 0) return json({ error: 'since must be a non-negative integer' }, 400);
  return json(await pullItems(env.DB, user.id, since));
}

async function handleFile(request, env, user, fileId) {
  if (!FILE_ID.test(fileId)) return json({ error: 'File id must be a lowercase SHA-256 hex digest' }, 400);
  const key = fileKey(user.id, fileId);

  switch (request.method) {
    case 'HEAD': {
      const size = await hasFile(env.DB, user.id, fileId);
      return new Response(null, { status: size === null ? 404 : 200, headers: { 'Cache-Control': 'no-store' } });
    }
    case 'GET': {
      const obj = await env.VAULT_FILES.get(key);
      if (!obj) return json({ error: 'Not found' }, 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': String(obj.size),
          // Content-addressed and private: safe to keep in the browser cache only.
          'Cache-Control': 'private, max-age=31536000, immutable',
        },
      });
    }
    case 'PUT': return handleFileUpload(request, env, user, fileId, key);
    case 'DELETE': {
      await env.VAULT_FILES.delete(key);
      await forgetFile(env.DB, user.id, fileId);
      return json({ ok: true });
    }
    default: return json({ error: 'Method not allowed' }, 405);
  }
}

async function handleFileUpload(request, env, user, fileId, key) {
  const { success } = await env.API_LIMITER.limit({ key: user.id });
  if (!success) return json({ error: 'Too many requests' }, 429);
  if ((await hasFile(env.DB, user.id, fileId)) !== null) return json({ ok: true, existed: true });

  const declared = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (declared > MAX_FILE_BYTES) return json({ error: 'File too large' }, 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) return json({ error: 'File too large' }, 413);
  if (!isPdf(bytes)) return json({ error: 'Not a PDF' }, 415);
  if ((await sha256Hex(bytes)) !== fileId) return json({ error: 'Body does not match the SHA-256 in the URL' }, 400);

  const used = await accountFileBytes(env.DB, user.id);
  if (used + bytes.length > MAX_ACCOUNT_FILE_BYTES) return json({ error: 'Storage quota exceeded' }, 413);

  await env.VAULT_FILES.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
  await recordFile(env.DB, user.id, fileId, bytes.length);
  return json({ ok: true, existed: false }, 201);
}

// ── Bug reports ──

async function handleBugReport(request, env, user) {
  const { body, error } = await readJson(request, MAX_REPORT_BYTES);
  if (error) return error;
  const result = await fileBugReport(env, request, user, body);
  return json(result.body, result.status);
}

async function handleBugShot(env, id) {
  if (!SHOT_ID.test(id)) return json({ error: 'Not found' }, 404);
  const obj = await env.VAULT_FILES.get(shotKey(id));
  if (!obj) return json({ error: 'Not found' }, 404);
  return new Response(obj.body, {
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
}
