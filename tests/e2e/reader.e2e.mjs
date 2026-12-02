// Reader regression suite: deterministic browser checks at iPad portrait
// size against an isolated server (see scripts/e2e_reader.sh). Each check
// pins a bug or feature found by the LLM feature tester. OpenRouter is
// stubbed, so no key or network access is needed.
//
// Env: E2E_ORIGIN, E2E_TOKEN, E2E_FIXTURE (PDF path), E2E_OUT (screenshots).

import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';

const ROOT = new URL('../..', import.meta.url).pathname;
const B = process.env.E2E_ORIGIN;
const token = process.env.E2E_TOKEN;
const FIXTURE = process.env.E2E_FIXTURE;
const FIXTURE_PLAIN = process.env.E2E_FIXTURE_PLAIN;
const OUT = process.env.E2E_OUT || '.';
if (!B || !token || !FIXTURE) throw new Error('Run through scripts/e2e_reader.sh');
const kit = `const __WA_CONFIG = ${JSON.stringify({ token, origin: B, openrouterKey: 'sk-or-test' })};\n` + readFileSync(ROOT + 'scripts/feature_test/testkit.js', 'utf8');

async function clickAction(page, label) {
  await page.locator(`#action-bar .action-btn:text-is("${label}")`).click();
}

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, headless: true } : { channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 834, height: 1194 }, hasTouch: true, deviceScaleFactor: 2 });
await ctx.addInitScript(kit);
// An iPad that has seen its Pencil: fingers scroll, Pen is the starting tool.
await ctx.addInitScript(() => localStorage.setItem('reader.pen', '1'));
// Like iPad Safari (through 26.x): streams are not async-iterable. pdf.js's
// modern build relies on it for text extraction.
await ctx.addInitScript(() => { delete ReadableStream.prototype[Symbol.asyncIterator]; });
let slowDraft = false;
let streamed = 0;
let failExplain = true;
let hangExplain = false;
let lastExplain = '';
let hangAsk = false;
let explainCalls = 0;
await ctx.route('https://openrouter.ai/**', async route => {
  const body = JSON.parse(route.request().postData());
  const last = body.messages[body.messages.length - 1].content;
  const text = typeof last === 'string' ? last : last.find(p => p.type === 'text').text;
  if (text.startsWith('The image contains handwritten mathematics')) {
    return route.fulfill({ status: 401, json: { error: { message: 'No auth credentials found' } } });
  }
  if (text.includes('not yet understood')) {
    lastExplain = text;
    explainCalls++;
  }
  if (text.includes('not yet understood') && hangExplain) {
    await new Promise(r => setTimeout(r, 4000));
    return route.abort().catch(() => {});
  }
  if (text.includes('not yet understood') && failExplain) {
    failExplain = false;
    return route.fulfill({ status: 500, body: 'upstream overloaded' });
  }
  if (text === 'Hang please') {
    // A stalled backend: nothing comes back until the reader presses Stop.
    await new Promise(r => setTimeout(r, 4000));
    return route.abort().catch(() => {});
  }
  if (text === 'Reload mid-answer' && hangAsk) {
    // Stays unanswered while the page reloads (the reload can also beat the request here).
    await new Promise(r => setTimeout(r, 9000));
    return route.abort().catch(() => {});
  }
  let reply = text === 'Reload mid-answer' ? 'Answered after the reload.' : 'UNEXPECTED';
  if (text.startsWith('Transcribe the mathematics')) reply = 'Var( q .k / \\text{sqrt}(d\\_k) ) = d\\_k / d\\_k = 1';
  else if (text.includes('FRONT:') && slowDraft) {
    await new Promise(r => setTimeout(r, 2500));
    reply = 'FRONT:\nDrafted question?\nBACK:\nDrafted answer.';
  } else if (text.includes('FRONT:')) reply = 'FRONT:\nWhy is $\\operatorname{Var}(q \\cdot k / \\sqrt{d_k}) = 1$ with $\\delta_{ij}$?\nBACK:\nVar scales by $1/d_k$.';
  else if (text.includes('not yet understood')) reply = '1. **In plain terms** - saturation.';
  else if (text === 'Why does it saturate?') {
    // A follow-up carries the marked part, the explanation, then the question.
    const roles = body.messages.map(m => m.role).join(' ');
    reply = roles === 'system user assistant user' && body.messages[2].content.includes('In plain terms') ? 'Large logits flatten the gradient.' : 'BAD THREAD ' + roles;
  }
  if (text === 'Slow answer') {
    // Long enough to scroll a short sheet, and late enough to scroll it meanwhile.
    await new Promise(r => setTimeout(r, 1500));
    reply = 'Slow answer arrived.\n\n' + 'And a little more of it.\n\n'.repeat(6);
  }
  if (body.stream) {
    // Server-sent events, in pieces, like OpenRouter.
    const pieces = reply.match(/.{1,6}/gs) || [''];
    const sse = pieces.map(p => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
    streamed++;
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: sse });
  }
  await route.fulfill({ json: { choices: [{ message: { content: reply } }] } });
});

const page = await ctx.newPage();
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message + ' @ ' + ((e.stack || '').split('\n').find(l => /reader\.js|lib\//.test(l)) || '').trim()));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('dialog', d => d.accept());
const shot = n => page.screenshot({ path: `${OUT}/${n}.png` });
let failures = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failures++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' -- ' + extra : ''));
};
const wait = ms => page.waitForTimeout(ms);
// Back to fit width: on touch screens the zoom chip opens a menu with Fit.
const fitZoom = async () => {
  await page.click('#zoom-fit');
  if (await page.isVisible('#zoom-menu')) await page.click('#zoom-menu [data-zoom="fit"]');
  await page.keyboard.press('Escape');
};
const visibleAt = sel => page.evaluate(sel => {
  const el = document.querySelector(sel);
  if (!el) return 'missing';
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return hit && (hit === el || el.contains(hit) || hit.closest('.pdf-page') === el.closest('.pdf-page')) ? 'visible' : 'covered by ' + (hit ? hit.className || hit.tagName : 'nothing');
}, sel);

try {
  await page.goto(B + '/reader');
  await page.waitForFunction(() => document.querySelector('#sync-status').dataset.state === 'synced');
  check('empty view shows the library', await page.evaluate(() => !document.body.classList.contains('sidebar-closed')));
  check('sync status visible in portrait', await page.evaluate(() => {
    const r = document.querySelector('#sync-status').getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }));

  await page.setInputFiles('#file-input', FIXTURE);
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  check('import logs no console error', !errors.some(e => /404/.test(e)), errors.join(' | '));
  const toolbarRows = await page.evaluate(() => {
    const t = document.querySelector('.doc-toolbar');
    return Math.round(t.getBoundingClientRect().height);
  });
  check('toolbar is one row', toolbarRows < 60, toolbarRows + 'px');

  // Contents from the PDF outline: lists sections, jumps, tracks the current one
  await page.click('#toggle-contents');
  await page.waitForSelector('#panel .toc li');
  const toc = await page.locator('#panel .toc-title').allTextContents();
  check('contents lists the outline', toc.length === 6 && toc[2].includes('Why saturation hurts'), toc.join(' | '));
  await page.locator('#panel .toc-item', { hasText: 'Why saturation hurts' }).click();
  await wait(1200);
  check('contents entry jumps to its section', (await page.inputValue('#page-input')) === '2', 'page ' + await page.inputValue('#page-input'));
  await page.click('#toggle-contents');
  await page.waitForSelector('#panel .toc li.current');
  check('current section highlighted', (await page.textContent('#panel .toc li.current .toc-title')).includes('Why saturation hurts'), await page.textContent('#panel .toc li.current .toc-title'));
  await page.click('#panel .panel-close');
  await page.fill('#page-input', '1');
  await page.dispatchEvent('#page-input', 'change');
  await wait(500);

  // panel closable
  await page.click('#toggle-panel');
  await page.waitForSelector('#panel:not(.hidden)');
  await shot('panel');
  await page.click('#panel .panel-close');
  check('panel closes from inside', await page.evaluate(() => document.querySelector('#panel').classList.contains('hidden')));
  await page.click('#toggle-panel');
  await page.keyboard.press('Escape');
  check('Escape closes panel', await page.evaluate(() => document.querySelector('#panel').classList.contains('hidden')));

  // reload returns to last page
  await page.fill('#page-input', '3');
  await page.dispatchEvent('#page-input', 'change');
  await wait(800);
  await page.reload();
  await page.waitForSelector('.pdf-page .textLayer span');
  await wait(800);
  check('reload reopens at the last page', (await page.inputValue('#page-input')) === '3', 'page ' + await page.inputValue('#page-input'));
  check('reload resumes the paper', (await page.evaluate(() => location.hash)).startsWith('#doc='));

  // Cross-span selection + Explain (first attempt fails) -> unclear status
  await page.fill('#page-input', '1');
  await page.dispatchEvent('#page-input', 'change');
  await wait(600);
  await page.click('.tool[data-tool="select"]');
  const sel = await page.evaluate(() => __wa.selectText(1, 'softmax saturates, and gradients vanish'));
  check('kit selects across text runs', sel.includes('gradients vanish'), JSON.stringify(sel));
  await page.waitForSelector('#action-bar:not(.hidden)');
  const menu = (await page.locator('#action-bar .action-btn').allTextContents()).join('|');
  const marksBefore = await page.locator('.anno-mark').count();
  await clickAction(page, 'Explain');
  // Explain opens the sheet as a draft, its composer focused, with no dialog; closing it empty leaves no mark.
  await page.waitForSelector('#doc-thread:not(.hidden) .thread-composer');
  await wait(700); // the page re-fits and shows the passage
  const draft = await page.evaluate(() => ({
    focused: document.activeElement === document.querySelector('#doc-thread .thread-composer input'),
    quote: document.querySelector('#doc-thread .dialog-context')?.textContent || '',
    dialog: document.querySelector('#dialog').open,
    shown: [...document.querySelectorAll('.anno-mark.anno-open')].some(m => {
      const r = m.getBoundingClientRect(), pane = document.querySelector('#pdf-scroll').getBoundingClientRect();
      return r.width > 0 && r.bottom > pane.top && r.top < pane.bottom;
    }),
  }));
  check('Explain opens the sheet as a draft with the passage and the composer focused, no dialog',
    draft.focused && /gradients vanish/.test(draft.quote) && !draft.dialog && draft.shown, JSON.stringify(draft));
  // The draft's mark is only drawn: a tap on it opens no menu and keeps the draft.
  const draftPt = await page.evaluate(() => {
    const r = document.querySelector('.anno-mark.anno-open').getBoundingClientRect();
    return { x: r.left + Math.min(12, r.width / 4), y: r.top + r.height / 2 };
  });
  await page.mouse.click(draftPt.x, draftPt.y);
  await wait(300);
  check('a tap on the draft mark does nothing', await page.locator('#action-bar.hidden').count() === 1
    && await page.locator('#doc-thread:not(.hidden) .explain-card[data-task^="draft:"]').count() === 1);
  await page.click('#doc-thread .thread-close');
  await wait(300);
  check('closing an empty draft leaves nothing behind', (await page.locator('.anno-mark').count()) === marksBefore && explainCalls === 0);
  await page.evaluate(() => __wa.selectText(1, 'softmax saturates, and gradients vanish'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Explain');
  // The request carries the question, the passage and where it is, not the whole paper.
  await page.fill('#doc-thread .thread-composer input', 'Why do gradients vanish here?');
  await page.press('#doc-thread .thread-composer input', 'Enter');
  // The open sheet shows the failure itself, so no toast repeats it.
  await page.waitForSelector('#doc-thread:not(.hidden) .thread-error [data-retry]', { timeout: 15000 }).catch(() => {});
  check('a failed explanation shows Retry in the thread sheet, with no toast',
    await page.locator('#doc-thread:not(.hidden) .thread-error [data-retry]').count() === 1 && !(await page.locator('#toast.error:not(.hidden)').count()));
  await page.click('#doc-thread .thread-close');
  check('explain sends the question, the passage and its page, not the whole paper',
    lastExplain.includes('Why do gradients vanish here?') && /<passage>[\s\S]*gradients vanish/.test(lastExplain) && lastExplain.includes('It is on page 1 of 3.') && !lastExplain.includes('Glorot and Bengio'), lastExplain.slice(0, 300));
  check('selection menu is Highlight, Explain, Comment, Card', menu === 'Highlight|Explain|Comment|Card', menu);
  await wait(300);
  await page.click('#toggle-panel');
  await page.waitForSelector('#panel .tag-unclear');
  check('explained passage is marked "Not clear yet"', true);
  await page.click('#panel [data-filter="unclear"]');
  check('filter shows unclear marks', (await page.locator('#panel .mark').count()) === 1);
  await page.click('#panel .panel-close');
  const chipTitle = await page.getAttribute('.anno-chip', 'title').catch(() => '');
  check('a failed explanation shows a failed chip on its mark', (await page.locator('.anno-chip-failed').count()) === 1, chipTitle);
  // One thread per mark: the mark's menu opens its thread, with no second Explain.
  const markPt = await page.evaluate(() => {
    const r = document.querySelector('.anno-mark').getBoundingClientRect();
    return { x: r.left + Math.min(12, r.width / 4), y: r.top + r.height / 2 };
  });
  await page.mouse.click(markPt.x, markPt.y);
  await page.waitForSelector('#action-bar:not(.hidden)', { timeout: 3000 }).catch(() => {});
  const markMenu = (await page.locator('#action-bar .action-btn').allTextContents()).join('|');
  check('a mark with a thread offers Explanation, not a second Explain', markMenu.split('|').includes('Explanation') && !markMenu.split('|').includes('Explain'), markMenu);
  await page.keyboard.press('Escape');

  // equation LaTeX tidy
  await page.click('.tool[data-tool="region"]');
  await page.fill('#page-input', '2');
  await page.dispatchEvent('#page-input', 'change');
  await wait(600);
  // A region's draft keeps the region outlined on the page while the question is typed.
  await page.evaluate(() => __wa.dragOnPage(2, 0.12, 0.3, 0.9, 0.36));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Explain');
  await page.waitForSelector('#doc-thread:not(.hidden) .thread-composer');
  await wait(700); // the page re-fits and shows the passage
  const regionDraft = await page.evaluate(() => [...document.querySelectorAll('.anno-mark.anno-region.anno-open')].some(m => {
    const r = m.getBoundingClientRect(), pane = document.querySelector('#pdf-scroll').getBoundingClientRect();
    return r.width > 0 && r.bottom > pane.top && r.top < pane.bottom;
  }));
  check('a region draft shows the region outlined on the page', regionDraft);
  await page.click('#doc-thread .thread-close');
  await page.waitForSelector('#doc-thread.hidden', { state: 'attached' });
  await page.evaluate(() => __wa.dragOnPage(2, 0.12, 0.3, 0.9, 0.36));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Equation card');
  await page.waitForFunction(() => document.querySelector('dialog [name=front]')?.value.length > 0);
  check('card draft with raw LaTeX parsed', (await page.inputValue('dialog [name=front]')).includes('\\delta_{ij}'), await page.inputValue('dialog [name=front]'));
  // empty front keeps the editor open
  await page.fill('dialog [name=front]', '');
  await page.click('dialog button[value="ok"]');
  check('empty front keeps the card editor open', await page.evaluate(() => document.querySelector('#dialog').open));
  await page.fill('dialog [name=front]', 'Why unit variance?');
  await page.click('dialog button[value="ok"]');
  const serverAnnos = async n => {
    for (let i = 0; i < 20; i++) {
      const list = (await page.evaluate(() => __wa.serverItems('anno'))).filter(a => !a.deleted);
      if (list.length >= n) return list;
      await wait(500);
    }
    return (await page.evaluate(() => __wa.serverItems('anno'))).filter(a => !a.deleted);
  };
  const withLatex = (await serverAnnos(3)).map(a => a.data.latex).filter(Boolean)[0] || '';
  check('LaTeX tidied', withLatex && !withLatex.includes('\\_') && withLatex.includes('\\sqrt{d_k}'), withLatex);

  // Region over the same equation reuses the mark; cancel leaves nothing
  const annosBefore = (await serverAnnos(3)).length;
  await page.evaluate(() => __wa.dragOnPage(2, 0.12, 0.3, 0.9, 0.36));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Comment');
  await page.click('dialog button[value="cancel"]');
  await page.click('.tool[data-tool="select"]');
  await page.evaluate(() => __wa.selectText(2, 'little gradient reaches'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Comment');
  await page.click('dialog button[value="cancel"]');
  await wait(2500);
  const annosAfter = (await page.evaluate(() => __wa.serverItems('anno'))).filter(a => !a.deleted).length;
  check('cancelled actions leave no marks', annosAfter === annosBefore, `${annosBefore} -> ${annosAfter}`);

  // Pencil tap on a saved region opens it with the Pen tool still active (#18)
  await page.click('.tool[data-tool="pen"]');
  const inkBefore = (await page.evaluate(() => __wa.serverItems('ink'))).length;
  await page.evaluate(() => __wa.penTap(2, 0.5, 0.33));
  await page.waitForSelector('#action-bar:not(.hidden)');
  // The fixture prints numbers beside its equations, so the region is tagged with one.
  const regionHead = await page.textContent('#action-bar .action-head');
  check('pencil tap opens a saved region, named by its equation number', /^Eq\. \(\d\), p\. 2$/.test(regionHead), regionHead);
  check('a region unzips the page under it (#18)', await page.evaluate(() => {
    const band = document.querySelector('.zip-band'), lower = document.querySelector('.zip-lower');
    return !!band && band.contains(document.querySelector('#action-bar')) && Math.abs(lower.getBoundingClientRect().top - band.getBoundingClientRect().bottom) <= 1;
  }));
  await wait(1500);
  check('pencil tap leaves no ink', (await page.evaluate(() => __wa.serverItems('ink'))).length === inkBefore);
  await page.evaluate(() => __wa.penTap(2, 0.5, 0.9));
  check('pencil tap away closes the menu', await page.evaluate(() => document.querySelector('#action-bar').classList.contains('hidden')));
  check('...and zips the page closed', await page.evaluate(() => !document.querySelector('.zip-band') && !document.querySelector('.pdf-page[data-page="2"]').style.marginBottom && document.querySelector('#action-bar').parentNode === document.body));
  await page.click('.tool[data-tool="select"]');

  // Derivation from a tagged equation: target, a starting equation, a typed step
  await page.click('.tool[data-tool="region"]');
  await page.evaluate(() => __wa.dragOnPage(2, 0.12, 0.3, 0.9, 0.36));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Derive');
  await page.waitForSelector('#doc-derive:not(.hidden) .derive-composer');
  check('Derive opens the derivation sheet on the tagged equation',
    /^Derive Eq\. \(\d\)$/.test(await page.textContent('#doc-derive .derive-name')), await page.textContent('#doc-derive .derive-name'));
  check('the derived equation is outlined on the page', await page.evaluate(() => !!document.querySelector('.anno-mark.anno-region.anno-open')));
  check('a tagged equation shows its number in the margin', await page.evaluate(() => [...document.querySelectorAll('.anno-marker')].some(m => /^\(\d\)/.test(m.textContent))));
  // Another numbered equation on the page, marked while the sheet is open, goes in with one tap.
  const otherEq = await page.evaluate(target => {
    const pageEl = document.querySelector('.pdf-page[data-page="2"]');
    const box = pageEl.getBoundingClientRect();
    const span = [...pageEl.querySelectorAll('.textLayer span')].find(s => /^\(\d\)$/.test(s.textContent.trim()) && s.textContent.trim() !== target);
    if (!span) return null;
    const r = span.getBoundingClientRect();
    span.scrollIntoView({ block: 'center' });
    return { y0: (r.top - box.top) / box.height - 0.01, y1: (r.bottom - box.top) / box.height + 0.01 };
  }, (await page.textContent('#doc-derive .derive-name')).replace('Derive Eq. ', ''));
  if (otherEq) {
    await wait(300);
    await page.evaluate(({ y0, y1 }) => __wa.dragOnPage(2, 0.12, y0, 0.97, y1), otherEq);
    await page.waitForSelector('#action-bar:not(.hidden)');
    await clickAction(page, 'Use in derivation');
  }
  await page.waitForSelector('#doc-derive .derive-eq[data-role="from"]', { timeout: 5000 }).catch(() => {});
  check('a marked equation goes into the open derivation in one tap', (await page.locator('#doc-derive .derive-eq[data-role="from"]').count()) === 1, JSON.stringify(otherEq));
  await page.fill('#doc-derive textarea[name="latex"]', '$$\\operatorname{Var}(q \\cdot k) = d_k$$');
  check('the step previews as math while typed', await page.evaluate(() => !!document.querySelector('#doc-derive .derive-preview .katex')));
  await page.press('#doc-derive textarea[name="latex"]', 'Enter');
  await page.waitForSelector('#doc-derive .derive-step');
  check('Enter adds the step, typeset', await page.evaluate(() => !!document.querySelector('#doc-derive .derive-step .katex')
    && document.querySelector('#doc-derive textarea[name="latex"]').value === ''));
  await wait(2500);
  const deriv = (await page.evaluate(() => __wa.serverItems('derivation'))).filter(d => !d.deleted)[0];
  check('the derivation syncs with its step and equations', !!deriv && deriv.data.steps.length === 1
    && deriv.data.steps[0].latex === '\\operatorname{Var}(q \\cdot k) = d_k' && deriv.data.from.length === 1 && /^\(\d\)$/.test(deriv.data.target.label || ''),
  JSON.stringify(deriv && deriv.data));
  await shot('derivation-sheet');
  await page.click('#doc-derive .thread-close');
  check('closing the derivation hides its sheet', await page.evaluate(() => document.querySelector('#doc-derive').classList.contains('hidden')));
  await page.click('.tool[data-tool="select"]');

  // (dialogs) close on navigation
  await page.evaluate(() => __wa.selectText(2, 'little gradient reaches'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Comment');
  await page.waitForSelector('dialog[open]');
  await page.evaluate(() => { location.hash = '#study'; });
  await wait(500);
  check('dialog closes on navigation', !(await page.evaluate(() => document.querySelector('#dialog').open)));
  await page.goBack();
  await page.waitForSelector('.pdf-page .textLayer span');

  // notebook ink with Select tool
  await page.click('.tool[data-tool="select"]');
  await page.click('#toggle-notebook');
  await page.waitForSelector('#doc-notebook .note-add');
  await page.click('#doc-notebook [data-add="ink"]');
  await page.waitForSelector('#doc-notebook .ink-pad');
  await wait(300);
  await page.evaluate(() => __wa.penInPad(0));
  await page.evaluate(() => __wa.penInPad(0, [[0.1, 0.7], [0.6, 0.8]], 'touch'));
  let nbStrokes = 0;
  for (let i = 0; i < 16 && !nbStrokes; i++) {
    await wait(500);
    nbStrokes = await page.evaluate(async () => (await __wa.serverItems('note')).filter(n => n.data.notebookFor)
      .flatMap(n => n.data.blocks).filter(b => b.type === 'ink').reduce((k, b) => k + b.strokes.length, 0));
  }
  await wait(1500);
  nbStrokes = await page.evaluate(async () => (await __wa.serverItems('note')).filter(n => n.data.notebookFor)
    .flatMap(n => n.data.blocks).filter(b => b.type === 'ink').reduce((k, b) => k + b.strokes.length, 0));
  check('pen draws in notebook with Select tool; finger does not', nbStrokes === 1, nbStrokes + ' strokes');

  // A stroke that runs far off the pad (pointer capture keeps reporting) still syncs
  await page.evaluate(() => __wa.penInPad(0, [[0.3, 0.5], [0.35, 1.2], [0.4, 3.5]]));
  let offPad = 0;
  for (let i = 0; i < 16 && offPad < 2; i++) {
    await wait(500);
    offPad = await page.evaluate(async () => (await __wa.serverItems('note')).filter(n => n.data.notebookFor)
      .flatMap(n => n.data.blocks).filter(b => b.type === 'ink').reduce((k, b) => k + b.strokes.length, 0));
  }
  check('stroke dragged off the pad syncs (clamped)', offPad === 2 && !/rejected/.test(await page.textContent('#sync-status')), `${offPad} strokes, status "${await page.textContent('#sync-status')}"`);
  // portrait panel overlays instead of squeezing the toolbar
  await page.click('#toggle-panel');
  await wait(400);
  const tb = await page.evaluate(() => ({ w: document.querySelector('.doc-toolbar').clientWidth, vw: innerWidth }));
  check('panel overlays in portrait (toolbar keeps full width)', tb.w >= tb.vw - 2, JSON.stringify(tb));
  const reachable = await page.evaluate(() => ['#toggle-panel', '#toggle-contents', '#zoom-in'].map(sel => {
    const b = document.querySelector(sel).getBoundingClientRect();
    if (!b.width) return 'ok'; // hidden on touch screens (pinch zooms)
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return hit && hit.closest(sel) ? 'ok' : sel;
  }).filter(x => x !== 'ok'));
  check('toolbar stays reachable with the panel open', reachable.length === 0, reachable.join(', '));
  await page.click('#panel .panel-close');

  // page re-fits when the panel opens and closes (landscape, side by side)
  await page.setViewportSize({ width: 1194, height: 834 });
  await wait(600);
  const pageW = () => page.evaluate(() => Math.round(document.querySelector('.pdf-page').getBoundingClientRect().width));
  const scrollW = () => page.evaluate(() => document.querySelector('#pdf-scroll').clientWidth);
  const w0 = await pageW();
  await page.click('#toggle-panel');
  await wait(900);
  const w1 = await pageW(), s1 = await scrollW();
  await page.click('#toggle-panel');
  await wait(900);
  const w2 = await pageW();
  check('page re-fits with the panel', w1 < w0 && w1 <= s1 && Math.abs(w2 - w0) < 3, `${w0} -> ${w1} (pane ${s1}) -> ${w2}`);
  await page.setViewportSize({ width: 834, height: 1194 });
  await wait(600);
  await page.click('#toggle-notebook');

  // jump to a passage lands visibly
  await page.goto(B + '/reader#study');
  await page.waitForSelector('.task-row .source');
  await page.locator('.task-row .source').first().click();
  await page.waitForSelector('.anno-mark.flash', { timeout: 5000 }).catch(() => {});
  await wait(900);
  check('jumped-to mark is visible', (await visibleAt('.anno-mark.flash')) === 'visible', await visibleAt('.anno-mark.flash'));
  await shot('jump');

  // Retry explain from Study without opening the paper
  await page.goto(B + '/reader#study');
  await page.waitForSelector('.task-row [data-gen]');
  const failedRow = await page.locator('#study-ready .task-row .task-error').textContent().catch(() => '');
  check('failed explanation listed with explanations, friendly error', /AI service/.test(failedRow), failedRow);
  await page.click('.task-row [data-gen]');
  await page.waitForSelector('.explain-card', { timeout: 15000 });
  check('explain retried from Study without leaving it', (await page.evaluate(() => location.hash)) === '#study');
  check('Study has no follow-up box; questions are asked in the reader', (await page.locator('.explain-card input').count()) === 0);
  // Stop on Explain again: the explanation already there stays good, not failed.
  hangExplain = true;
  await page.click('.explain-card [data-act="again"]');
  await page.click('.explain-card [data-act="stop"]');
  await page.waitForFunction(() => document.querySelector('.explain-card') && !document.querySelector('.explain-card.is-writing'), null, { timeout: 5000 }).catch(() => {});
  hangExplain = false;
  // The server copy can lag the page; wait for the sync to carry the explanation.
  let explains = [];
  for (let i = 0; i < 30; i++) {
    explains = await page.evaluate(async () => (await __wa.serverItems('task')).filter(t => !t.deleted && t.data && t.data.type === 'explain')
      .map(t => ({ explanation: !!t.data.explanation, error: t.data.error, pending: t.data.pending })));
    if (explains.some(t => t.explanation && !t.pending)) break;
    await wait(500);
  }
  const body = await page.textContent('.explain-card .explain-body').catch(() => 'no card');
  const toastText = await page.textContent('#toast');
  check('Stop on Explain again keeps the explanation, with no error',
    explains.some(t => t.explanation && !t.error && !t.pending) && /In plain terms/.test(body)
      && !(await page.locator('.explain-card.is-writing').count()) && !/Explanation failed|Stopped/.test(toastText),
    JSON.stringify({ explains, body: body.slice(0, 60), toast: toastText }));
  await page.click('.explain-card [data-act="note"]');
  await page.fill('dialog input', 'Saturation');
  await page.click('dialog button[value="ok"]');
  await wait(500);
  check('Save as note keeps the explanation to read', (await page.locator('.explain-card').count()) === 1);

  // The thread in the reader: the answer and every follow-up, with the passage beside it.
  await page.click('.explain-card a.source');
  const openSheet = async () => {
    await page.waitForSelector('.anno-chip');
    await wait(800);
    await page.click('.tool[data-tool="select"]');
    await page.click('.anno-chip');
    await page.waitForSelector('#doc-thread:not(.hidden) .explain-body');
  };
  await openSheet();
  // Follow-ups are asked in the sheet's composer.
  const askBox = '#doc-thread .thread-composer input';
  await page.fill(askBox, 'Why does it saturate?');
  await page.press(askBox, 'Enter');
  await page.waitForFunction(() => /flatten the gradient/.test(document.querySelector('#doc-thread .followup')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
  const thread = await page.locator('#doc-thread .followups').textContent();
  check('follow-up question answered under the explanation', /Why does it saturate\?/.test(thread) && /flatten the gradient/.test(thread), thread);
  check('follow-up box is empty and usable again', (await page.inputValue(askBox)) === '' && await page.isEnabled(askBox));
  await shot('followup');
  await page.fill(askBox, 'Hang please');
  await page.press(askBox, 'Enter');
  await page.click('#doc-thread .followup [data-stop]');
  await page.waitForFunction(sel => document.querySelector(sel)?.value === 'Hang please', askBox, { timeout: 3000 }).catch(() => {});
  check('Stop ends a follow-up and leaves the question in the box',
    (await page.inputValue(askBox)) === 'Hang please' && await page.isEnabled(askBox)
      && !(await page.locator('#doc-thread .followup [data-stop]').count()) && !/Follow-up failed/.test(await page.textContent('#toast')));
  await page.fill(askBox, '');

  // A sent question's answer is kept in view while it comes in; scrolling the sheet stops that.
  await page.evaluate(() => document.querySelector('.doc-split').style.setProperty('--nb-size-v', '0.25'));
  await wait(300);
  const slowAnswers = () => page.evaluate(() => [...document.querySelectorAll('#doc-thread .followup')].filter(f => /Slow answer arrived/.test(f.textContent)).length);
  await page.evaluate(() => { document.querySelector('#doc-thread').scrollTop = 0; });
  await page.fill(askBox, 'Slow answer');
  await page.press(askBox, 'Enter');
  for (let i = 0; i < 40 && await slowAnswers() < 1; i++) await wait(200);
  await wait(400);
  const followed = await page.evaluate(() => {
    const pane = document.querySelector('#doc-thread');
    const last = [...pane.querySelectorAll('.followup')].pop().getBoundingClientRect();
    const top = pane.querySelector('.thread-top').getBoundingClientRect().bottom;
    const floor = pane.querySelector('.thread-composer').getBoundingClientRect().top;
    return { scrolled: pane.scrollTop, inView: last.bottom > top && last.top < floor, last: [Math.round(last.top), Math.round(last.bottom)], top: Math.round(top), floor: Math.round(floor) };
  });
  check('the sheet follows a sent question to its answer', followed.scrolled > 0 && followed.inView, JSON.stringify(followed));
  await page.evaluate(() => { document.querySelector('#doc-thread').scrollTop = 0; });
  await wait(200);
  await page.fill(askBox, 'Slow answer');
  await page.press(askBox, 'Enter');
  await wait(300);
  // Moved by hand mid-answer, as a scrollbar drag or a key would.
  await page.evaluate(() => { document.querySelector('#doc-thread').scrollTop = 0; });
  for (let i = 0; i < 40 && await slowAnswers() < 2; i++) await wait(200);
  await wait(400);
  const stayed = await page.evaluate(() => document.querySelector('#doc-thread').scrollTop);
  check('scrolling the sheet by hand stops it following the answer', (await slowAnswers()) === 2 && stayed < 5, 'scrollTop ' + stayed);

  // A reload cuts off this tab's question: Retry straight away here; another tab sees it in progress until it is stale.
  hangAsk = true;
  await page.fill(askBox, 'Reload mid-answer');
  await page.press(askBox, 'Enter');
  const askStored = await page.waitForFunction(() => __wa.serverItems('task').then(ts => ts.some(t => t.data.asking && t.data.asking.q === 'Reload mid-answer')), null, { timeout: 8000 }).then(() => true, () => false);
  await page.reload();
  hangAsk = false;
  await openSheet();
  const afterReload = JSON.stringify({ askStored, sheet: (await page.textContent('#doc-thread .followups')).slice(-160) });
  await page.waitForSelector('#doc-thread .followup [data-retry-ask]', { timeout: 5000 }).catch(() => {});
  check('a follow-up cut off by a reload of its own tab shows Retry at once',
    /Reload mid-answer/.test(await page.locator('#doc-thread .followups').textContent()) && (await page.locator('#doc-thread .followup [data-retry-ask]').count()) === 1, afterReload);
  const other = await ctx.newPage();
  await other.goto(B + '/reader#study');
  await other.waitForFunction(() => /Reload mid-answer/.test(document.querySelector('#view-study')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
  check('another tab shows that follow-up as in progress, not interrupted',
    /another tab/.test(await other.textContent('#view-study')) && !(await other.locator('.explain-card .followup [data-retry-ask]').count()));
  // Four minutes on, it is interrupted there too (EXPLAIN_STALE_MS is three).
  await other.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 4 * 60 * 1000;
    location.hash = '#';
    location.hash = '#study';
  });
  await other.waitForSelector('.explain-card .followup [data-retry-ask]', { timeout: 10000 }).catch(() => {});
  check('a stale follow-up shows as interrupted in another tab, with Retry', (await other.locator('.explain-card .followup [data-retry-ask]').count()) === 1);
  await other.close();
  await page.bringToFront(); // focus and keyboard go back to the reader's tab
  await page.click('#doc-thread .followup [data-retry-ask]');
  await page.waitForFunction(() => /Answered after the reload/.test(document.querySelector('#doc-thread .followups')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
  check('Retry answers the interrupted follow-up', /Answered after the reload/.test(await page.locator('#doc-thread .followups').textContent()));
  // Wait for the regenerated explanation itself, not just for no card writing.
  const explainsBefore = explainCalls;
  await page.click('#doc-thread [data-act="again"]');
  for (let i = 0; i < 150 && explainCalls === explainsBefore; i++) await wait(100);
  await page.waitForSelector('#doc-thread .explain-card:not(.is-writing)', { timeout: 15000 }).catch(() => {});
  await wait(500);
  check('Explain again keeps the follow-ups', explainCalls > explainsBefore && /Why does it saturate\?/.test(await page.locator('#doc-thread .followups').textContent()), explainCalls - explainsBefore + ' new explain request(s)');
  const sheet = await page.textContent('#doc-thread');
  check('the thread sheet shows the explanation and all its follow-ups in the reader',
    /In plain terms/.test(sheet) && /Why does it saturate\?/.test(sheet) && /Answered after the reload/.test(sheet)
      && (await page.locator('.anno-mark.anno-open').count()) > 0 && (await page.locator('#dialog[open]').count()) === 0, sheet.slice(0, 200));
  // A store change elsewhere (a pen stroke) leaves the sheet where it was: scroll, the composer and what is typed in it.
  await page.click('.tool[data-tool="pen"]');
  await page.focus('#doc-thread .thread-composer input');
  await page.keyboard.type('half a question');
  const sheetBefore = await page.evaluate(() => {
    document.activeElement.dataset.probe = '1';
    // A short sheet, so the thread scrolls.
    document.querySelector('.doc-split').style.setProperty('--nb-size-v', '0.2');
    const pane = document.querySelector('#doc-thread');
    pane.scrollTop = 120;
    return { top: pane.scrollTop };
  });
  const strokesBefore = (await page.evaluate(() => __wa.serverItems('ink'))).reduce((n, it) => n + (it.deleted ? 0 : it.data.strokes.length), 0);
  await page.evaluate(() => __wa.penOnPage(1, 0.2, 0.6, 0.93));
  for (let i = 0; i < 20; i++) {
    const n = (await page.evaluate(() => __wa.serverItems('ink'))).reduce((m, it) => m + (it.deleted ? 0 : it.data.strokes.length), 0);
    if (n > strokesBefore) break;
    await wait(300);
  }
  await wait(300);
  const sheetAfter = await page.evaluate(() => ({
    top: document.querySelector('#doc-thread').scrollTop,
    sameBox: document.activeElement?.dataset.probe === '1',
    typed: document.querySelector('#doc-thread .thread-composer input').value,
  }));
  check('a store change keeps the sheet scrolled, the composer focused and its text',
    sheetBefore.top > 0 && sheetAfter.top === sheetBefore.top && sheetAfter.sameBox && sheetAfter.typed === 'half a question', JSON.stringify({ before: sheetBefore.top, ...sheetAfter }));
  await page.fill('#doc-thread .thread-composer input', '');
  await page.click('.tool[data-tool="select"]');
  hangExplain = true;
  await page.click('#doc-thread [data-act="again"]');
  const live = await page.waitForSelector('#doc-thread .explain-body[data-live]', { timeout: 3000 }).then(() => true, () => false);
  check('Explain again streams into the open sheet', live);
  await page.click('#doc-thread [data-act="stop"]');
  await page.waitForSelector('#doc-thread .explain-card:not(.is-writing)', { timeout: 5000 }).catch(() => {});
  hangExplain = false;
  await page.keyboard.press('Escape');
  check('Escape closes the sheet and gives the page back', await page.locator('#doc-thread.hidden').count() === 1 && await page.locator('#split-handle.hidden').count() === 1);
  // The sheet puts the notebook aside, and it comes back when the sheet closes.
  await page.click('#toggle-notebook');
  await page.waitForSelector('#doc-notebook:not(.hidden)');
  await page.click('.anno-chip');
  await page.waitForSelector('#doc-thread:not(.hidden)');
  const aside = await page.locator('#doc-notebook.hidden').count() === 1;
  await page.click('#doc-thread .thread-close');
  await page.waitForSelector('#doc-notebook:not(.hidden)', { timeout: 3000 }).catch(() => {});
  check('the notebook steps aside for the sheet and comes back, still switched on',
    aside && await page.locator('#doc-notebook:not(.hidden)').count() === 1 && await page.evaluate(() => localStorage.getItem('reader.notebook')) === '1');
  await page.click('#toggle-notebook');
  await page.evaluate(() => { location.hash = '#study'; });
  await page.waitForSelector('.explain-card');

  const docId = (await page.evaluate(() => __wa.serverItems('doc')))[0].id;

  // New note + reload leaves nothing
  const openSidebar = async () => {
    if (await page.evaluate(() => document.body.classList.contains('sidebar-closed'))) await page.click('#sidebar-toggle');
  };
  // Clicks New note and waits until the new, empty editor is on screen.
  const newNote = async () => {
    await openSidebar();
    const before = await page.evaluate(() => location.hash);
    await page.click('#new-note');
    await page.waitForFunction(h => location.hash !== h && location.hash.startsWith('#note=')
      && document.querySelector('#note-root .note-title')?.value === '', before);
  };
  await newNote();
  await page.waitForSelector('#note-root .note-title');
  await page.reload();
  await wait(2500);
  const untitledOnServer = (await page.evaluate(() => __wa.serverItems('note'))).filter(n => !n.deleted && !n.data.title && !n.data.notebookFor).length;
  const untitled = await page.locator('#note-list .side-item-title:text-is("Untitled")').count();
  check('abandoned new note leaves nothing', untitledOnServer === 0 && untitled === 0, `server ${untitledOnServer}, list ${untitled}`);
  // ...but typing creates it
  await newNote();
  await page.fill('#note-root .note-title', 'Kept note');
  await wait(1500);
  let kept = false;
  for (let i = 0; i < 16 && !kept; i++) {
    await wait(500);
    kept = (await page.evaluate(() => __wa.serverItems('note'))).some(n => n.data.title === 'Kept note');
  }
  check('typed new note is saved', kept);

  // an edit followed by an immediate reload survives
  await newNote();
  await page.fill('#note-root .note-title', 'Quick reload');
  await page.waitForTimeout(150);
  await page.reload();
  await page.waitForSelector('#note-root .note-title, .pdf-page, .drop-zone');
  await wait(800);
  let quick = false;
  for (let i = 0; i < 16 && !quick; i++) {
    await wait(500);
    quick = (await page.evaluate(() => __wa.serverItems('note'))).some(n => n.data.title === 'Quick reload');
  }
  const shown = await page.inputValue('#note-root .note-title', { timeout: 2000 }).catch(e => 'no editor: ' + e.message.split('\n')[0]);
  check('edit survives an immediate reload', quick && shown === 'Quick reload', `server ${quick}, editor "${shown}", hash ${await page.evaluate(() => location.hash)}`);

  // reloading an abandoned new note resumes the last paper
  await newNote();
  await page.waitForSelector('#note-root .note-title');
  await page.reload();
  await wait(1500);
  check('reload on an abandoned note resumes the last item', !(await page.isVisible('.drop-zone')), await page.evaluate(() => location.hash));

  // untitled note shows its first line
  await newNote();
  await page.click('#note-root .md-view');
  await page.keyboard.type('Ask about learned temperature');
  await page.click('#note-root .note-title');
  await wait(1500);
  check('untitled note listed by its first line', (await page.locator('#note-list .side-item-title').allTextContents()).includes('Ask about learned temperature'));

  // review continues; B2 labels match the saved schedule
  await page.goto(B + '/reader#study');
  await page.click('#start-review');
  await page.click('#reveal');
  const label = await page.textContent('[data-grade="1"] small');
  const cardId = await page.evaluate(async () => {
    const cards = await __wa.serverItems('card');
    return cards.sort((a, b) => a.data.srs.due - b.data.srs.due)[0].id;
  });
  await page.click('[data-grade="1"]');
  await wait(2500);
  const due = await page.evaluate(async id => (await __wa.serverItems('card')).find(c => c.id === id).data.srs.due, cardId);
  const mins = Math.round((due - Date.now()) / 60000);
  const labelMins = label.endsWith('m') ? +label.slice(0, -1) : label.endsWith('h') ? +label.slice(0, -1) * 60 : +label.slice(0, -1) * 1440;
  check('review label matches the saved interval', Math.abs(mins - labelMins) <= Math.max(1, labelMins * 0.1), `label ${label}, saved ${mins} min`);
  if (await page.isVisible('#reveal')) {
    await page.click('#reveal');
    await page.click('[data-grade="0"]');
  }
  await page.waitForSelector('.review-next');
  check('done screen says when cards come back', /due again|came due/.test(await page.textContent('.review-next')), await page.textContent('.review-next'));

  // Contents for a PDF without an outline: detected headings
  await page.goto(B + '/reader');
  await page.setInputFiles('#file-input', FIXTURE_PLAIN);
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  await page.click('#toggle-contents');
  await page.waitForSelector('#panel .toc li');
  const detected = await page.locator('#panel .toc-title').allTextContents();
  check('contents detects headings without an outline',
    (await page.textContent('#panel .toc-note')).includes('detected') && detected.some(t => t.includes('Variance of a dot product')) && detected.some(t => t.includes('References')),
    detected.join(' | '));
  await page.click('#panel .panel-close');

  // Undo/redo, eraser on highlights, clear page, pen sizes, pinch zoom
  await page.goto(B + '/reader#doc=' + docId);
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  await page.fill('#page-input', '1');
  await page.dispatchEvent('#page-input', 'change');
  await wait(600);
  // Strokes on page 1 on the server; waits until it equals `expect` if given.
  const inkOnPage1 = async expect => {
    let n = -1;
    for (let i = 0; i < 25; i++) {
      n = await page.evaluate(async () => {
        const it = (await __wa.serverItems('ink')).find(x => x.data.page === 1 && !x.deleted);
        return it ? it.data.strokes.length : 0;
      });
      if (expect === undefined || n === expect) return n;
      await wait(400);
    }
    return n;
  };
  await page.click('.tool[data-tool="pen"]');
  await wait(2500);
  const base = await inkOnPage1();
  await page.evaluate(() => __wa.penOnPage(1, 0.2, 0.6, 0.62));
  const afterDraw = await inkOnPage1(base + 1);
  await page.click('[data-history="undo"] >> nth=0');
  const afterUndo = await inkOnPage1(base);
  await page.keyboard.press('Meta+Shift+z');
  const afterRedo = await inkOnPage1(base + 1);
  check('undo and redo a pen stroke (button and keyboard)', afterDraw === base + 1 && afterUndo === base && afterRedo === base + 1, `${base} -> ${afterDraw} -> ${afterUndo} -> ${afterRedo}`);

  // Pen size
  await page.click('#color-group .swatch.active');
  await page.click('#color-group .size-thick');
  await page.evaluate(() => __wa.penOnPage(1, 0.2, 0.6, 0.68));
  await page.click('#color-group .swatch.active');
  await page.click('#color-group .size-fine');
  await page.evaluate(() => __wa.penOnPage(1, 0.2, 0.6, 0.72));
  await inkOnPage1(base + 3);
  const widths = await page.evaluate(async () => {
    const it = (await __wa.serverItems('ink')).find(x => x.data.page === 1);
    return it.data.strokes.slice(-2).map(s => s.width);
  });
  check('pen size changes stroke width', widths.length === 2 && widths[0] > widths[1] * 2, widths.join(' vs '));
  await page.click('#color-group .swatch.active');
  await page.click('#color-group .size-medium');

  // Clear page, then undo it
  await page.click('.tool[data-tool="eraser"]');
  check('clear page shows with the eraser', await page.isVisible('#clear-page'));
  await page.click('#clear-page');
  const cleared = await inkOnPage1(0);
  await page.click('[data-history="undo"] >> nth=0');
  const restored = await inkOnPage1(base + 3);
  check('clear page, then undo restores the ink', cleared === 0 && restored === base + 3, `${cleared} -> ${restored}`);

  // A plain highlight: undo removes it, redo brings it back, the eraser erases it
  await page.click('.tool[data-tool="select"]');
  await page.evaluate(() => __wa.selectText(1, 'An attention layer maps'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  const marksNow = async () => { await wait(300); return page.locator('.pdf-page[data-page="1"] .anno-highlight').count(); };
  const m0 = await marksNow();
  await clickAction(page, 'Highlight');
  const m1 = await marksNow();
  await page.click('[data-history="undo"] >> nth=0');
  const m2 = await marksNow();
  await page.click('[data-history="redo"] >> nth=0');
  const m3 = await marksNow();
  check('undo and redo a highlight', m1 === m0 + 1 && m2 === m0 && m3 === m0 + 1, `${m0} -> ${m1} -> ${m2} -> ${m3}`);
  await page.click('.tool[data-tool="eraser"]');
  const hl = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.pdf-page[data-page="1"] .anno-highlight')].pop();
    const r = el.getBoundingClientRect();
    const p = el.closest('.pdf-page').getBoundingClientRect();
    return { x0: (r.left - p.left + 4) / p.width, x1: (r.right - p.left - 4) / p.width, y: (r.top + r.height / 2 - p.top) / p.height };
  });
  await page.evaluate(h => __wa.penOnPage(1, h.x0, h.x1, h.y), hl);
  const m4 = await marksNow();
  check('eraser erases a plain highlight', m4 === m0, `${m3} -> ${m4}`);
  await page.click('.tool[data-tool="select"]');

  // Pinch zoom (trackpad pinch arrives as ctrl+wheel) zooms the page only
  const w0z = await page.evaluate(() => document.querySelector('.pdf-page').getBoundingClientRect().width);
  const box = await page.locator('#pdf-scroll').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 300);
  await page.keyboard.down('Control');
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up('Control');
  await wait(900);
  const w1z = await page.evaluate(() => document.querySelector('.pdf-page').getBoundingClientRect().width);
  const tbw = await page.evaluate(() => document.querySelector('.doc-toolbar').getBoundingClientRect().width);
  await wait(1200);
  const sharpness = await page.evaluate(() => {
    const p = [...document.querySelectorAll('.pdf-page')].find(el => {
      const r = el.getBoundingClientRect();
      return r.bottom > 100 && r.top < innerHeight;
    });
    const base = p.querySelector('.pdf-canvas');
    const d = p.querySelector('.pdf-detail');
    return {
      base: base.width / p.clientWidth,
      detail: d ? d.width / d.getBoundingClientRect().width : 0,
    };
  });
  check('high zoom renders the visible area at full resolution', sharpness.base < 1.8 && sharpness.detail >= 1.8,
    `page canvas ${sharpness.base.toFixed(2)}x, detail ${sharpness.detail.toFixed(2)}x`);
  check('pinch zoom enlarges the page, not the interface', w1z > w0z * 1.3 && Math.abs(tbw - 834) < 2, `${Math.round(w0z)} -> ${Math.round(w1z)}, toolbar ${Math.round(tbw)}`);
  await fitZoom().catch(() => {});

  // Rename and remove a paper (the outline-less copy, not the main one)
  await page.goto(B + '/reader');
  const plainId = (await page.evaluate(() => __wa.serverItems('doc'))).map(d => d.id).find(id => id !== docId);
  const row = () => page.locator(`#doc-list .side-row:has(a[href="#doc=${plainId}"])`);
  await page.waitForFunction(() => document.querySelector('#sync-status').dataset.state === 'synced');
  const library = async () => {
    if (await page.evaluate(() => document.body.classList.contains('sidebar-closed'))) await page.click('#sidebar-toggle');
  };
  await library();
  await row().locator('.side-more').click();
  await page.fill('dialog [name=title]', 'Renamed paper');
  await page.click('dialog button[value="ok"]');
  await wait(500);
  check('rename a paper', (await row().locator('.side-item-title').textContent()) === 'Renamed paper');
  await library();
  await row().locator('.side-more').click();
  await page.click('dialog button[value="remove"]');
  await wait(1500);
  let gone = false;
  for (let i = 0; i < 16 && !gone; i++) {
    await wait(500);
    gone = (await page.evaluate(() => __wa.serverItems('doc'))).some(d => d.id === plainId && d.data.trashedAt);
  }
  check('remove a paper (to Recently deleted)', (await row().count()) === 0 && gone);

  // Find in paper (Contents panel), highlighted on the page
  await page.click(`#doc-list a[href="#doc=${docId}"]`).catch(() => {});
  await page.goto(B + '/reader#doc=' + docId + '&p=1');
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  if (!(await page.evaluate(() => document.querySelector('#toggle-contents').classList.contains('active')))) await page.click('#toggle-contents');
  await page.fill('#panel .find-box', 'Glorot');
  await page.waitForSelector('#panel .find-hit-item');
  const findHits = await page.locator('#panel .find-hit-item').count();
  await page.locator('#panel .find-hit-item').first().click();
  await page.waitForSelector('.pdf-page[data-page="3"] .textLayer span.find-hit', { timeout: 8000 }).catch(() => {});
  check('find in paper jumps to and highlights the match', findHits === 1 && (await page.inputValue('#page-input')) === '3'
    && (await page.locator('.pdf-page[data-page="3"] .textLayer span.find-hit').count()) > 0, `${findHits} hit(s), page ${await page.inputValue('#page-input')}`);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+f');
  // The shortcut focuses and selects the box on a timer; typing before that loses the first letter.
  await page.waitForFunction(() => document.activeElement?.classList.contains('find-box'), null, { timeout: 5000 }).catch(() => {});
  await wait(100);
  await page.keyboard.type('variance');
  await page.waitForFunction(() => /variance/i.test(document.querySelector('#panel .find-results mark')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  check('Cmd+F selects the previous query so typing replaces it', (await page.inputValue('#panel .find-box')) === 'variance',
    await page.evaluate(() => JSON.stringify({ box: document.querySelector('#panel .find-box')?.value, active: document.activeElement?.className || document.activeElement?.tagName, panel: !document.querySelector('#panel').classList.contains('hidden'), thread: !document.querySelector('#doc-thread').classList.contains('hidden') })));
  const snip = await page.locator('#panel .find-snippet').first().textContent();
  check('find snippets keep the spaces around the match', /\s(the )?variance\s/.test(snip), JSON.stringify(snip));
  await page.click('#panel .panel-close').catch(() => {});

  // Library search finds the paper's own text
  await library();
  await page.fill('#search', 'numeric check');
  await page.waitForSelector('#search-results .search-section', { timeout: 8000 }).catch(() => {});
  const textHits = await page.locator('#search-results a[href*="&q="]').allTextContents();
  check('library search finds text inside papers', textHits.some(t => t.startsWith('p. 3')), textHits.join(' | '));
  await page.fill('#search', '');

  // Renaming a paper rewrites [[links]] to it
  await page.evaluate(() => { location.hash = ''; });
  await newNote();
  await page.fill('#note-root .note-title', 'Rename probe');
  await page.click('#note-root .md-view');
  await page.keyboard.type('See [[Scaled Dot-Product Attention: A Short Derivation|the paper]] and [[Scaled Dot-Product Attention: A Short Derivation]].');
  await page.click('#note-root .note-title');
  await wait(1200);
  await library();
  await page.locator(`#doc-list .side-row:has(a[href="#doc=${docId}"]) .side-more`).click();
  await page.fill('dialog [name=title]', 'Attention note');
  await page.click('dialog button[value="ok"]');
  await wait(1500);
  const noteText = n => (n ? n.data.blocks.map(b => b.text || '').join(' ') : '');
  let probe = null;
  for (let i = 0; i < 24; i++) {
    probe = (await page.evaluate(() => __wa.serverItems('note'))).find(n => n.data.title === 'Rename probe');
    if (probe && noteText(probe).includes('[[Attention note')) break;
    await wait(500);
  }
  const probeText = noteText(probe);
  const nbTitle = (await page.evaluate(() => __wa.serverItems('note'))).find(n => n.data.notebookFor)?.data.title;
  check('renaming a paper renames its notebook', nbTitle === 'Notes: Attention note', nbTitle);
  check('renaming a paper updates links to it', probeText.includes('[[Attention note|the paper]]') && probeText.includes('[[Attention note]]'), probeText);
  // ...and the rename undoes as one step (title and links)
  await library();
  await page.click(`#note-list a[href="#note=${probe.id}"]`);
  await page.waitForSelector('#note-root .note-title');
  await page.click('[data-history="undo"] >> nth=1');
  let undone = '';
  for (let i = 0; i < 24; i++) {
    await wait(500);
    undone = noteText((await page.evaluate(() => __wa.serverItems('note'))).find(n => n.id === probe.id));
    if (undone.includes('[[Scaled Dot-Product Attention: A Short Derivation|the paper]]')) break;
  }
  check('undo restores the paper title and its links', undone.includes('[[Scaled Dot-Product Attention: A Short Derivation|the paper]]'), undone);

  // A card draft that arrives after the user typed does not overwrite it
  await page.goto(B + '/reader#doc=' + docId + '&p=1');
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  slowDraft = true;
  await page.click('.tool[data-tool="select"]');
  await page.evaluate(() => __wa.selectText(1, 'The factor 1/sqrt(d_k) is the subject'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Card');
  await page.waitForSelector('dialog[open] .card-form');
  await page.fill('dialog [name=front]', 'MY OWN QUESTION');
  await wait(3500);
  const frontNow = await page.inputValue('dialog [name=front]');
  const offered = await page.locator('dialog .dialog-status button').count();
  check('card draft does not overwrite typed text', frontNow === 'MY OWN QUESTION' && offered === 1, `front "${frontNow}", offer buttons ${offered}`);
  slowDraft = false;
  await page.click('dialog button[value="cancel"]');

  check('explanations stream (SSE) and are saved', streamed > 0, streamed + ' streamed request(s)');

  // Find steps through matches with Enter and shows "i of n"
  await page.goto(B + '/reader#doc=' + docId + '&p=1');
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  if (!(await page.evaluate(() => document.querySelector('#toggle-contents').classList.contains('active')))) await page.click('#toggle-contents');
  await page.fill('#panel .find-box', 'variance');
  await page.waitForFunction(() => /^1 of \d+/.test(document.querySelector('#panel .find-count')?.textContent || ''));
  await page.focus('#panel .find-box');
  // Typing already shows match 1; Enter goes on, Shift+Enter back.
  await page.keyboard.press('Enter');
  const counter = await page.textContent('#panel .find-count');
  await page.keyboard.press('Shift+Enter');
  const counterBack = await page.textContent('#panel .find-count');
  check('Enter and Shift+Enter step through matches', /^2 of \d+/.test(counter) && /^1 of \d+/.test(counterBack) && await page.isVisible('#panel'), `${counter} -> ${counterBack}`);
  await page.fill('#panel .find-box', '');
  await page.click('#panel .panel-close');

  // Tapping a mark keeps the Marks panel open and finds its row
  await page.click('.tool[data-tool="select"]');
  await page.click('#toggle-panel');
  await page.waitForSelector('#panel .mark');
  const tapPt = await page.evaluate(() => {
    const el = document.querySelector('.pdf-page[data-page="1"] .anno-highlight');
    const r = el.getBoundingClientRect();
    return { x: r.left + 6, y: r.top + r.height / 2 };
  });
  await page.mouse.click(tapPt.x, tapPt.y);
  await wait(400);
  check('tapping a mark keeps the Marks panel open on its row', await page.isVisible('#panel') && (await page.locator('#panel .mark.current').count()) === 1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // Search hit on an explanation opens it in Study
  await library();
  await page.fill('#search', 'In plain terms');
  await page.waitForSelector('#search-results a[href*="#study&t="]');
  await page.locator('#search-results a[href*="#study&t="]').first().click();
  await page.waitForSelector('#view-study [data-task].flash', { timeout: 4000 }).catch(() => {});
  check('explanation search hit opens it in Study', (await page.evaluate(() => location.hash)).startsWith('#study&t=') && (await page.locator('#view-study [data-task].flash').count()) === 1);
  // The library closed with the tap (portrait); clear the query directly.
  await page.evaluate(() => {
    const box = document.querySelector('#search');
    box.value = '';
    box.dispatchEvent(new Event('input'));
  });

  // Resize the notebook with the handle
  await page.goto(B + '/reader#doc=' + docId);
  await page.waitForSelector('.pdf-page .textLayer span');
  if (!(await page.evaluate(() => document.querySelector('#toggle-notebook').classList.contains('active')))) await page.click('#toggle-notebook');
  await page.waitForSelector('#split-handle:not(.hidden)');
  const h0 = await page.evaluate(() => document.querySelector('#doc-notebook').getBoundingClientRect().height);
  const hb = await page.locator('#split-handle').boundingBox();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2, hb.y - 200, { steps: 8 });
  await page.mouse.up();
  await wait(300);
  const h1 = await page.evaluate(() => document.querySelector('#doc-notebook').getBoundingClientRect().height);
  await page.reload();
  await page.waitForSelector('#doc-notebook:not(.hidden)');
  await wait(500);
  const h2 = await page.evaluate(() => document.querySelector('#doc-notebook').getBoundingClientRect().height);
  check('notebook resizes with the handle and keeps its size', h1 > h0 + 150 && Math.abs(h2 - h1) < 4, `${Math.round(h0)} -> ${Math.round(h1)} -> ${Math.round(h2)}`);
  await page.click('#toggle-notebook');

  // Recently deleted: remove, restore, delete for good
  await page.goto(B + '/reader');
  await page.setInputFiles('#file-input', FIXTURE_PLAIN);
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  let plain2Id;
  for (let i = 0; i < 16 && !plain2Id; i++) {
    await wait(500);
    plain2Id = (await page.evaluate(() => __wa.serverItems('doc'))).find(d => !d.deleted && d.id !== docId)?.id;
  }
  const prow = () => page.locator(`#doc-list .side-row:has(a[href="#doc=${plain2Id}"])`);
  await library();
  await prow().locator('.side-more').click();
  await page.click('dialog button[value="remove"]');
  await wait(600);
  await library();
  const inTrash = await page.locator(`#trash li[data-doc="${plain2Id}"]`).count();
  const inList = await prow().count();
  await page.click('#trash summary');
  await page.click('#trash [data-act="restore"]');
  await wait(600);
  check('Restore opens the paper', (await page.evaluate(() => location.hash)) === '#doc=' + plain2Id, await page.evaluate(() => location.hash));
  await library();
  const restoredRow = await prow().count();
  check('removed papers go to Recently deleted and can be restored', inTrash === 1 && inList === 0 && restoredRow === 1, `trash ${inTrash}, list ${inList}, restored ${restoredRow}`);
  await prow().locator('.side-more').click();
  await page.click('dialog button[value="remove"]');
  await wait(600);
  await library();
  if (!(await page.evaluate(() => document.querySelector('#trash').open))) await page.click('#trash summary');
  await page.click('#trash [data-act="purge"]');
  let purged = false;
  for (let i = 0; i < 16 && !purged; i++) {
    await wait(500);
    purged = (await page.evaluate(() => __wa.serverItems('doc'))).some(d => d.id === plain2Id && d.deleted);
  }
  check('Delete now removes a paper for good', purged && !(await page.isVisible('#trash')));

  // Lasso: select a stroke, move it, undo, then delete it
  await page.evaluate(id => { location.hash = '#doc=' + id + '&p=1'; }, docId);
  await page.waitForSelector('#view-doc:not(.hidden) .pdf-page[data-page="1"] .textLayer span');
  await page.click('.tool[data-tool="pen"]');
  await page.evaluate(() => __wa.penOnPage(1, 0.3, 0.5, 0.86));
  await wait(400);
  await page.click('.tool[data-tool="lasso"]');
  await page.evaluate(() => {
    // A loop around the stroke at y = 0.86.
    const pts = [[0.26, 0.83], [0.55, 0.83], [0.55, 0.89], [0.26, 0.89], [0.26, 0.83]];
    window.__wa._loop = pts;
  });
  await page.evaluate(() => {
    const page = document.querySelector('.pdf-page[data-page="1"]').getBoundingClientRect();
    const pts = [];
    const loop = window.__wa._loop;
    for (let i = 0; i < loop.length - 1; i++) for (let t = 0; t < 8; t++) {
      const [ax, ay] = loop[i], [bx, by] = loop[i + 1];
      pts.push([page.left + (ax + (bx - ax) * t / 8) * page.width, page.top + (ay + (by - ay) * t / 8) * page.height]);
    }
    let id = 7000;
    const fire = (type, [x, y]) => document.elementFromPoint(x, y).dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: id, pointerType: 'pen', clientX: x, clientY: y, pressure: 0.5, buttons: type === 'pointerup' ? 0 : 1 }));
    fire('pointerdown', pts[0]);
    pts.slice(1).forEach(p => fire('pointermove', p));
    fire('pointerup', pts[pts.length - 1]);
  });
  await wait(300);
  const selected = await page.locator('.pdf-page[data-page="1"] .ink-sel-bar').count();
  // Drag inside the box down by 5% of the page.
  await page.evaluate(() => __wa.dragOnPage(1, 0.4, 0.86, 0.4, 0.91));
  await wait(2500);
  const ysMoved = await page.evaluate(async () => (await __wa.serverItems('ink')).find(x => x.data.page === 1).data.strokes.map(s => +s.points[1].toFixed(2)));
  check('lasso selects and moves ink', selected === 1 && ysMoved.some(y => y >= 0.9), `selection ${selected}, start ys ${ysMoved.join(',')}`);
  // Duplicate and recolor the selection
  const strokesNow = async () => page.evaluate(async () => (await __wa.serverItems('ink')).find(x => x.data.page === 1).data.strokes);
  const before = (await strokesNow()).length;
  await page.click('.pdf-page[data-page="1"] .ink-sel-bar button:text-is("Duplicate")');
  await page.click('.pdf-page[data-page="1"] .ink-sel-color >> nth=2');
  await wait(2500);
  const after = await strokesNow();
  check('lasso duplicates and recolors', after.length === before + 1 && after.some(s => s.color === '#dc2626'), `${before} -> ${after.length}, colors ${[...new Set(after.map(s => s.color))].join(',')}`);
  check('lasso shows a resize handle', (await page.locator('.pdf-page[data-page="1"] .ink-handle').count()) === 1);
  for (let i = 0; i < 3; i++) {
    await page.click('[data-history="undo"]:not([disabled]) >> nth=0');
    await wait(700);
  }
  await wait(2000);
  const ysBack = await page.evaluate(async () => (await __wa.serverItems('ink')).find(x => x.data.page === 1).data.strokes.map(s => +s.points[1].toFixed(2)));
  check('undo puts lassoed ink back', ysBack.some(y => Math.abs(y - 0.86) < 0.02) && !ysBack.some(y => y >= 0.9), ysBack.join(','));
  await page.click('.tool[data-tool="select"]');

  // Bookmarks and page thumbnails
  if (!(await page.evaluate(() => document.querySelector('#toggle-contents').classList.contains('active')))) await page.click('#toggle-contents');
  await page.click('#panel .bookmark-toggle');
  await wait(300);
  await page.click('#panel [data-tab="pages"]');
  await page.waitForSelector('#panel .thumb');
  await wait(1200);
  const thumbs = await page.evaluate(() => [...document.querySelectorAll('#panel .thumb canvas')].map(c => c.width));
  const marked = await page.locator('#panel .thumb.bookmarked').count();
  check('page thumbnails render, bookmarked page marked', thumbs.length === 3 && thumbs.every(w => w > 50) && marked === 1, `${thumbs.join(',')} / ${marked}`);
  await page.click('#panel [data-tab="bookmarks"]');
  check('bookmarks tab lists the page', (await page.locator('#panel .bookmarks .toc-item').count()) === 1);
  await page.click('#panel [data-tab="sections"]');
  await page.click('#panel .panel-close');

  // Export the annotated PDF
  await page.evaluate(() => { navigator.canShare = undefined; });
  const dl = page.waitForEvent('download', { timeout: 20000 });
  await library();
  await page.locator(`#doc-list .side-row:has(a[href="#doc=${docId}"]) .side-more`).click();
  await page.click('dialog [data-export]');
  const download = await dl;
  if (await page.evaluate(() => document.querySelector('#dialog').open)) await page.click('dialog button[value="cancel"]');
  await download.saveAs(`${OUT}/annotated.pdf`);
  const path = `${OUT}/annotated.pdf`;
  const { readFileSync: rf, statSync } = await import('node:fs');
  const head = rf(path).subarray(0, 5).toString();
  const exportedSize = statSync(path).size;
  const originalSize = statSync(FIXTURE).size;
  check('export annotated PDF', head === '%PDF-' && exportedSize > originalSize && download.suggestedFilename().endsWith('(annotated).pdf'), `${download.suggestedFilename()}, ${originalSize} -> ${exportedSize} bytes`);

  // A Study link to a paper in Recently deleted keeps you in Study and offers Restore
  await page.goto(B + '/reader');
  await page.setInputFiles('#file-input', FIXTURE_PLAIN);
  await page.waitForSelector('.pdf-page[data-page="1"] .textLayer span');
  const plainIdForTrash = await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('doc'));
  await library();
  await page.locator(`#doc-list .side-row:has(a[href="#doc=${plainIdForTrash}"]) .side-more`).click();
  await page.click('dialog button[value="remove"]');
  await wait(500);
  await page.goto(B + '/reader#study');
  await page.waitForSelector('.study');
  await page.evaluate(id => { location.hash = '#doc=' + id; }, plainIdForTrash);
  await wait(500);
  check('link to a trashed paper stays put and offers Restore', (await page.evaluate(() => location.hash)) === '#study' && (await page.locator('#toast .toast-action').textContent()) === 'Restore');

  // A [[link]] to a paper in Recently deleted offers Restore, never a stray note
  // (restore the binned copy, give it a unique title, bin it again)
  await library();
  if (!(await page.evaluate(() => document.querySelector('#trash').open))) await page.click('#trash summary');
  await page.click(`#trash li[data-doc="${plainIdForTrash}"] [data-act="restore"]`);
  await wait(500);
  await library();
  await page.locator(`#doc-list .side-row:has(a[href="#doc=${plainIdForTrash}"]) .side-more`).click();
  await page.fill('dialog [name=title]', 'Binned paper');
  await page.click('dialog button[value="ok"]');
  await wait(400);
  await library();
  await page.locator(`#doc-list .side-row:has(a[href="#doc=${plainIdForTrash}"]) .side-more`).click();
  await page.click('dialog button[value="remove"]');
  await wait(500);
  await newNote();
  await page.fill('#note-root .note-title', 'Links to binned');
  await page.click('#note-root .md-view');
  const plainTitle = 'Binned paper';
  await page.keyboard.type(`[[${plainTitle}]]`);
  await page.click('#note-root .note-title');
  await wait(600);
  await page.click('#note-root a.wl-trashed');
  await wait(400);
  const notesNamed = (await page.evaluate(t => __wa.serverItems('note').then(ns => ns.filter(n => !n.deleted && n.data.title === t).length), plainTitle));
  check('link to a binned paper offers Restore and makes no note', (await page.locator('#toast .toast-action').textContent()) === 'Restore' && notesNamed === 0);

  // The sidebar Study badge leaves out binned papers like Study does
  const badge = await page.textContent('#study-counts');
  await page.goto(B + '/reader#study');
  await page.waitForSelector('.study');
  const dueNow = (await page.textContent('.cards-line')).match(/(\d+) due now/)[1];
  check('Study badge matches Study', (badge.match(/(\d+) due/) || [0, '0'])[1] === dueNow, `badge "${badge}", study ${dueNow} due`);

  // Escape closes the pen menu; Fit shows the zoom level
  await page.goto(B + '/reader#doc=' + docId);
  await page.waitForSelector('.pdf-page .textLayer span');
  await page.click('#color-group .swatch.active');
  await page.keyboard.press('Escape');
  check('Escape closes the pen menu', !(await page.isVisible('#color-group .swatch-menu')));
  const box2 = await page.locator('#pdf-scroll').boundingBox();
  await page.mouse.move(box2.x + box2.width / 2, box2.y + 300);
  await page.keyboard.down('Control');
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up('Control');
  await wait(800);
  const zl = await page.textContent('#zoom-fit');
  check('Fit shows the zoom level when zoomed', /^\d+%$/.test(zl), zl);
  await fitZoom();

  // Typed LaTeX when handwriting cannot be read
  await page.click('#toggle-notebook');
  await page.waitForSelector('#doc-notebook .note-add');
  await page.click('#doc-notebook [data-add="ink"]');
  await page.locator('#doc-notebook [data-ink="edit"]').last().click();
  await page.locator('#doc-notebook .latex-editor textarea').last().fill('x^2 - 1 = 0\n(x-1)(x+1) = 0');
  await page.locator('#doc-notebook [data-ed="save"]').last().click();
  check('LaTeX lines can be typed for a pad', (await page.locator('#doc-notebook .ink-latex').last().locator('.latex-line').count()) === 2);
  await page.click('#toggle-notebook');

  // Pinch zoom keeps the point under the fingers in place
  await page.goto(B + '/reader#doc=' + docId + '&p=2');
  await page.waitForSelector('.pdf-page[data-page="2"] .textLayer span');
  await fitZoom();
  await wait(600);
  const anchorPt = await page.evaluate(() => {
    const span = [...document.querySelectorAll('.pdf-page[data-page="2"] .textLayer span')].find(s => s.textContent.includes('restores unit variance'));
    const r = span.getBoundingClientRect();
    return { x: r.left + 10, y: r.top + r.height / 2 };
  });
  await page.mouse.move(anchorPt.x, anchorPt.y);
  await page.keyboard.down('Control');
  for (let i = 0; i < 2; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up('Control');
  await wait(1200);
  const anchorAfter = await page.evaluate(() => {
    const span = [...document.querySelectorAll('.pdf-page[data-page="2"] .textLayer span')].find(s => s.textContent.includes('restores unit variance'));
    const r = span.getBoundingClientRect();
    return { x: r.left, y: r.top + r.height / 2 };
  });
  const drift = Math.hypot(anchorAfter.y - anchorPt.y, 0);
  check('pinch zoom stays anchored at the pinch point', drift < 40 && anchorAfter.y > 0, `moved ${Math.round(drift)} px vertically`);
  await fitZoom();

  // Pen and highlighter keep separate sizes
  await page.click('.tool[data-tool="highlighter"]');
  await page.click('#color-group .swatch.active');
  await page.click('#color-group .size-fine');
  await page.click('.tool[data-tool="pen"]');
  const penLabel = await page.getAttribute('#color-group .swatch.active', 'data-size');
  check('pen and highlighter keep their own sizes', penLabel === 'medium', 'pen size ' + penLabel);

  // Recolor an existing highlight from its actions
  await page.click('.tool[data-tool="select"]');
  await page.evaluate(() => __wa.selectText(2, 'so by independence'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Highlight');
  await wait(400);
  const hlPt = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.pdf-page[data-page="2"] .anno-highlight')].pop();
    const r = el.getBoundingClientRect();
    return { x: r.left + 6, y: r.top + r.height / 2, id: el.dataset.anno };
  });
  await page.mouse.click(hlPt.x, hlPt.y);
  await page.waitForSelector('#action-bar:not(.hidden) .swatch');
  await page.click('#action-bar .swatch >> nth=2');
  await wait(400);
  const newColor = await page.evaluate(id => document.querySelector(`.anno-highlight[data-anno="${id}"]`)?.style.getPropertyValue('--anno-color'), hlPt.id);
  check('an existing highlight can change color', newColor === '#f9a8d4', newColor);

  // A region without LaTeX shows its picture in the Marks panel
  await page.click('.tool[data-tool="region"]');
  await page.evaluate(() => __wa.dragOnPage(2, 0.12, 0.44, 0.9, 0.5));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Comment');
  await page.fill('dialog textarea', 'Which equation is this?');
  await page.click('dialog button[value="ok"]');
  await page.click('.tool[data-tool="select"]');
  await page.click('#toggle-panel');
  await page.waitForSelector('#panel .mark');
  await page.waitForSelector('#panel .mark-region', { timeout: 8000 }).catch(() => {});
  check('a region without LaTeX shows its picture in Marks', (await page.locator('#panel .mark-region').count()) >= 1);
  await page.click('#panel .panel-close');

  // One eraser pass over ink and a highlight is one undo step
  await page.goto(B + '/reader#doc=' + docId + '&p=3');
  await page.waitForSelector('.pdf-page[data-page="3"] .textLayer span');
  await page.click('.tool[data-tool="select"]');
  await page.evaluate(() => __wa.selectText(3, 'the weights stay spread out'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  await clickAction(page, 'Highlight');
  await wait(300);
  const band = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.pdf-page[data-page="3"] .anno-highlight')].pop();
    const r = el.getBoundingClientRect(), p = el.closest('.pdf-page').getBoundingClientRect();
    return { x0: (r.left - p.left + 3) / p.width, x1: (r.right - p.left - 3) / p.width, y: (r.top + r.height / 2 - p.top) / p.height };
  });
  await page.click('.tool[data-tool="highlighter"]');
  await page.evaluate(b => __wa.penOnPage(3, b.x0, b.x1, b.y + 0.004), band);
  await wait(400);
  const count3 = () => page.evaluate(() => ({
    marks: document.querySelectorAll('.pdf-page[data-page="3"] .anno-highlight').length,
  }));
  const inkOn3 = () => page.evaluate(async () => (await __wa.serverItems('ink')).find(x => x.data.page === 3)?.data.strokes.length || 0);
  const em0 = (await count3()).marks;
  await wait(2500);
  const ei0 = await inkOn3();
  await page.click('.tool[data-tool="eraser"]');
  await page.evaluate(b => __wa.penOnPage(3, b.x0, b.x1, b.y), band);
  await wait(2500);
  const em1 = (await count3()).marks, ei1 = await inkOn3();
  await page.click('[data-history="undo"]:not([disabled]) >> nth=0');
  await wait(2500);
  const em2 = (await count3()).marks, ei2 = await inkOn3();
  check('one eraser pass undoes in one step', em1 === em0 - 1 && ei1 === ei0 - 1 && em2 === em0 && ei2 === ei0, `marks ${em0}->${em1}->${em2}, ink ${ei0}->${ei1}->${ei2}`);
  await page.click('.tool[data-tool="select"]');

  // Cmd + zooms the paper
  await page.keyboard.press('Meta+=');
  await wait(600);
  check('Cmd + zooms the paper', /^\d+%$/.test(await page.textContent('#zoom-fit')), await page.textContent('#zoom-fit'));
  await page.keyboard.press('Meta+0');

  // SymPy flags a single false line (runs real Pyodide + SymPy)
  await page.click('#toggle-notebook');
  await page.waitForSelector('#doc-notebook .note-add');
  await page.click('#doc-notebook [data-add="ink"]');
  await page.locator('#doc-notebook [data-ink="edit"]').last().click();
  await page.locator('#doc-notebook .latex-editor textarea').last().fill('2 + 2 = 5');
  await page.locator('#doc-notebook [data-ed="save"]').last().click();
  await page.locator('#doc-notebook [data-ink="check"]').last().click();
  await page.waitForFunction(() => /false|equivalent|one line|SymPy did not load/i.test([...document.querySelectorAll('#doc-notebook .ink-status')].pop()?.textContent || '') && !/Loading/.test([...document.querySelectorAll('#doc-notebook .ink-status')].pop().textContent), null, { timeout: 180000 });
  const sym = await page.locator('#doc-notebook .ink-status').last().textContent();
  check('SymPy flags a false single line', /false/i.test(sym), sym);
  await page.click('#toggle-notebook');

  // Debug mode: report a bug with an annotated screenshot and diagnostics
  await page.goto(B + '/reader#doc=' + docId);
  await page.waitForSelector('.pdf-page .textLayer span');
  await page.evaluate(() => window.WhyDebug.setEnabled(true));
  await page.waitForSelector('#bug-btn:not(.hidden)');
  await page.evaluate(() => fetch('/api/vault/files/' + '0'.repeat(64)).catch(() => {}));
  await wait(300);
  check('debug mode counts errors on the Report bug button', (await page.textContent('#bug-btn .bug-count')) !== '0');
  await page.click('#bug-btn');
  await page.waitForSelector('dialog[open] .bug-form .bug-shot img', { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('.bug-shot img').naturalWidth > 0);
  const shotBox = await page.locator('.bug-shot').boundingBox();
  await page.mouse.move(shotBox.x + 40, shotBox.y + 40);
  await page.mouse.down();
  await page.mouse.move(shotBox.x + 200, shotBox.y + 120, { steps: 8 });
  await page.mouse.up();
  await page.click('[data-btool="redact"]');
  await page.mouse.move(shotBox.x + 60, shotBox.y + 200);
  await page.mouse.down();
  await page.mouse.move(shotBox.x + 260, shotBox.y + 260, { steps: 5 });
  await page.mouse.up();
  await page.fill('dialog [name=title]', 'Test report from e2e');
  const diag = await page.textContent('.bug-diag pre');
  check('bug report collects diagnostics', /"aiCalls"/.test(diag) && /"failedRequests"/.test(diag) && /"viewport"/.test(diag) && !/sk-or-test/.test(diag));
  await page.click('[data-bact="file"]');
  await page.waitForFunction(() => /GitHub|Could not file/.test(document.querySelector('.bug-status')?.textContent || ''));
  check('filing reaches the server (no GitHub token locally)', /GitHub token not configured/.test(await page.textContent('.bug-status')), await page.textContent('.bug-status'));
  const dls = [];
  page.on('download', d => dls.push(d));
  await page.click('[data-bact="download"]');
  await wait(1500);
  const names = dls.map(d => d.suggestedFilename());
  if (dls.find(d => d.suggestedFilename().endsWith('.png'))) await dls.find(d => d.suggestedFilename().endsWith('.png')).saveAs(`${OUT}/bug-report.png`);
  check('bug report can be downloaded (markdown and annotated PNG)', names.some(n => n.endsWith('.md')) && names.some(n => n.endsWith('.png')), names.join(', '));
  await page.click('dialog button[value="cancel"]');
  await page.evaluate(() => window.WhyDebug.setEnabled(false));

  // Deleting a note moves it to Recently deleted
  await newNote();
  await page.fill('#note-root .note-title', 'Note to bin');
  await wait(1200);
  const binId = await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('note'));
  await page.click('#delete-note');
  await wait(500);
  await library();
  const inBin = await page.locator(`#trash li[data-doc="${binId}"]`).count();
  const listed = await page.locator(`#note-list a[href="#note=${binId}"]`).count();
  if (!(await page.evaluate(() => document.querySelector('#trash').open))) await page.click('#trash summary');
  await page.click(`#trash li[data-doc="${binId}"] [data-act="restore"]`);
  await wait(500);
  check('deleted notes go to Recently deleted and can be restored', inBin === 1 && listed === 0 && (await page.locator(`#note-list a[href="#note=${binId}"]`).count()) === 1, `bin ${inBin}, listed ${listed}`);

  // Tapping the open paper in the library puts the library away
  await library();
  await page.click(`#doc-list a[href="#doc=${docId}"]`);
  await wait(300);
  check('tapping the open paper closes the library', await page.evaluate(() => document.body.classList.contains('sidebar-closed')));

  // labels
  await page.waitForSelector('.pdf-page .textLayer span');
  await page.click('.tool[data-tool="select"]');
  await page.evaluate(() => __wa.selectText(1, 'An attention layer'));
  await page.waitForSelector('#action-bar:not(.hidden)');
  const labels = await page.locator('#action-bar .swatch').evaluateAll(els => els.map(e => e.getAttribute('aria-label')));
  check('highlight colors are named', new Set(labels).size === labels.length, labels.join(', '));

  // An equation read from a page spans lines; it still renders as math.
  const md = await page.evaluate(async () => {
    const { renderMarkdown } = await import('/lib/vault/markdown.js');
    const html = renderMarkdown('**Derive** $L[\\phi] = -\\sum_{i=1}^{I} \\log y_i \\\\\n= -\\sum_{i=1}^{I} x_i$ end', () => ({ label: '' }));
    return { katex: (html.match(/class="katex/g) || []).length, em: /<em>/.test(html), raw: /\\sum/.test(html.replace(/<annotation[\s\S]*?<\/annotation>/g, '')) };
  });
  check('multi-line inline math renders with KaTeX', md.katex >= 1 && !md.em && !md.raw, JSON.stringify(md));

  // Debug mode on other pages: a failed derivation read is recorded and the
  // shared Report bug button files it with the lesson context.
  const lp = await ctx.newPage();
  const lessonErrors = [];
  lp.on('console', m => { if (m.type() === 'error') lessonErrors.push(m.text()); });
  lp.on('pageerror', e => lessonErrors.push('pageerror: ' + e.message));
  await lp.goto(B + '/lesson.html?lesson=lessons/demo/interactive-derivation-canvas.json&debug=1');
  await lp.waitForSelector('.whydbg-fab:not([hidden])');
  const pad = lp.locator('canvas.cderive-pad').first();
  await pad.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const pb = await pad.boundingBox();
  await lp.mouse.move(pb.x + pb.width * 0.2, pb.y + pb.height * 0.4);
  await lp.mouse.down();
  await lp.mouse.move(pb.x + pb.width * 0.4, pb.y + pb.height * 0.5, { steps: 8 });
  await lp.mouse.up();
  await lp.locator('button', { hasText: 'Read now' }).first().click();
  await lp.waitForFunction(() => /Read failed/.test(document.querySelector('.cderive-layout').textContent));
  check('a failed derivation read counts on the Report bug button', Number(await lp.textContent('.whydbg-count')) > 0, await lp.textContent('.whydbg-count'));
  await lp.click('.whydbg-fab');
  await lp.waitForSelector('dialog.whydbg-dialog[open] .bug-shot img', { timeout: 20000 });
  const ldiag = JSON.parse(await lp.textContent('.whydbg-dialog .bug-diag pre'));
  const derive = ldiag.context.lesson.blocks.find(b => b.lastError);
  check('lesson bug report has the read error, the AI call and the lesson',
    !!derive && /401/.test(derive.lastError) && ldiag.recorder.aiCalls.some(c => c.status === 401) &&
    ldiag.context.lesson.file.endsWith('interactive-derivation-canvas.json') && ldiag.ai.keySet === true &&
    !JSON.stringify(ldiag).includes('sk-or-test'), derive ? derive.lastError : 'no block error');
  const screenshotHidesUi = await lp.evaluate(() => document.querySelector('.whydbg-dialog .bug-shot img').naturalWidth > 0);
  await lp.fill('.whydbg-dialog [name=title]', 'Lesson report from e2e');
  await lp.click('.whydbg-dialog [data-bact="file"]');
  await lp.waitForFunction(() => /Could not file/.test(document.querySelector('.whydbg-dialog .bug-status')?.textContent || ''));
  check('lesson report reaches the server', screenshotHidesUi && /GitHub token not configured/.test(await lp.textContent('.whydbg-dialog .bug-status')));
  await lp.screenshot({ path: `${OUT}/lesson-bug-dialog.png` });
  const lessonUnexpected = lessonErrors.filter(e => !/Canvas derivation read failed|status of 401|status of 502|Filing the bug report failed|status of 404/.test(e));
  check('lesson page has no unexpected console errors', !lessonUnexpected.length, lessonUnexpected.join(' | '));
  await lp.evaluate(() => window.WhyDebug.setEnabled(false));
  await lp.close();
} catch (e) {
  failures++;
  const at = (e.stack || '').split('\n').find(l => l.includes('reader.e2e.mjs')) || '';
  console.log('ERROR', e.message.split('\n')[0], at.trim());
  await shot('error');
}
const unexpected = errors.filter(e => !/upstream overloaded|500|Explanation failed|pointer capture|Filing the bug report failed|status of 502|status of 404/.test(e));
if (unexpected.length) failures++;
console.log('console errors:', unexpected.join(' | ') || '(none)');
await browser.close();
console.log(failures ? `${failures} failure(s)` : 'All checks passed');
process.exit(failures ? 1 : 0);
