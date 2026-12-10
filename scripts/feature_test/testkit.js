// Feature-test kit, injected into every page by Playwright MCP (--init-script).
// The runner prepends: const __WA_CONFIG = { token, openrouterKey, origin };
//
// Signs the browser into the seeded test account and exposes window.__wa:
// helpers for what browser automation cannot do directly (Apple Pencil input,
// precise text selection) and read-only views of the vault for checking
// results. The tester reports bugs; it never edits app code.

(function () {
  if (location.origin !== __WA_CONFIG.origin) return;

  // Session cookie for the seeded account. The server only needs the cookie
  // sent; it does not have to be HttpOnly in the test browser.
  if (!document.cookie.includes('__Host-wa_session=')) {
    document.cookie = `__Host-wa_session=${__WA_CONFIG.token}; path=/; secure; samesite=lax`;
  }
  try {
    if (__WA_CONFIG.openrouterKey && !localStorage.getItem('openrouterApiKey')) {
      localStorage.setItem('handwriteBackend', 'openrouter');
      localStorage.setItem('openrouterApiKey', __WA_CONFIG.openrouterKey);
    }
  } catch (e) {
    console.error('testkit: localStorage unavailable', e);
  }

  let nextPointerId = 1000;

  function pageBox(page) {
    const el = document.querySelector(`.pdf-page[data-page="${page}"]`);
    if (!el) throw new Error(`PDF page ${page} is not in the DOM (scroll to it first)`);
    return el.getBoundingClientRect();
  }

  // Dispatches a pointer sequence like an Apple Pencil (pointerType 'pen') or
  // a finger ('touch'). points: [[x, y], ...] in client pixels.
  function stroke(points, pointerType = 'pen') {
    const pointerId = nextPointerId++;
    let downTarget = null;
    const fire = (type, [x, y], i) => {
      // After pointerdown, events go to the same element even off screen,
      // like real pointer capture.
      const target = downTarget || document.elementFromPoint(x, y);
      if (!target) throw new Error(`No element at ${x},${y}`);
      if (type === 'pointerdown') downTarget = target;
      target.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        pointerId, pointerType, isPrimary: true,
        clientX: x, clientY: y,
        pressure: type === 'pointerup' ? 0 : 0.4 + 0.3 * Math.sin(i / 3) ** 2,
        button: type === 'pointermove' ? -1 : 0,
        buttons: type === 'pointerup' ? 0 : 1,
      }));
    };
    fire('pointerdown', points[0], 0);
    points.slice(1).forEach((p, i) => fire('pointermove', p, i + 1));
    fire('pointerup', points[points.length - 1], points.length);
  }

  // Coordinates as fractions (0..1) of a PDF page.
  function onPage(page, fracPoints) {
    const r = pageBox(page);
    return fracPoints.map(([fx, fy]) => [r.left + fx * r.width, r.top + fy * r.height]);
  }

  window.__wa = {
    // Pencil stroke across a PDF page: a gentle wave from (x0,y) to (x1,y).
    penOnPage(page, x0 = 0.2, x1 = 0.6, y = 0.5, pointerType = 'pen') {
      const pts = [];
      for (let i = 0; i <= 24; i++) pts.push([x0 + (x1 - x0) * i / 24, y + 0.01 * Math.sin(i / 2)]);
      stroke(onPage(page, pts), pointerType);
      return 'stroke dispatched';
    },
    // Quick Pencil tap at (x, y) on a PDF page: down and up on the same spot.
    penTap(page, x, y, pointerType = 'pen') {
      stroke(onPage(page, [[x, y]]), pointerType);
      return 'tap dispatched';
    },
    // Rectangle drag (Region tool) on a PDF page, in page fractions.
    dragOnPage(page, x0, y0, x1, y1, pointerType = 'pen') {
      const pts = [];
      for (let i = 0; i <= 10; i++) pts.push([x0 + (x1 - x0) * i / 10, y0 + (y1 - y0) * i / 10]);
      stroke(onPage(page, pts), pointerType);
      return 'drag dispatched';
    },
    // Pencil stroke inside a notebook ink pad (nth pad on screen, 0-based).
    // pointerType 'touch' makes it a finger, which must not draw.
    penInPad(n = 0, fracPoints, pointerType = 'pen') {
      if (typeof fracPoints === 'string') {
        pointerType = fracPoints;
        fracPoints = undefined;
      }
      fracPoints = fracPoints || [[0.1, 0.3], [0.3, 0.4], [0.5, 0.3], [0.7, 0.45]];
      const pad = document.querySelectorAll('.ink-pad')[n];
      if (!pad) throw new Error('No ink pad #' + n);
      const r = pad.getBoundingClientRect();
      const pts = [];
      for (let i = 0; i < fracPoints.length - 1; i++) {
        for (let t = 0; t < 6; t++) {
          const [ax, ay] = fracPoints[i], [bx, by] = fracPoints[i + 1];
          pts.push([r.left + (ax + (bx - ax) * t / 6) * r.width, r.top + (ay + (by - ay) * t / 6) * r.height]);
        }
      }
      stroke(pts, pointerType);
      return 'stroke dispatched';
    },
    // Selects the first occurrence of `text` in a page's text layer, like a
    // long-press drag. The text may span several text runs; whitespace in
    // `text` matches any whitespace (or none) between runs.
    selectText(page, text) {
      const layer = document.querySelector(`.pdf-page[data-page="${page}"] .textLayer`);
      if (!layer) throw new Error(`Text layer of page ${page} not rendered`);
      const nodes = [];
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      let node;
      let flat = '';
      while ((node = walker.nextNode())) {
        nodes.push({ node, start: flat.length });
        flat += node.data;
      }
      const pattern = new RegExp(text.trim().split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'));
      const m = pattern.exec(flat);
      if (!m) throw new Error(`"${text}" not found on page ${page}`);
      const locate = offset => {
        let i = nodes.length - 1;
        while (i > 0 && nodes[i].start > offset) i--;
        return { node: nodes[i].node, offset: Math.min(offset - nodes[i].start, nodes[i].node.data.length) };
      };
      const a = locate(m.index), b = locate(m.index + m[0].length);
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      return getSelection().toString();
    },
    // Selects `text` the way a finger does on a phone (lib/vault/touch-select.js):
    // a tap on its first word, then the end handle dragged to its last word (or
    // to the last word of endText on endPage).
    // Returns the number of highlighted lines (0: the tap opened a mark).
    async fingerSelect(page, text, endPage = page, endText = text) {
      // The first and last word of `text` on a page, as functions giving their rects now.
      const find = (page, text) => {
        const layer = document.querySelector(`.pdf-page[data-page="${page}"] .textLayer`);
        if (!layer) throw new Error(`Text layer of page ${page} not rendered`);
        const nodes = [];
        const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        let flat = '';
        for (let node; (node = walker.nextNode());) {
          nodes.push({ node, start: flat.length });
          flat += node.data;
        }
        const ws = text.trim().split(/\s+/);
        const m = new RegExp(ws.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')).exec(flat);
        if (!m) throw new Error(`"${text}" not found on page ${page}`);
        // An end offset on a run boundary belongs to the run before it.
        const at = (o, end) => { let i = nodes.length - 1; while (i > 0 && (end ? nodes[i].start >= o : nodes[i].start > o)) i--; return [nodes[i].node, o - nodes[i].start]; };
        const rectOf = (from, to) => () => {
          const r = document.createRange();
          r.setStart(...at(from));
          r.setEnd(...at(to, true));
          return r.getBoundingClientRect();
        };
        const end = m.index + m[0].length;
        return { ws, node: at(m.index)[0], first: rectOf(m.index, m.index + ws[0].length), last: rectOf(end - ws[ws.length - 1].length, end) };
      };
      const from = find(page, text), to = find(endPage, endText);
      const ws = from.ws;
      // Both ends on screen and clear of the edges, where a drag scrolls.
      const sc = document.querySelector('#pdf-scroll');
      const span = to.last().bottom - from.first().top;
      sc.scrollTop += from.first().top - sc.getBoundingClientRect().top - Math.max(60, (sc.clientHeight - span) / 2);
      // Let the scroll event pass first: scrolling closes a mark's actions.
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const first = from.first(), last = to.last();
      const fire = (el, type, x, y) => el.dispatchEvent(new (type === 'click' ? MouseEvent : PointerEvent)(type, {
        pointerType: 'touch', pointerId: 7, isPrimary: true, clientX: x, clientY: y, bubbles: true, cancelable: true,
      }));
      const x0 = first.left + first.width / 2, y0 = first.top + first.height / 2;
      const hit = document.elementFromPoint(x0, y0);
      for (const t of ['pointerdown', 'pointerup', 'click']) fire(hit, t, x0, y0);
      const h = document.querySelector('.tsel-handle.end');
      // A tap on a mark opens the mark's actions instead.
      if ((!h || !h.isConnected) && document.querySelector('#action-bar:not(.hidden) .action-head')) return 0;
      if (!h || !h.isConnected) {
        throw new Error(`No selection handle after a tap on "${ws[0]}" (tool ${document.body.dataset.tool}, hit ${hit && hit.className}, `
          + `marks here ${[...document.querySelectorAll('[data-anno]')].filter(el => { const r = el.getBoundingClientRect(); return x0 >= r.left && x0 <= r.right && y0 >= r.top && y0 <= r.bottom; }).length}, `
          + `at ${Math.round(x0)},${Math.round(y0)} in ${innerWidth}x${innerHeight}, body ${document.body.className})`);
      }
      const hr = h.getBoundingClientRect();
      const hx = hr.left + hr.width / 2, hy = hr.top + hr.height / 2;
      const tx = last.right - 1, ty = last.top + last.height / 2;
      fire(h, 'pointerdown', hx, hy);
      for (let i = 1; i <= 8; i++) fire(h, 'pointermove', hx + (tx - hx) * i / 8, hy + (ty - hy) * i / 8);
      for (const t of ['pointerup', 'click']) fire(h, t, tx, ty);
      return document.querySelectorAll('.tsel-rect').length;
    },
    // Server copy of the vault, optionally filtered by kind.
    async serverItems(kind) {
      const items = [];
      let since = 0;
      for (;;) {
        const page = await (await fetch('/api/vault/pull?since=' + since)).json();
        items.push(...page.items);
        since = page.cursor;
        if (!page.more) break;
      }
      return items.filter(i => !kind || i.kind === kind).map(i => ({ id: i.id, kind: i.kind, deleted: i.deleted, data: i.data }));
    },
    syncStatus() {
      const el = document.querySelector('#sync-status');
      return el ? { state: el.dataset.state, text: el.textContent } : null;
    },
  };
})();
