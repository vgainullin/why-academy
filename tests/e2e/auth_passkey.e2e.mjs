// The way back in for an account made before passwords: at the old address it
// signs in with its passkey, is asked for an email and password, and from then
// on signs in with those (scripts/e2e_auth.sh).
//
// Chromium only (virtual authenticator). The old hostname is mapped to the
// local server, so the page and the Worker both see the real relying party.
//
// Env: E2E_HOST, E2E_PORT, E2E_STATE (the server's --persist-to dir), CHROME_PATH.

import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const { E2E_HOST: HOST, E2E_PORT: PORT, E2E_STATE: STATE } = process.env;
if (!HOST || !PORT || !STATE) throw new Error('Run through scripts/e2e_auth.sh');
const ROOT = new URL('../..', import.meta.url).pathname;
const ACCOUNT = 'feature-tester'; // seeded by isolated_server.sh, no password

// A passkey for the seeded account: the key pair goes to the authenticator, the
// public half (COSE EC2 P-256) to the database, as registration used to store it.
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const cose = Buffer.concat([
  Buffer.from('a5010203262001215820', 'hex'), Buffer.from(jwk.x, 'base64url'),
  Buffer.from('225820', 'hex'), Buffer.from(jwk.y, 'base64url'),
]);
const credentialId = randomBytes(16);
const now = Date.now();
execFileSync('npx', ['wrangler', '-c', 'worker/wrangler.toml', 'd1', 'execute', 'why-academy', '--local', '--persist-to', STATE, '--command',
  `INSERT INTO passkeys (id, account_id, public_key, counter, transports, device_type, backed_up, created_at, last_used_at)
   VALUES ('${credentialId.toString('base64url')}', '${ACCOUNT}', '${cose.toString('base64url')}', 0, NULL, 'multiDevice', 1, ${now}, ${now})`],
{ cwd: ROOT, stdio: 'pipe' });

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH,
  args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1:${PORT}`, '--ignore-certificate-errors'],
});
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
  protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
} });
await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: {
  credentialId: credentialId.toString('base64'), isResidentCredential: true, rpId: HOST, signCount: 0,
  privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  userHandle: Buffer.from(ACCOUNT).toString('base64'),
} });

const me = () => page.evaluate(() => fetch('/api/me').then(r => r.status === 200 ? r.json() : null));
const fill = async values => {
  const inputs = page.locator('.auth-dialog input');
  assert.equal(await inputs.count(), values.length, 'dialog has exactly these fields');
  for (let i = 0; i < values.length; i++) await inputs.nth(i).fill(values[i]);
  await page.locator('.auth-dialog [data-act="submit"]').click();
};
const menu = async id => {
  if (!await page.locator('#account-menu').evaluate(d => d.open)) await page.locator('#account-menu > summary').click();
  await page.locator(id).click();
};

let failed = 0;
try {
  await page.goto(`https://${HOST}/reader`);
  await page.locator('#signin-btn').click();
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').click();

  // Signed in, and straight away asked for an email and a new password (no current one).
  await page.locator('.auth-dialog h3:text-is("Email and password")').waitFor();
  const before = await me();
  assert.equal(before.user.id, ACCOUNT);
  assert.equal(before.hasPassword, false);

  // Closing that and signing out warns; declined, the session stays.
  await page.locator('.auth-dialog [data-close]').click();
  let warned = '';
  page.once('dialog', d => { warned = d.message(); d.dismiss(); });
  await menu('#signout-btn');
  assert.match(warned, /no email and password yet/);
  assert.equal((await me()).user.id, ACCOUNT);

  await menu('#password-btn');
  await fill(['old-account@example.com', 'a-new-password']);
  await page.locator('.auth-dialog').waitFor({ state: 'detached' });
  assert.equal((await me()).hasPassword, true);

  // From now on: email and password, no warning on sign-out.
  await menu('#signout-btn');
  await page.locator('#signin-btn').click();
  await fill(['old-account@example.com', 'a-new-password']);
  await page.locator('#signin-btn').waitFor({ state: 'hidden' });
  assert.equal((await me()).user.id, ACCOUNT);
  console.log('ok   chromium phone passkey account sets a password at the old address');
} catch (e) {
  failed = 1;
  console.log(`FAIL passkey account: ${e.stack.split('\n').filter(l => !l.includes('node_modules')).slice(0, 8).join(' | ')}`);
  console.log(await page.locator('.auth-status').allInnerTexts().catch(() => ''));
}
await browser.close();
process.exit(failed);
