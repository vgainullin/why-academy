// Create account, sign in and change password through the real page and
// Worker, on Chromium, WebKit and Firefox at phone and desktop sizes
// (scripts/e2e_auth.sh).
//
// Env: E2E_ORIGIN. E2E_ENGINES=chromium,webkit,firefox to pick engines,
// CHROME_PATH for a Chromium other than Playwright's own.

import * as pw from 'playwright-core';
import assert from 'node:assert/strict';

const B = process.env.E2E_ORIGIN;
if (!B) throw new Error('Run through scripts/e2e_auth.sh');
const ENGINES = (process.env.E2E_ENGINES || 'chromium,webkit,firefox').split(',');
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
let ip = 0;

async function open(browser, size) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: SIZES[size], hasTouch: size === 'phone' });
  // Each context is its own client to the auth rate limiter.
  const clientIp = '10.0.0.' + (++ip);
  await ctx.route(B + '/api/**', route => route.continue({ headers: Object.assign({}, route.request().headers(), { 'cf-connecting-ip': clientIp }) }));
  const page = await ctx.newPage();
  await page.goto(B + '/reader');
  await page.locator('#signup-btn').waitFor({ state: 'visible' });
  return { ctx, page };
}

const me = page => page.evaluate(() => fetch('/api/me').then(r => r.status === 200 ? r.json() : null));
const signedIn = page => page.locator('#signin-btn').waitFor({ state: 'hidden' });

async function menu(page, id) {
  if (!await page.locator('#account-menu').evaluate(d => d.open)) await page.locator('#account-menu > summary').click();
  await page.locator(id).click();
}

// Fills the open dialog's fields in order and submits it.
async function submit(page, values, how) {
  const inputs = page.locator('.auth-dialog input');
  assert.equal(await inputs.count(), values.length, 'dialog has exactly these fields');
  for (let i = 0; i < values.length; i++) await inputs.nth(i).fill(values[i]);
  if (how === 'enter') await inputs.nth(values.length - 1).press('Enter');
  else await page.locator('.auth-dialog [data-act="submit"]').click();
}

async function refused(page, pattern) {
  await page.locator('.auth-status.error').waitFor();
  assert.match(await page.locator('.auth-status').innerText(), pattern);
}

// Every control of the open dialog is on screen and big enough to tap.
async function dialogFits(page, size) {
  for (const el of await page.locator('.auth-dialog button:visible, .auth-dialog input:visible').all()) {
    const box = await el.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= SIZES[size].width && box.y >= 0 && box.y + box.height <= SIZES[size].height, 'control on screen');
    assert.ok(box.height >= 36, 'control is tappable');
  }
}

async function passwordFlow(browser, size, engine) {
  const email = `${engine}-${size}@example.com`;
  const a = await open(browser, size);

  // Create an account: two fields, no passkey button on this host.
  await a.page.locator('#signup-btn').click();
  await dialogFits(a.page, size);
  assert.equal(await a.page.locator('.auth-dialog [data-act="passkey"]').count(), 0);
  await submit(a.page, [email.toUpperCase(), 'first-password']);
  await signedIn(a.page);
  assert.equal(await a.page.locator('.auth-dialog').count(), 0, 'dialog closes on success');
  const first = await me(a.page);
  assert.equal(first.user.email, email);
  assert.equal(first.hasPassword, true);

  // The session survives a reload.
  await a.page.reload();
  await a.page.locator('#account-menu > summary').waitFor();
  assert.equal((await me(a.page)).user.id, first.user.id);

  // A second device: taken email, wrong password, unknown email, then in.
  const b = await open(browser, size);
  await b.page.locator('#signup-btn').click();
  await submit(b.page, [email, 'another-password']);
  await refused(b.page, /already has an account/);
  await b.page.locator('.auth-dialog [data-close]').click();
  await b.page.locator('#signin-btn').click();
  await dialogFits(b.page, size);
  await submit(b.page, [email, 'wrong-password']);
  await refused(b.page, /Wrong email or password/);
  await submit(b.page, ['nobody@example.com', 'first-password']);
  await refused(b.page, /Wrong email or password/);
  assert.equal(await me(b.page), null);
  await submit(b.page, [email, 'first-password'], 'enter');
  await signedIn(b.page);
  assert.equal((await me(b.page)).user.id, first.user.id);

  // Change the password: the current one is required.
  await menu(b.page, '#password-btn');
  assert.equal(await b.page.locator('.auth-dialog input').first().inputValue(), email);
  await submit(b.page, [email, 'not-the-password', 'second-password']);
  await refused(b.page, /Current password is wrong/);
  await submit(b.page, [email, 'first-password', 'second-password']);
  await b.page.locator('.auth-dialog').waitFor({ state: 'detached' });

  // Sign out ends the session; only the new password works.
  await menu(b.page, '#signout-btn');
  await b.page.locator('#signin-btn').waitFor({ state: 'visible' });
  assert.equal(await me(b.page), null);
  await b.page.locator('#signin-btn').click();
  await submit(b.page, [email, 'first-password']);
  await refused(b.page, /Wrong email or password/);
  await submit(b.page, [email, 'second-password']);
  await signedIn(b.page);
  for (const x of [a, b]) await x.ctx.close();
}

// The server enforces what the form asks for, and the retired routes are gone.
async function serverRules(browser, size) {
  const { ctx, page } = await open(browser, size);
  const post = (url, body) => page.evaluate(([u, b]) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.status), [url, body]);
  assert.equal(await post('/api/auth/register', { email: 'short@example.com', password: 'short' }), 400);
  assert.equal(await post('/api/auth/register', { email: 'not-an-email', password: 'long-enough' }), 400);
  assert.equal(await post('/api/auth/register', {}), 400);
  assert.equal(await post('/api/auth/login', {}), 400);
  assert.equal(await post('/api/account/password', { email: 'x@example.com', password: 'long-enough' }), 401);
  for (const gone of ['/api/auth/register/nopasskey', '/api/auth/register/options', '/api/auth/code/redeem', '/api/passkeys/options']) {
    assert.equal(await post(gone, {}), 404, gone);
  }
  assert.equal(await me(page), null);
  await ctx.close();
}

let failed = 0;
for (const engine of ENGINES) {
  let browser;
  try {
    browser = await pw[engine].launch({ headless: true, executablePath: engine === 'chromium' ? process.env.CHROME_PATH : undefined });
  } catch (e) {
    console.log(`SKIP ${engine}: ${e.message.split('\n')[0]}`);
    failed++;
    continue;
  }
  for (const size of Object.keys(SIZES)) {
    for (const [label, flow] of Object.entries({ password: passwordFlow, serverRules })) {
      try {
        await flow(browser, size, engine);
        console.log(`ok   ${engine} ${size} ${label}`);
      } catch (e) {
        failed++;
        console.log(`FAIL ${engine} ${size} ${label}: ${e.stack.split('\n').filter(l => !l.includes('node_modules')).slice(0, 6).join(' | ')}`);
      }
    }
  }
  await browser.close();
}
process.exit(failed ? 1 : 0);
