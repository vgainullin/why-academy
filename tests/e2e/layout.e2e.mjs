// Reader layout check: walks the main screens in WebKit at phone, iPad and
// laptop sizes, light and dark, saves a screenshot of each and fails on
// layout faults (sideways page overflow, controls off screen, small tap
// targets). Run through scripts/e2e_layout.sh. AI calls are stubbed.
//
// Env: E2E_ORIGIN, E2E_TOKEN, E2E_FIXTURE, E2E_FIXTURE2 (a second paper, for
// another member to share), E2E_OUT, LAYOUT_ONLY (device names, comma-separated).

import { webkit, chromium } from 'playwright-core';
import { readFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const B = process.env.E2E_ORIGIN;
const token = process.env.E2E_TOKEN;
const FIXTURE = process.env.E2E_FIXTURE;
const OUT = process.env.E2E_OUT || '.';
if (!B || !token || !FIXTURE) throw new Error('Run through scripts/e2e_layout.sh');
const kit = `const __WA_CONFIG = ${JSON.stringify({ token, origin: B, openrouterKey: 'sk-or-test' })};\n` + readFileSync(ROOT + 'scripts/feature_test/testkit.js', 'utf8');

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const DEVICES = {
  // iPhone 17: 402x874 points; Safari's bars leave about 720 of the height.
  phone: { viewport: { width: 402, height: 720 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: IPHONE_UA },
  'phone-wide': { viewport: { width: 874, height: 340 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: IPHONE_UA },
  ipad: { viewport: { width: 834, height: 1194 }, deviceScaleFactor: 2, hasTouch: true },
  laptop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};
// E2E_BROWSER=chromium, E2E_CHROMIUM=<path>: a rough stand-in where WebKit cannot be installed.
// WebKit is the browser that counts (Safari on iPhone and iPad).
const engine = process.env.E2E_BROWSER === 'chromium' ? chromium : webkit;
const engineOpts = engine === chromium ? { executablePath: process.env.E2E_CHROMIUM, args: ['--no-sandbox'] } : {};
const only = (process.env.LAYOUT_ONLY || '').split(',').filter(Boolean);
const EXPLANATION = '**In one sentence:** large logits push the softmax into a flat region.\n\n1. **In plain terms** - the scores grow with $\\sqrt{d_k}$, so one entry dominates.\n2. **Why it matters** - the gradient there is close to zero:\n\n$$\\frac{\\partial\\,\\mathrm{softmax}(z)_i}{\\partial z_j} = s_i(\\delta_{ij} - s_j)$$\n\n3. **Check yourself** - what happens to the variance when you divide by $\\sqrt{d_k}$?';

// Calls the API from here as an account (session token), for setting up spaces.
async function call(session, method, path, body, raw) {
  const headers = { Origin: B, Cookie: '__Host-wa_session=' + session };
  if (body && !raw) headers['Content-Type'] = 'application/json';
  const r = await fetch(B + path, { method, headers, body: raw ? body : body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

// Another member, Ada, and two spaces: "Journal club" (ours; Ada joined and
// put a paper on the shelf) and "Reading group" (Ada's; its invite link is
// opened by each run).
async function seedSpaces() {
  const reg = await fetch(B + '/api/auth/register/nopasskey', {
    method: 'POST', headers: { Origin: B, 'Content-Type': 'application/json' }, body: JSON.stringify({ displayName: 'Ada Lovelace' }),
  });
  const ada = reg.headers.getSetCookie().join(';').match(/__Host-wa_session=([^;]+)/)[1];
  const bytes = readFileSync(process.env.E2E_FIXTURE2);
  const paper = createHash('sha256').update(bytes).digest('hex');
  await call(ada, 'PUT', '/api/vault/files/' + paper, bytes, true);
  const journal = await call(token, 'POST', '/api/spaces', { name: 'Journal club' });
  const { code } = await call(token, 'POST', `/api/spaces/${journal.id}/invite`);
  await call(ada, 'POST', `/api/invites/${code}/join`);
  await call(ada, 'POST', `/api/spaces/${journal.id}/push`, { posts: [{
    id: paper, kind: 'paper', updatedAt: Date.now(), deleted: false,
    data: { title: 'Variance of a Dot Product', authors: 'A. Lovelace', filename: 'variance.pdf', pages: 3, size: bytes.length,
      note: 'Short and clear. Section 2 is the part we discuss on Friday.' },
  }] });
  const reading = await call(ada, 'POST', '/api/spaces', { name: 'Reading group' });
  const invite = await call(ada, 'POST', `/api/spaces/${reading.id}/invite`);
  return { readingCode: invite.code, paper };
}
const seeded = await seedSpaces();
const runs = Object.keys(DEVICES).filter(d => !only.length || only.includes(d));
let shared = false;

let failures = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failures++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' -- ' + extra : ''));
};

let imported = false;
let explained = false;
for (const [device, opts] of Object.entries(DEVICES)) {
  if (only.length && !only.includes(device)) continue;
  for (const theme of ['light', 'dark']) {
    // A stored profile: WebKit cannot keep PDFs (blobs) in IndexedDB in a throwaway one.
    const ctx = await engine.launchPersistentContext(mkdtempSync(join(tmpdir(), 'why-layout-')), { ...opts, ...engineOpts, colorScheme: theme });
    await ctx.addInitScript(kit);
    // E2E_CDN_DIR: serve cdn.jsdelivr.net/npm/<pkg>@<ver>/<path> from <dir>/<pkg>@<ver>/<path>
    // (unpacked npm tarballs), for machines whose network blocks the CDN.
    if (process.env.E2E_CDN_DIR) {
      await ctx.route('https://cdn.jsdelivr.net/npm/**', route => {
        const path = decodeURIComponent(new URL(route.request().url()).pathname.slice('/npm/'.length));
        const type = /\.m?js$/.test(path) ? 'text/javascript' : /\.css$/.test(path) ? 'text/css' : /\.woff2$/.test(path) ? 'font/woff2' : 'application/octet-stream';
        try {
          return route.fulfill({ body: readFileSync(join(process.env.E2E_CDN_DIR, path)), headers: { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' } });
        } catch {
          return route.fulfill({ status: 404, body: 'not mirrored' });
        }
      });
    }
    // WebKit will not store a Secure cookie for http://localhost, so the session goes on each API call.
    // It also hides a Blob body from the proxy; the only PUT with one is the fixture upload.
    await ctx.route(B + '/api/**', async route => route.fulfill({ response: await route.fetch({ postData: route.request().postDataBuffer() ?? (route.request().method() === 'PUT' ? readFileSync(FIXTURE) : undefined), headers: { ...route.request().headers(), cookie: '__Host-wa_session=' + token } }) }));
    await ctx.route('https://openrouter.ai/**', route => {
      if (route.request().postData().includes('FRONT:')) return route.fulfill({ json: { choices: [{ message: { content: 'FRONT:\nWhat does an attention layer map?\nBACK:\nQueries, keys and values to a weighted sum of the values.' } }] } });
      const sse = (EXPLANATION.match(/.{1,40}/gs) || []).map(p => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
      return JSON.parse(route.request().postData()).stream
        ? route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: sse })
        : route.fulfill({ json: { choices: [{ message: { content: EXPLANATION } }] } });
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
    const tag = `${device}/${theme}`;
    mkdirSync(`${OUT}/${device}-${theme}`, { recursive: true });
    let n = 0;
    // A screenshot plus the checks every screen must pass.
    const screen = async name => {
      await page.waitForTimeout(350);
      await page.screenshot({ path: `${OUT}/${device}-${theme}/${String(++n).padStart(2, '0')}-${name}.png` });
      const f = await page.evaluate(() => {
        const vw = innerWidth, vh = innerHeight;
        const shown = el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true });
        };
        const label = el => (el.id ? '#' + el.id : '') + '.' + String(el.className).split(' ')[0] + ' "' + (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 16) + '"';
        // Inside a sideways scroller a control may sit off screen by design.
        const scrolled = el => {
          for (let p = el.parentElement; p; p = p.parentElement) {
            if (/auto|scroll/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth + 1) return true;
          }
          return false;
        };
        const controls = [...document.querySelectorAll('button, summary, .btn-small, input:not([type=hidden]), select, textarea, a.side-item')].filter(shown);
        const off = controls.filter(el => {
          const r = el.getBoundingClientRect();
          return (r.right > vw + 1 || r.left < -1) && !scrolled(el) && !el.closest('.pdf-pages');
        }).map(label);
        const coarse = matchMedia('(pointer: coarse)').matches;
        const small = !coarse ? [] : controls.filter(el => {
          const r = el.getBoundingClientRect();
          return (r.height < 40 || r.width < 40) && r.top < vh && r.bottom > 0 && !/checkbox|radio/.test(el.type) && !el.closest('.pdf-pages, .note-title');
        }).map(el => label(el) + ' ' + Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height));
        const fixed = [...document.querySelectorAll('#action-bar, #dialog[open], .settings-modal-panel, #toast, .account-pop, .swatch-menu, .zoom-menu')].filter(shown).filter(el => {
          const r = el.getBoundingClientRect();
          return r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1;
        }).map(label);
        return { pageWide: document.documentElement.scrollWidth - vw, off, small, fixed };
      });
      check(`${tag} ${name}: page does not scroll sideways`, f.pageWide <= 1, f.pageWide + 'px wider');
      check(`${tag} ${name}: controls on screen`, !f.off.length, f.off.join(', '));
      check(`${tag} ${name}: tap targets 40px or more`, !f.small.length, f.small.join(', '));
      check(`${tag} ${name}: popups inside the screen`, !f.fixed.length, f.fixed.join(', '));
    };
    const openSidebar = async () => {
      if (await page.evaluate(() => document.body.classList.contains('sidebar-closed'))) await page.click('#sidebar-toggle');
    };
    try {
      await page.goto(B + '/reader');
      await page.waitForFunction(() => document.querySelector('#sync-status').dataset.state === 'synced');
      if (!imported) {
        await page.setInputFiles('#file-input', FIXTURE);
        await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
        imported = true;
        await page.goto(B + '/reader');
        await page.waitForFunction(() => document.querySelector('#sync-status').dataset.state === 'synced');
      }
      await openSidebar();
      await page.waitForSelector('#doc-list .side-item');
      await screen('library');

      // Spaces: a group's shared paper library. Early in the walk, so a stuck
      // paper step elsewhere does not hide them.
      await page.click('#space-list a:has-text("Journal club")');
      await page.waitForSelector('.shelf-item');
      await screen('space');
      await page.click('#space-add');
      await page.waitForSelector('#dialog[open] .share-form');
      await screen('space-add');
      if (!shared) {
        await page.check('#dialog .share-list input');
        await page.fill('#dialog textarea', 'The derivation we read last week.');
        await page.click('#dialog button[value="ok"]');
        shared = true;
      } else {
        await page.keyboard.press('Escape');
      }
      const shelf = await page.waitForFunction(() => document.querySelectorAll('.shelf-item').length === 2, null, { timeout: 5000 }).then(() => true, () => false);
      check(`${tag} space: both papers on the shelf`, shelf);
      await page.click('#space-invite');
      await page.waitForSelector('#dialog[open] .invite-form');
      const link = await page.inputValue('#dialog .invite-link');
      check(`${tag} space: the owner gets an invite link`, /#join=[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(link), link);
      await screen('space-invite');
      await page.keyboard.press('Escape');
      await page.click('#space-settings');
      await page.waitForSelector('#dialog[open] .member-row');
      await screen('space-members');
      await page.keyboard.press('Escape');

      await page.goto(B + '/reader#join=' + seeded.readingCode);
      await page.waitForSelector('.join-card');
      await screen('join');
      const lastRun = device === runs[runs.length - 1] && theme === 'dark';
      // Joining happens once, on the last run: once a member, the link goes straight to the space.
      if (lastRun) {
        await page.click('.join-card button:text-is("Join")');
        const inSpace = await page.waitForFunction(() => document.querySelector('.space-head h2')?.textContent === 'Reading group', null, { timeout: 5000 }).then(() => true, () => false);
        check(`${tag} join: an invite link joins the space`, inSpace);
        await screen('joined');
      } else {
        await page.click('.join-card button:text-is("Not now")');
        await page.waitForSelector('#view-empty:not(.hidden)');
      }

      if (lastRun) {
        // Adding Ada's paper downloads her copy into this library and opens it.
        await openSidebar();
        await page.click('#space-list a:has-text("Journal club")');
        await page.click(`.shelf-item[data-paper="${seeded.paper}"] .shelf-open`);
        const opened = await page.waitForSelector('#view-doc:not(.hidden) .pdf-page[data-page="1"] .textLayer span', { timeout: 15000 }).then(() => true, () => false);
        const title = await page.evaluate(id => location.hash === '#doc=' + id && document.querySelector('#view-title').textContent, seeded.paper);
        check(`${tag} space: a shelf paper is added to my library and opens`, opened && title === 'Variance of a Dot Product', String(title));
      }

      await page.goto(B + '/reader');
      await page.waitForFunction(() => document.querySelector('#sync-status').dataset.state === 'synced');
      await openSidebar();

      // The fixture by name: the last run also adds a paper from a space.
      await page.click('#doc-list .side-item:has-text("Scaled Dot-Product")');
      await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
      await screen('paper');
      const fit = await page.evaluate(() => {
        const p = document.querySelector('.pdf-page').getBoundingClientRect();
        const s = document.querySelector('#pdf-scroll');
        return { page: Math.round(p.width), room: s.clientWidth, sideways: s.scrollWidth - s.clientWidth };
      });
      const bar = await page.evaluate(() => {
        const t = document.querySelector('.doc-toolbar');
        return getComputedStyle(t).display === 'contents' ? 0 : t.scrollWidth - t.clientWidth;
      });
      check(`${tag} paper: toolbar shows every control without scrolling`, bar <= 1, bar + 'px hidden');
      const hiddenTools = await page.evaluate(() => [...document.querySelectorAll('#view-doc .tool, #view-doc .tool-group-end button, #color-group > .swatch')].filter(el => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !hit || !(hit === el || el.contains(hit));
      }).map(el => el.textContent.trim() || el.title));
      check(`${tag} paper: every tool can be tapped`, !hiddenTools.length, hiddenTools.join(', '));
      if (device === 'phone') {
        // Each page's print fills the screen, centred, though the fixture's odd and
        // even pages have different margins (--book), and stays there while scrolling.
        await page.waitForFunction(() => document.querySelector('#pdf-scroll').classList.contains('locked') && document.querySelector('.pdf-page[data-page="2"] .textLayer span'));
        const column = (n = 1) => page.evaluate(n => {
          const s = document.querySelector('#pdf-scroll');
          const spans = [...document.querySelectorAll(`.pdf-page[data-page="${n}"] .textLayer span`)].map(e => e.getBoundingClientRect()).filter(r => r.width > 0);
          const l = Math.min(...spans.map(r => r.left)), r = Math.max(...spans.map(r => r.right));
          return { locked: s.classList.contains('locked'), left: Math.round(l), right: Math.round(s.clientWidth - r), fill: (r - l) / s.clientWidth };
        }, n);
        const c = await column();
        check(`${tag} paper: text column fills the screen`, c.locked && c.fill > 0.85 && Math.abs(c.left - c.right) < 12, JSON.stringify(c));
        const c2 = await column(2);
        check(`${tag} paper: next page's column centred too`, Math.abs(c2.left - c2.right) < 12, JSON.stringify(c2));
        // Mobile WebKit has no wheel or touch-drag here: check the scroller cannot pan sideways, then scroll down.
        await page.evaluate(() => document.querySelector('#pdf-scroll').scrollBy({ top: 400, behavior: 'instant' }));
        await page.waitForTimeout(400);
        const after = await column();
        const overflowX = await page.evaluate(() => getComputedStyle(document.querySelector('#pdf-scroll')).overflowX);
        check(`${tag} paper: no sideways pan, column stays put`, overflowX === 'hidden' && Math.abs(after.left - c.left) <= 1, overflowX + ' ' + JSON.stringify(after));
        await page.evaluate(() => document.querySelector('#pdf-scroll').scrollTo({ top: 0, behavior: 'instant' }));
        await page.waitForTimeout(300);
      }
      const fitCheck = !(await page.evaluate(() => document.querySelector('#pdf-scroll').classList.contains('locked')));
      if (fitCheck) check(`${tag} paper: page fits the width`, fit.sideways <= 1 && fit.page > fit.room * 0.8, JSON.stringify(fit));

      // Touch screens with no Pencil select with a tap and the word-snapping handles.
      const fingers = await page.evaluate(() => document.body.classList.contains('finger-select'));
      check(`${tag} paper: fingers select with handles exactly on touch screens`, fingers === (device !== 'laptop'));
      const select = text => page.evaluate(([f, t]) => f ? __wa.fingerSelect(1, t) : __wa.selectText(1, t), [fingers, text]);
      // The bar takes the side with more room; where the passage leaves room for it, it covers nothing.
      const coverCheck = async what => {
        const cover = await page.evaluate(() => {
          const b = document.querySelector('#action-bar').getBoundingClientRect();
          const view = document.querySelector('#pdf-scroll').getBoundingClientRect();
          const shown = [...document.querySelectorAll('.tsel-handle, .tsel-rect')].map(el => el.getBoundingClientRect())
            .filter(r => r.bottom > view.top && r.top < view.bottom);
          const top = Math.min(...shown.map(r => r.top)) - 14, bottom = Math.max(...shown.map(r => r.bottom)) + 14; // knobs
          return { room: Math.max(top - view.top, view.bottom - bottom) >= b.height + 8, covered: bottom > b.top && top < b.bottom };
        });
        check(`${tag} ${what}: the actions leave the selection and its handles uncovered`, !cover.room || !cover.covered, JSON.stringify(cover));
      };
      // The first run's explanation marks its passage, and a tap on a mark opens the mark.
      // Later runs drag the handle over a line break.
      const phrase = explained ? 'square root of the key dimension. Without the scale' : 'softmax saturates, and gradients vanish';
      const lines = await select(phrase);
      await page.waitForSelector('#action-bar:not(.hidden)');
      await screen('selection');
      if (fingers) {
        const s = await page.evaluate(() => ({ native: getSelection().isCollapsed, handles: document.querySelectorAll('.pdf-page .tsel-handle').length }));
        await coverCheck('paper');
        check(`${tag} paper: finger selection drawn with two handles, iOS selection unused`, lines >= (explained ? 2 : 1) && s.handles === 2 && s.native, JSON.stringify({ lines, ...s }));
      }

      await page.locator('#action-bar .action-btn:text-is("Explain")').click();
      // Explain opens the sheet as a draft, with the composer at its bottom.
      await page.waitForSelector('#doc-thread:not(.hidden) .thread-composer');
      await page.waitForTimeout(300);
      await screen('explain-draft');
      const passage = await page.evaluate(() => document.querySelector('#doc-thread').textContent.replace(/\s+/g, ' '));
      check(`${tag} paper: Explain gets the whole selected passage`, passage.includes(phrase), passage.slice(0, 160));
      const composer = await page.evaluate(() => {
        const pane = document.querySelector('#doc-thread').getBoundingClientRect();
        const c = document.querySelector('#doc-thread .thread-composer').getBoundingClientRect();
        return { atBottom: Math.abs(c.bottom - pane.bottom) <= 2, inside: c.left >= pane.left && c.right <= pane.right + 1, h: Math.round(c.height) };
      });
      check(`${tag} paper: the draft's composer sits at the bottom of the sheet`, composer.atBottom && composer.inside, JSON.stringify(composer));
      if (!explained) {
        await page.fill('#doc-thread .thread-composer input', 'Why does it saturate?');
        await page.press('#doc-thread .thread-composer input', 'Enter');
        await page.waitForSelector('#doc-thread .explain-card:not([data-task^="draft:"])', { state: 'attached' });
        // Saving the mark drops the selection; a selection made before that would go with it.
        await page.waitForFunction(() => getSelection().isCollapsed && !document.querySelector('.pdf-page .tsel'));
        explained = true;
      } else {
        // One explanation serves every run; the passage stays unmarked, so each run selects it afresh.
        await page.click('#doc-thread .thread-close');
        await page.waitForSelector('#doc-thread.hidden', { state: 'attached' });
      }
      await page.waitForTimeout(400);
      // The explained mark carries its state chip inside the page, on top, and a tap opens its thread.
      const chip = await page.evaluate(() => {
        const c = document.querySelector('.anno-chip');
        if (!c) return null;
        c.scrollIntoView({ block: 'center' });
        const r = c.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { cls: c.className, left: Math.round(r.left), right: Math.round(r.right), vw: innerWidth, onTop: !!hit && c.contains(hit), x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      check(`${tag} paper: the explained mark shows its chip on screen`, !!chip && chip.left >= 0 && chip.right <= chip.vw && chip.onTop, JSON.stringify(chip));
      if (chip) {
        await (fingers ? page.touchscreen.tap(chip.x, chip.y) : page.mouse.click(chip.x, chip.y));
        const opened = await page.waitForFunction(() => /In one sentence/.test(document.querySelector('#doc-thread:not(.hidden) .explain-body')?.textContent || ''), null, { timeout: 5000 }).then(() => true, () => false);
        await page.waitForTimeout(500);
        await screen('thread');
        // The passage stays on screen beside or above the sheet, and the sheet fits the screen.
        const fit = await page.evaluate(() => {
          const pdf = document.querySelector('#pdf-scroll').getBoundingClientRect();
          const sheet = document.querySelector('#doc-thread').getBoundingClientRect();
          const mark = document.querySelector('.anno-mark.anno-open')?.getBoundingClientRect();
          return { pdfH: Math.round(pdf.height), sheetR: Math.round(sheet.right), sheetB: Math.round(sheet.bottom), vw: innerWidth, vh: innerHeight,
            markIn: !!mark && mark.top >= pdf.top && mark.bottom <= pdf.bottom };
        });
        check(`${tag} paper: a tap on the chip opens its explanation in the sheet, passage still visible`,
          opened && fit.pdfH > 80 && fit.sheetR <= fit.vw && fit.sheetB <= fit.vh && fit.markIn, JSON.stringify(fit));
        await page.click('#doc-thread .thread-close');
        await page.waitForSelector('#doc-thread.hidden', { state: 'attached' });
      }

      await select('An attention layer maps');
      await page.waitForSelector('#action-bar:not(.hidden)');
      await page.locator('#action-bar .action-btn:text-is("Card")').click();
      await page.waitForSelector('#dialog[open]');
      await screen('card-dialog');
      await page.keyboard.press('Escape');

      if (device === 'phone' && theme === 'light') {
        // No Pencil has touched this browser: Select is the tool, and a finger draws once Pen is picked.
        check(`${tag}: Select is the starting tool`, await page.evaluate(() => document.body.dataset.tool) === 'select');
        const strokes = () => page.evaluate(async () => (await __wa.serverItems('ink')).reduce((n, it) => n + (it.deleted ? 0 : it.data.strokes.length), 0));
        await page.evaluate(() => __wa.penOnPage(1, 0.2, 0.6, 0.8, 'touch'));
        await page.click('.tool[data-tool="pen"]');
        await page.evaluate(() => __wa.penOnPage(1, 0.2, 0.6, 0.85, 'touch'));
        let drawn = 0;
        for (let i = 0; i < 20 && drawn < 1; i++) {
          await page.waitForTimeout(500);
          drawn = await strokes();
        }
        check(`${tag}: a finger draws with Pen and not with Select`, drawn === 1, drawn + ' strokes');
        await page.click('.tool[data-tool="select"]');

        // Over a page break: the handle runs on to page 2, and Highlight marks both pages.
        const crossLines = await page.evaluate(() => __wa.fingerSelect(1, 're-implementing the layer.', 2, 'Variance of a dot product'));
        await page.waitForSelector('#action-bar:not(.hidden)');
        await screen('selection-over-pages');
        await coverCheck('page break');
        await page.locator('#action-bar .action-btn:text-is("Highlight")').click();
        let over = null;
        for (let i = 0; i < 20 && !over; i++) {
          await page.waitForTimeout(500);
          over = (await page.evaluate(() => __wa.serverItems('anno'))).find(a => !a.deleted && a.data.more);
        }
        const marked = await page.evaluate(() => !!document.querySelector('.pdf-page[data-page="2"] .anno-mark'));
        check(`${tag}: a selection runs over a page break into one mark on both pages`,
          crossLines >= 2 && over && over.data.page === 1 && over.data.more[0].page === 2 && /layer\..*Variance of a dot product$/.test(over.data.quote) && marked,
          JSON.stringify({ crossLines, marked, quote: over && over.data.quote, more: over && over.data.more }));
      }
      for (const [btn, name] of [['#toggle-contents', 'contents'], ['#toggle-panel', 'marks']]) {
        await page.click(btn);
        await page.waitForSelector('#panel:not(.hidden)');
        await screen(name);
        await page.click('#panel .panel-close');
      }
      await page.click('#toggle-notebook');
      await page.waitForSelector('#doc-notebook:not(.hidden)');
      await screen('notebook');
      await page.click('#toggle-notebook');

      await openSidebar();
      await page.click('#open-study');
      await page.waitForSelector('.explain-card');
      await screen('study');

      await page.click('#account-menu summary');
      await screen('account-menu');
      const themes = [];
      for (let i = 0; i < 3; i++) {
        themes.push(await page.evaluate(() => document.documentElement.dataset.theme));
        if (i < 2) {
          if (!await page.isVisible('#theme-btn')) await page.click('#account-menu summary');
          await page.click('#theme-btn');
        }
      }
      const other = theme === 'dark' ? 'light' : 'dark';
      check(`${tag}: theme button switches and switches back`, themes.join() === [theme, other, theme].join(), themes.join());
      if (!await page.isVisible('#settings-btn')) await page.click('#account-menu summary');
      await page.click('#settings-btn');
      await page.waitForSelector('#settings-modal:not(.hidden)');
      await screen('settings');
      await page.click('#settings-cancel');

      await openSidebar();
      await page.click('#new-note');
      await page.waitForSelector('#view-note:not(.hidden) .note-title');
      await screen('note');
      check(`${tag}: no page errors`, !errors.length, errors.join(' | '));
    } catch (e) {
      check(`${tag}: walk completes`, false, e.message.split('\n')[0] + ' ' + errors.join(' | '));
      await page.screenshot({ path: `${OUT}/${device}-${theme}/99-stuck.png` }).catch(() => {});
    }
    await ctx.close();
  }
}
console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
