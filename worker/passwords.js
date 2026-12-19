// Email + password accounts. The password is stored as
// pbkdf2$<iterations>$<salt>$<hash> (base64url); Workers cap PBKDF2 at 100,000 iterations.

import { isoBase64URL } from '@simplewebauthn/server/helpers';

const ITERATIONS = 100000;
export const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

export class PasswordError extends Error {}

export function cleanEmail(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new PasswordError('Enter a valid email address');
  return email;
}

function checkPassword(raw) {
  if (typeof raw !== 'string' || raw.length < MIN_PASSWORD) throw new PasswordError('Password must be at least ' + MIN_PASSWORD + ' characters');
  if (raw.length > MAX_PASSWORD) throw new PasswordError('Password is too long');
  return raw;
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(checkPassword(password), salt, ITERATIONS);
  return ['pbkdf2', ITERATIONS, isoBase64URL.fromBuffer(salt), isoBase64URL.fromBuffer(hash)].join('$');
}

export async function verifyPassword(password, stored) {
  const [scheme, iterations, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'pbkdf2' || typeof password !== 'string' || password.length > MAX_PASSWORD) return false;
  const want = isoBase64URL.toBuffer(hash);
  const got = await derive(password, isoBase64URL.toBuffer(salt), Number(iterations));
  let diff = want.length ^ got.length;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i]; // no early exit on the first wrong byte
  return diff === 0;
}

// New account: { id, displayName }.
export async function registerWithPassword(db, { email, password, displayName }) {
  const account = { id: crypto.randomUUID(), displayName };
  const now = Date.now();
  try {
    await db
      .prepare('INSERT INTO accounts (id, display_name, email, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(account.id, displayName, cleanEmail(email), await hashPassword(password), now, now)
      .run();
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new PasswordError('That email already has an account. Sign in instead.');
    throw e;
  }
  return account;
}

// Signed-in account { id, displayName }, or null for a wrong email or password.
export async function signInWithPassword(db, { email, password }) {
  const row = await db
    .prepare('SELECT id, display_name, password_hash FROM accounts WHERE email = ?')
    .bind(typeof email === 'string' ? email.trim().toLowerCase() : '')
    .first();
  if (!row || !await verifyPassword(password, row.password_hash)) return null;
  await db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').bind(Date.now(), row.id).run();
  return { id: row.id, displayName: row.display_name };
}

// Sets or changes the signed-in account's email and password. An account that
// already has a password must give it: a stolen session cannot take the account.
export async function setPassword(db, accountId, { email, password, currentPassword }) {
  const row = await db.prepare('SELECT password_hash FROM accounts WHERE id = ?').bind(accountId).first();
  if (row.password_hash && !await verifyPassword(currentPassword, row.password_hash)) throw new PasswordError('Current password is wrong');
  try {
    await db.prepare('UPDATE accounts SET email = ?, password_hash = ? WHERE id = ?')
      .bind(cleanEmail(email), await hashPassword(password), accountId)
      .run();
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new PasswordError('That email belongs to another account');
    throw e;
  }
}
