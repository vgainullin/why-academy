// Sign-up, sign-in and code sign-in through the real page and Worker, on
// Chromium, WebKit and Firefox at phone and desktop sizes (scripts/e2e_auth.sh).
//
// Chromium runs real passkey ceremonies against a CDP virtual authenticator.
// WebKit and Firefox have no virtual authenticator in Playwright, so there the
// passkey call is stubbed: the checks are that it is made inside the tap (what
// Safari needs to show its sheet) and that a failure is shown with a way on.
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

// A browser with WebAuthn whose passkey prompt fails the way a cancelled or
// unavailable one does. Records whether each call had the user's tap.
function stubPasskeys() {
  window.__calls = [];
  const fail = kind => () => {
    window.__calls.push({ kind, active: navigator.userActivation ? navigator.userActivation.isActive : null });
    return Promise.reject(new DOMException('The operation is not allowed', 'NotAllowedError'));
  };
  if (!window.PublicKeyCredential) window.PublicKeyCredential = function () {};
  const creds = { create: fail('create'), get: fail('get') };
  Object.defineProperty(navigator, 'credentials', { value: creds, configurable: true });
}

async function open(browser, size, init) {
  // Each context is its own client to the auth rate limiter.
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: SIZES[size], hasTouch: size === 'phone' });
  const clientIp = '10.0.0.' + (++ip);
  await ctx.route(B + '/api/**', route => route.continue({ headers: Object.assign({}, route.request().headers(), { 'cf-connecting-ip': clientIp }) }));
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept());
  await page.goto(B + '/reader');
  await page.locator('#signup-btn').waitFor({ state: 'visible' });
  return { ctx, page };
}

const me = page => page.evaluate(() => fetch('/api/me').then(r => r.status === 200 ? r.json() : null));
const signedInAs = (page, name) => page.waitForFunction(n => window.WhyAuth.getUser() && window.WhyAuth.getUser().displayName === n, name);

async function menu(page, id) {
  if (!await page.locator('#account-menu').evaluate(d => d.open)) await page.locator('#account-menu > summary').click();
  await page.locator(id).click();
}

// Every control of the open dialog is on screen and big enough to tap.
async function dialogFits(page, size) {
  for (const el of await page.locator('.auth-dialog button:visible, .auth-dialog input:visible').all()) {
    const box = await el.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= SIZES[size].width && box.y >= 0 && box.y + box.height <= SIZES[size].height, 'control on screen');
    assert.ok(box.height >= 40, 'control is tappable');
  }
}

async function codeFlow(browser, size, engine) {
  const name = `No Key ${engine} ${size}`;
  const a = await open(browser, size, engine === 'chromium' ? null : stubPasskeys);

  // Create an account without a passkey.
  await a.page.locator('#signup-btn').click();
  await dialogFits(a.page, size);
  await a.page.locator('.auth-dialog input').fill(name);
  await a.page.locator('.auth-dialog [data-act="plain"]').click();
  await signedInAs(a.page, name);
  assert.equal(await a.page.locator('.auth-dialog').count(), 0, 'dialog closes on success');
  assert.equal((await me(a.page)).hasPasskey, false);
  assert.ok(await a.page.locator('#signin-btn').isHidden());

  // The session survives a reload.
  await a.page.reload();
  await signedInAs(a.page, name);

  // It shows a code; a second device signs in with it.
  await menu(a.page, '#code-new-btn');
  const code = (await a.page.locator('.auth-code').innerText()).trim();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const b = await open(browser, size, engine === 'chromium' ? null : stubPasskeys);
  await b.page.locator('#signin-btn').click();
  await dialogFits(b.page, size);
  await b.page.locator('.auth-dialog input').fill('AAAA-AAAA');
  await b.page.locator('.auth-dialog [data-act="code"]').click();
  await b.page.locator('.auth-status.error').waitFor();
  assert.match(await b.page.locator('.auth-status').innerText(), /not valid/);
  await b.page.locator('.auth-dialog input').fill(code.toLowerCase());
  await b.page.locator('.auth-dialog input').press('Enter');
  await signedInAs(b.page, name);
  assert.equal((await me(b.page)).user.id, (await me(a.page)).user.id);

  // A code works once.
  const c = await open(browser, size);
  await c.page.locator('#signin-btn').click();
  await c.page.locator('.auth-dialog input').fill(code);
  await c.page.locator('.auth-dialog [data-act="code"]').click();
  await c.page.locator('.auth-status.error').waitFor();

  // Sign out (the no-passkey warning is accepted) ends the session.
  await menu(b.page, '#signout-btn');
  await b.page.locator('#signin-btn').waitFor({ state: 'visible' });
  assert.equal(await me(b.page), null);
  for (const x of [a, b, c]) await x.ctx.close();
}

// Chromium: real ceremonies with a platform-style authenticator.
async function passkeyFlow(browser, size) {
  const name = `Passkey ${size}`;
  const { ctx, page } = await open(browser, size);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });

  await page.locator('#signup-btn').click();
  await page.locator('.auth-dialog input').fill(name);
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').click();
  await Promise.race([signedInAs(page, name), page.locator('.auth-status.error').waitFor().then(async () => { throw new Error(await page.locator('.auth-status').innerText()); })]);
  const first = await me(page);
  assert.equal(first.hasPasskey, true);

  await menu(page, '#signout-btn');
  await page.locator('#signin-btn').click();
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').click();
  await signedInAs(page, name);
  assert.equal((await me(page)).user.id, first.user.id);

  // A second passkey on the same account.
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await menu(page, '#add-passkey-btn');
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').click();
  await page.locator('.auth-dialog').waitFor({ state: 'detached' });
  await ctx.close();
}

// Any engine: the passkey prompt fails (cancelled, or nothing to offer).
async function failedPasskeyFlow(browser, size, engine) {
  const name = `Fallback ${engine} ${size}`;
  const { ctx, page } = await open(browser, size, stubPasskeys);

  await page.locator('#signup-btn').click();
  await page.locator('.auth-dialog input').fill(name);
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').click();
  await page.locator('.auth-status.error').waitFor();
  assert.match(await page.locator('.auth-status').innerText(), /cancelled, or this browser has no passkey/);
  let calls = await page.evaluate(() => window.__calls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'create');
  assert.notEqual(calls[0].active, false, 'create() runs inside the tap');
  assert.equal(await me(page), null);

  // The same dialog still offers the other way, with the typed name kept.
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').waitFor();
  await page.locator('.auth-dialog [data-act="plain"]').click();
  await signedInAs(page, name);

  await menu(page, '#signout-btn');
  await page.locator('#signin-btn').click();
  await page.locator('.auth-dialog [data-act="passkey"]:enabled').click();
  await page.locator('.auth-status.error').waitFor();
  calls = await page.evaluate(() => window.__calls);
  assert.equal(calls[1].kind, 'get');
  assert.notEqual(calls[1].active, false, 'get() runs inside the tap');
  assert.ok(await page.locator('.auth-dialog [data-act="code"]').isEnabled());
  await ctx.close();
}

// A browser with no WebAuthn at all still gets accounts and codes.
async function noWebAuthnFlow(browser, size) {
  const { ctx, page } = await open(browser, size, () => { delete window.PublicKeyCredential; });
  await page.locator('#signup-btn').click();
  assert.ok(await page.locator('.auth-dialog [data-act="passkey"]').isHidden());
  assert.ok(await page.locator('.auth-dialog [data-act="plain"]').isVisible());
  await ctx.close();
}

let failed = 0;
for (const engine of ENGINES) {
  let browser;
  try {
    browser = await pw[engine].launch({ headless: true, executablePath: engine === 'chromium' ? process.env.CHROME_PATH : undefined,
      // Chromium refuses WebAuthn on a page with a certificate error.
      args: engine === 'chromium' ? ['--ignore-certificate-errors'] : [] });
  } catch (e) {
    console.log(`SKIP ${engine}: ${e.message.split('\n')[0]}`);
    failed++;
    continue;
  }
  for (const size of Object.keys(SIZES)) {
    const flows = { code: codeFlow, failedPasskey: failedPasskeyFlow, noWebAuthn: noWebAuthnFlow };
    if (engine === 'chromium') flows.passkey = passkeyFlow;
    for (const [label, flow] of Object.entries(flows)) {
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
