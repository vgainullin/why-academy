// Text selection by finger on phones and Pencil-less tablets, where iOS's own
// selection jumps between the PDF's separately placed text runs and its menu
// covers the handles. A tap picks a word; two handles drag the ends, snapping
// to whole words on that page. One-finger drags still scroll.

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

export class TouchSelect {
  /**
   * opts.enabled() -> whether fingers select now (Select tool, no Pencil)
   * opts.canStartAt(x, y) -> false where a tap belongs to something else (a mark)
   * opts.onChange(range | null, { dragging }) -> the selection changed
   */
  constructor(scrollEl, opts) {
    this.scrollEl = scrollEl;
    this.opts = opts;
    this.sel = null; // { pageEl, a, b }
    this.layer = document.createElement('div');
    this.layer.className = 'tsel';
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
    this.layer.remove();
    for (const h of Object.values(this.handles)) h.remove();
  }

  // Returns true when the tap selected a word.
  _tap(x, y) {
    const pageEl = document.elementFromPoint(x, y)?.closest('.pdf-page');
    const had = !!this.sel;
    if (!pageEl || !this.opts.canStartAt(x, y)) {
      this.clear();
      return false;
    }
    const list = pageWords(pageEl);
    const box = pageEl.getBoundingClientRect();
    const k = nearestWord(list.map(w => this._px(w, box)), x - box.left, y - box.top, 24);
    if (k === null) {
      this.clear();
      if (had) this.opts.onChange(null, { dragging: false });
      return false;
    }
    this.sel = { pageEl, a: k, b: k };
    this._show(false);
    return true;
  }

  _px(w, box) {
    return { x: w.x * box.width, y: w.y * box.height, w: w.w * box.width, h: w.h * box.height };
  }

  _range() {
    const list = pageWords(this.sel.pageEl);
    const a = list[this.sel.a], b = list[this.sel.b];
    if (!a || !b || !a.node.isConnected) return null;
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
    const pageEl = this.sel.pageEl;
    const box = pageEl.getBoundingClientRect();
    const lines = selectionRects([...range.getClientRects()].map(r => ({
      left: r.left - box.left, top: r.top - box.top, width: r.width, height: r.height,
    })), box.width, box.height);
    if (!lines.length) return;
    const pct = v => v * 100 + '%';
    this.layer.replaceChildren(...lines.map(([x, y, w, h]) => {
      const el = document.createElement('div');
      el.className = 'tsel-rect';
      Object.assign(el.style, { left: pct(x), top: pct(y), width: pct(w), height: pct(h) });
      return el;
    }));
    const [sx, sy, , sh] = lines[0];
    const [ex, ey, ew, eh] = lines[lines.length - 1];
    Object.assign(this.handles.start.style, { left: pct(sx), top: pct(sy), height: pct(sh) });
    Object.assign(this.handles.end.style, { left: pct(ex + ew), top: pct(ey), height: pct(eh) });
    if (this.layer.parentNode !== pageEl) pageEl.append(this.layer, this.handles.start, this.handles.end);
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
      const box = this.sel.pageEl.getBoundingClientRect();
      const list = pageWords(this.sel.pageEl);
      const k = nearestWord(list.map(w => this._px(w, box)), e.clientX + drag.dx - box.left, e.clientY + drag.dy - box.top);
      if (k === null) return;
      const next = moveEnd(this.sel, drag.end, k);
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
