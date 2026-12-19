import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, cleanEmail, PasswordError } from '../worker/passwords.js';

test('password hashing', async () => {
  const stored = await hashPassword('correct horse');
  assert.match(stored, /^pbkdf2\$100000\$/);
  assert.notEqual(stored, await hashPassword('correct horse'), 'salted');
  assert.equal(await verifyPassword('correct horse', stored), true);
  assert.equal(await verifyPassword('correct hors', stored), false);
  assert.equal(await verifyPassword('correct horse', null), false);
  assert.equal(await verifyPassword(undefined, stored), false);
  await assert.rejects(hashPassword('short'), PasswordError);
});

test('email cleaning', () => {
  assert.equal(cleanEmail('  V@Example.COM '), 'v@example.com');
  for (const bad of ['', 'nope', 'a@b', 'a b@c.d', 42]) assert.throws(() => cleanEmail(bad), PasswordError);
});
