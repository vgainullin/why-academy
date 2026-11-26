// Text selection by finger on phones and Pencil-less tablets, where iOS's own
// selection jumps between the PDF's separately placed text runs and its menu
// covers the handles. A tap picks a word; two handles drag the ends, snapping
// to whole words, over page breaks too. One-finger drags still scroll.

import { selectionRects } from './model.js';

// Index of the word nearest a point; null when none is within `reach`.
// words: [{ x, y, w, h }] and the point in the same units (page px).
export function nearestWord(words, x, y, reach = Infinity) {
  let best = null, bd = Infinity;
  for (let i = 0; i < words.length; i++) {
    const r = words[i];
    const dx = Math.max(r.x - x, 0, x - (r.x + r.w));
    const dy = Math.max(r.y - y, 0, y - (r.y + r.h));
    const d = dy * 3 + dx; // a word on the finger's line beats a closer one above or below
    if (d < bd && Math.hypot(dx, dy) <= reach) { bd = d; best = i; }
  }
  return best;
}

// Moves one end of a selection [a, b] to word k; the ends swap when they cross.
export function moveEnd(sel, end, k) {
  if (end === 'start') return k <= sel.b ? { a: k, b: sel.b, end } : { a: sel.b, b: k, end: 'end' };
  return k >= sel.a ? { a: sel.a, b: k, end } : { a: k, b: sel.a, end: 'start' };
}

const words = new WeakMap(); // textLayer element -> its words, in page fractions

// Words of a rendered page in text order: { node, start, end, x, y, w, h }.
// shortcut: a word pdf.js splits over two runs (a font change mid-word) counts as two.
function pageWords(pageEl) {
  const layer = pageEl.querySelector('.textLayer');
  if (!layer) return [];
  if (words.has(layer)) return words.get(layer);
  const box = pageEl.getBoundingClientRect();
  const out = [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node; (node = walker.nextNode());) {
    for (const m of node.data.matchAll(/\S+/g)) {
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      const r = range.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      out.push({
        node, start: m.index, end: m.index + m[0].length,
        x: (r.left - box.left) / box.width, y: (r.top - box.top) / box.height, w: r.width / box.width, h: r.height / box.height,
      });
    }
  }
  if (out.length) words.set(layer, out);
  return out;
}

// A range split at the pages' text layers: [{ pageEl, range }], text only, so a
// selection over a page break leaves out the page furniture between.
export function textParts(range, root = document) {
  const parts = [];
  for (const layer of root.querySelectorAll('.pdf-page .textLayer')) {
    if (!range.intersectsNode(layer)) continue;
    const r = document.createRange();
    r.selectNodeContents(layer);
    if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
    if (!r.collapsed) parts.push({ pageEl: layer.closest('.pdf-page'), range: r });
  }
  return parts;
}

// A selection end is page * PAGE + word index, so ends compare across pages.
const PAGE = 1e6;

export class TouchSelect {
  /**
   * opts.enabled() -> whether fingers select now (Select tool, no Pencil)
   * opts.canStartAt(x, y) -> false where a tap belongs to something else (a mark)
   * opts.onChange(range | null, { dragging }) -> the selection changed
   */
  constructor(scrollEl, opts) {
    this.scrollEl = scrollEl;
    this.opts = opts;
    this.sel = null; // { a, b } ends, see PAGE
    this.layers = [];
    this.handles = { start: this._handle('start'), end: this._handle('end') };
    let down = null;
    scrollEl.addEventListener('pointerdown', e => {
      this._swallow = false; // iOS sends no click for some taps
      down = e.pointerType === 'touch' && this.opts.enabled() && !e.target.closest('.tsel-handle')
        ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    });
    scrollEl.addEventListener('pointercancel', () => { down = null; }); // the finger scrolled
    scrollEl.addEventListener('pointerup', e => {
      const d = down;
      down = null;
      if (!d || d.id !== e.pointerId || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10) return;
      this._swallow = this._tap(e.clientX, e.clientY);
    });
    // The click after a word tap or a handle drag would otherwise close the actions.
    scrollEl.addEventListener('click', e => {
      if (this._swallow || e.target.closest('.tsel-handle')) e.stopPropagation();
      this._swallow = false;
    }, true);
  }

  clear() {
    if (!this.sel) return;
    this.sel = null;
    for (const l of this.layers) l.remove();
    this.layers = [];
    for (const h of Object.values(this.handles)) h.remove();
  }

  // Returns true when the tap selected a word.
  _tap(x, y) {
    const pageEl = document.elementFromPoint(x, y)?.closest('.pdf-page');
    const had = !!this.sel;
    const pos = pageEl && this.opts.canStartAt(x, y) ? this._wordOn(pageEl, x, y, 24) : null;
    if (pos === null) {
      this.clear();
      if (had && pageEl) this.opts.onChange(null, { dragging: false });
      return false;
    }
    this.sel = { a: pos, b: pos };
    this._show(false);
    return true;
  }

  _page(n) {
    return this.scrollEl.querySelector(`.pdf-page[data-page="${n}"]`);
  }

  _wordOn(pageEl, x, y, reach) {
    const box = pageEl.getBoundingClientRect();
    const k = nearestWord(pageWords(pageEl).map(w => ({ x: w.x * box.width, y: w.y * box.height, w: w.w * box.width, h: w.h * box.height })),
      x - box.left, y - box.top, reach);
    return k === null ? null : +pageEl.dataset.page * PAGE + k;
  }

  // The word nearest a dragged handle: on the page under it, or, over a gap
  // between pages, on the nearer of the end's page and its neighbours.
  _wordNear(x, y, from) {
    let pageEl = document.elementFromPoint(x, y)?.closest('.pdf-page');
    if (!pageEl) {
      const n = Math.floor(from / PAGE);
      let bd = Infinity;
      for (const el of [this._page(n - 1), this._page(n), this._page(n + 1)]) {
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const d = Math.max(r.top - y, 0, y - r.bottom);
        if (d < bd) { bd = d; pageEl = el; }
      }
    }
    return pageEl ? this._wordOn(pageEl, x, y) : null;
  }

  _word(pos) {
    const pageEl = this._page(Math.floor(pos / PAGE));
    return pageEl && pageWords(pageEl)[pos % PAGE];
  }

  _range() {
    const a = this._word(this.sel.a), b = this._word(this.sel.b);
    if (!a || !b || !a.node.isConnected || !b.node.isConnected) return null;
    const range = document.createRange();
    range.setStart(a.node, a.start);
    range.setEnd(b.node, b.end);
    return range;
  }

  _show(dragging) {
    const range = this._range();
    if (!range) {
      this.clear();
      this.opts.onChange(null, { dragging: false });
      return;
    }
    const pct = v => v * 100 + '%';
    for (const l of this.layers) l.remove();
    this.layers = [];
    let first = null, last = null;
    for (const { pageEl, range: part } of textParts(range, this.scrollEl)) {
      const box = pageEl.getBoundingClientRect();
      const lines = selectionRects([...part.getClientRects()].map(r => ({
        left: r.left - box.left, top: r.top - box.top, width: r.width, height: r.height,
      })), box.width, box.height);
      if (!lines.length) continue;
      const layer = document.createElement('div');
      layer.className = 'tsel';
      layer.append(...lines.map(([x, y, w, h]) => {
        const el = document.createElement('div');
        el.className = 'tsel-rect';
        Object.assign(el.style, { left: pct(x), top: pct(y), width: pct(w), height: pct(h) });
        return el;
      }));
      pageEl.append(layer);
      this.layers.push(layer);
      if (!first) first = { pageEl, line: lines[0] };
      last = { pageEl, line: lines[lines.length - 1] };
    }
    if (!first) return;
    const [sx, sy, , sh] = first.line;
    const [ex, ey, ew, eh] = last.line;
    Object.assign(this.handles.start.style, { left: pct(sx), top: pct(sy), height: pct(sh) });
    Object.assign(this.handles.end.style, { left: pct(ex + ew), top: pct(ey), height: pct(eh) });
    if (this.handles.start.parentNode !== first.pageEl) first.pageEl.append(this.handles.start);
    if (this.handles.end.parentNode !== last.pageEl) last.pageEl.append(this.handles.end);
    this.opts.onChange(range, { dragging });
  }

  _handle(end) {
    const h = document.createElement('div');
    h.className = 'tsel-handle ' + end;
    h.setAttribute('aria-hidden', 'true');
    let drag = null;
    h.addEventListener('pointerdown', e => {
      if (!this.sel) return;
      e.preventDefault();
      e.stopPropagation();
      try { h.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      // Keep the grab offset, so the word under the handle, not under the finger, moves.
      const r = h.getBoundingClientRect();
      drag = { id: e.pointerId, end, dx: r.left + r.width / 2 - e.clientX, dy: r.top + r.height / 2 - e.clientY };
      this._show(true);
    });
    h.addEventListener('pointermove', e => {
      if (!drag || drag.id !== e.pointerId || !this.sel) return;
      e.preventDefault();
      // shortcut: scrolls only while the finger moves near an edge; a held finger waits.
      const s = this.scrollEl.getBoundingClientRect();
      if (e.clientY < s.top + 48) this.scrollEl.scrollTop -= 12;
      else if (e.clientY > s.bottom - 48) this.scrollEl.scrollTop += 12;
      const pos = this._wordNear(e.clientX + drag.dx, e.clientY + drag.dy, drag.end === 'start' ? this.sel.a : this.sel.b);
      if (pos === null) return;
      const next = moveEnd(this.sel, drag.end, pos);
      drag.end = next.end;
      if (next.a === this.sel.a && next.b === this.sel.b) return;
      this.sel.a = next.a;
      this.sel.b = next.b;
      this._show(true);
    });
    const stop = e => {
      if (!drag || drag.id !== e.pointerId) return;
      drag = null;
      if (this.sel) this._show(false);
    };
    h.addEventListener('pointerup', stop);
    h.addEventListener('pointercancel', stop);
    return h;
  }
}
