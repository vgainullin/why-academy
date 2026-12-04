// Why Academy — the reader's graphing calculator
//
// A Desmos-style sheet: a list of expressions on one side (typed, or read
// from an equation in the paper), the graph on the other, and a slider for
// each name the expressions use but do not define. One finger pans, two
// pinch, a tap traces the nearest curve. The maths lives in plot-core.js.

import { analyze, linesFromLatex, niceStep, formatTick, fitY } from './plot-core.js';
import { renderMath, escapeHtml } from './markdown.js';

const COLORS = ['#c74440', '#2d70b3', '#388c46', '#6042a6', '#fa7e19', '#0e7490'];
const DEFAULT_VIEW = { x0: -10, x1: 10, y0: -7, y1: 7 };
const LATEXY = /\\[a-zA-Z]|[_^]\{/;

let open = null;

export function isGraphOpen() {
  return !!open;
}

export function closeGraph() {
  open?.close();
}

/**
 * Opens the graph sheet.
 *   title      what the graph is about (a paper's page, or "Graph")
 *   sourceTex  the equation as read from the paper, shown above the list
 *   lines      starting expressions (plain text); with sourceTex and no
 *              lines, the equation's own lines
 *   saved      a state onSave returned before: { lines, params, axes, hidden, view }
 *   onSave     called with the state when the sheet closes
 */
export function openGraph({ title = 'Graph', sourceTex = '', lines, saved, onSave } = {}) {
  closeGraph();
  const st = {
    lines: saved?.lines?.length ? [...saved.lines] : lines?.length ? [...lines] : sourceTex ? linesFromLatex(sourceTex) : [''],
    params: { ...(saved?.params || {}) },
    ranges: { ...(saved?.ranges || {}) },
    axes: { ...(saved?.axes || {}) },
    hidden: new Set(saved?.hidden || []),
    view: saved?.view ? { ...saved.view } : null,
    trace: null, // { i, x }
  };
  if (!st.lines.length) st.lines = [''];
  let graph = analyze(st.lines, st.axes);

  const sheet = document.createElement('div');
  sheet.className = 'graph-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', 'Graph');
  sheet.innerHTML = `
    <div class="graph-head">
      <strong class="graph-title"></strong>
      <button class="btn-small graph-fit" title="Fit the curves">Fit</button>
      <button class="icon-btn graph-close" title="Close (Esc)" aria-label="Close graph">&times;</button>
    </div>
    <div class="graph-body">
      <div class="graph-plot">
        <canvas class="graph-canvas" aria-label="Graph of the expressions"></canvas>
        <div class="graph-zoom">
          <button class="icon-btn" data-z="in" aria-label="Zoom in">+</button>
          <button class="icon-btn" data-z="out" aria-label="Zoom out">&minus;</button>
        </div>
      </div>
      <div class="graph-side">
        <div class="graph-source hidden"></div>
        <ol class="graph-list"></ol>
        <button class="btn-small graph-add">Add expression</button>
        <div class="graph-sliders"></div>
      </div>
    </div>`;
  sheet.querySelector('.graph-title').textContent = title;
  if (sourceTex) {
    const src = sheet.querySelector('.graph-source');
    src.classList.remove('hidden');
    src.innerHTML = '<span class="graph-source-label">From the paper</span>' + renderMath(sourceTex, true);
  }
  document.body.appendChild(sheet);
  document.body.classList.add('graph-open');

  const canvas = sheet.querySelector('canvas');
  const plot = sheet.querySelector('.graph-plot');
  const list = sheet.querySelector('.graph-list');
  const sliders = sheet.querySelector('.graph-sliders');
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0, dpr = 1;

  // ── Expressions ──
  function rowHtml(i) {
    return `<span class="graph-dot" role="button" tabindex="0" title="Show or hide" aria-label="Show or hide line ${i + 1}"></span>
      <div class="graph-row-main">
        <input class="graph-input" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="next" aria-label="Expression ${i + 1}">
        <div class="graph-preview"></div>
      </div>
      <button class="icon-btn graph-remove" aria-label="Remove line ${i + 1}" title="Remove">&times;</button>`;
  }

  function buildList(focus = -1) {
    list.innerHTML = '';
    st.lines.forEach((line, i) => {
      const li = document.createElement('li');
      li.className = 'graph-row';
      li.innerHTML = rowHtml(i);
      const input = li.querySelector('input');
      input.value = line;
      input.placeholder = i === 0 ? 'y = sin(x), x^2 + y^2 = 4, (cos t, sin t)' : '';
      input.addEventListener('input', () => {
        st.lines[i] = input.value;
        recompute();
      });
      input.addEventListener('paste', e => {
        const text = e.clipboardData?.getData('text/plain') || '';
        if (!LATEXY.test(text)) return;
        e.preventDefault();
        const got = linesFromLatex(text);
        if (!got.length) return;
        st.lines.splice(i, 1, ...got);
        recompute();
        buildList(i + got.length - 1);
      });
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          st.lines.splice(i + 1, 0, '');
          recompute();
          buildList(i + 1);
        } else if (e.key === 'Backspace' && !input.value && st.lines.length > 1) {
          e.preventDefault();
          removeLine(i, Math.max(0, i - 1));
        }
      });
      li.querySelector('.graph-remove').addEventListener('click', () => removeLine(i, -1));
      const dot = li.querySelector('.graph-dot');
      const toggle = () => {
        st.hidden.has(i) ? st.hidden.delete(i) : st.hidden.add(i);
        refreshRows();
        draw();
      };
      dot.addEventListener('click', toggle);
      dot.addEventListener('keydown', e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle()));
      list.appendChild(li);
    });
    refreshRows();
    if (focus >= 0) list.children[focus]?.querySelector('input').focus();
  }

  function removeLine(i, focus) {
    st.lines.splice(i, 1);
    if (!st.lines.length) st.lines.push('');
    // Hidden flags and axis choices follow their lines.
    const shift = (get, put) => {
      const next = {};
      for (const [k, v] of get()) if (+k !== i) next[+k > i ? +k - 1 : k] = v;
      put(next);
    };
    shift(() => [...st.hidden].map(k => [k, true]), o => (st.hidden = new Set(Object.keys(o).map(Number))));
    shift(() => Object.entries(st.axes), o => (st.axes = o));
    st.trace = null;
    recompute();
    buildList(focus);
  }

  function refreshRows() {
    [...list.children].forEach((li, i) => {
      const item = graph.items[i] || { kind: 'empty' };
      const drawn = isDrawn(item);
      const color = COLORS[i % COLORS.length];
      const dot = li.querySelector('.graph-dot');
      dot.style.setProperty('--c', color);
      dot.classList.toggle('off', st.hidden.has(i) || !drawn);
      dot.classList.toggle('none', !drawn);
      const prev = li.querySelector('.graph-preview');
      li.classList.toggle('error', item.kind === 'error');
      if (item.kind === 'error') {
        prev.innerHTML = `<span class="graph-error">${escapeHtml(item.error)}</span>`;
      } else if (item.kind === 'empty') {
        prev.innerHTML = '';
      } else {
        let extra = '';
        if (item.kind === 'value') {
          const v = item.f(env());
          extra = ` <span class="graph-value">= ${escapeHtml(Number.isFinite(v) ? +v.toPrecision(8) + '' : String(v))}</span>`;
        }
        prev.innerHTML = (item.tex ? renderMath(item.tex, false) : '') + extra;
        if (item.kind === 'explicit' && item.choices?.length > 1) {
          const sel = document.createElement('select');
          sel.className = 'graph-axis';
          sel.setAttribute('aria-label', 'Horizontal axis');
          for (const c of item.choices) sel.add(new Option(c.replace('_', ' '), c, false, c === item.axis));
          sel.addEventListener('change', () => {
            st.axes[i] = sel.value;
            recompute();
          });
          const lab = document.createElement('label');
          lab.className = 'graph-axis-label';
          lab.append('across ', sel);
          prev.appendChild(lab);
        }
      }
    });
  }

  // ── Sliders ──
  function buildSliders() {
    const names = graph.params;
    const have = [...sliders.querySelectorAll('[data-param]')].map(el => el.dataset.param);
    if (names.join() === have.join()) return;
    sliders.innerHTML = names.length ? '<div class="graph-sliders-head">Sliders</div>' : '';
    for (const name of names) {
      if (!(name in st.params)) st.params[name] = 1;
      const [lo, hi] = st.ranges[name] || [-10, 10];
      const row = document.createElement('div');
      row.className = 'graph-slider';
      row.dataset.param = name;
      const [base, sub] = name.split('_');
      const tex = (base.length > 1 ? '\\' + base : base) + (sub ? `_{${sub}}` : '');
      row.innerHTML = `<span class="graph-slider-name">${renderMath(tex, false)}</span>
        <input type="range" aria-label="${escapeHtml(name)}">
        <input type="number" class="graph-slider-num" step="any" aria-label="${escapeHtml(name)} value">`;
      const range = row.querySelector('input[type=range]');
      const num = row.querySelector('input[type=number]');
      range.min = lo;
      range.max = hi;
      range.step = (hi - lo) / 200;
      range.value = st.params[name];
      num.value = st.params[name];
      range.addEventListener('input', () => {
        st.params[name] = +range.value;
        num.value = +(+range.value).toPrecision(6);
        afterParam();
      });
      num.addEventListener('input', () => {
        const v = parseFloat(num.value);
        if (!Number.isFinite(v)) return;
        st.params[name] = v;
        // A value past the ends widens the slider.
        if (v < +range.min || v > +range.max) {
          const span = Math.max(Math.abs(v) * 2, 1);
          st.ranges[name] = [Math.min(-span, +range.min), Math.max(span, +range.max)];
          range.min = st.ranges[name][0];
          range.max = st.ranges[name][1];
          range.step = (range.max - range.min) / 200;
        }
        range.value = v;
        afterParam();
      });
      sliders.appendChild(row);
    }
  }
  function afterParam() {
    if (graph.items.some(it => it.kind === 'value')) refreshRows();
    draw();
  }

  function recompute() {
    graph = analyze(st.lines, st.axes);
    buildSliders();
    refreshRows();
    draw();
  }

  // ── Evaluation ──
  function env() {
    const e = { ...st.params, ...graph.consts };
    e.$fns = {};
    for (const [name, { params, f }] of Object.entries(graph.fns)) {
      e.$fns[name] = (...args) => {
        const inner = { ...e };
        params.forEach((p, k) => (inner[p] = args[k]));
        return f(inner);
      };
    }
    return e;
  }
  const isDrawn = it => ['explicit', 'implicit', 'parametric', 'polar', 'point'].includes(it.kind);

  // ── View ──
  function view() {
    return st.view || DEFAULT_VIEW;
  }
  const sx = x => ((x - view().x0) / (view().x1 - view().x0)) * W;
  const sy = y => H - ((y - view().y0) / (view().y1 - view().y0)) * H;
  const wx = px => view().x0 + (px / W) * (view().x1 - view().x0);
  const wy = py => view().y0 + ((H - py) / H) * (view().y1 - view().y0);

  function fit() {
    const v = { ...(st.view || DEFAULT_VIEW) };
    if (!st.view) Object.assign(v, DEFAULT_VIEW);
    const e = env();
    const ys = [];
    graph.items.forEach((it, i) => {
      if (st.hidden.has(i)) return;
      if (it.kind === 'explicit' && !it.sideways) {
        for (let k = 0; k <= 200; k++) {
          e[it.axis] = v.x0 + ((v.x1 - v.x0) * k) / 200;
          ys.push(it.f(e));
        }
      } else if (it.kind === 'point') ys.push(it.fy(e));
    });
    const aspect = H && W ? H / W : 0.7;
    const half = ((v.x1 - v.x0) * aspect) / 2;
    const [y0, y1] = fitY(ys, [-half, half]);
    // Keep the x axis in view when the curves are near it.
    v.y0 = y0 > 0 && y0 < (y1 - y0) * 0.5 ? -(y1 - y0) * 0.05 : y0;
    v.y1 = y1 < 0 && -y1 < (y1 - y0) * 0.5 ? (y1 - y0) * 0.05 : y1;
    st.view = v;
    draw();
  }

  function zoomAt(px, py, k) {
    const v = view();
    const cx = wx(px), cy = wy(py);
    st.view = { x0: cx + (v.x0 - cx) * k, x1: cx + (v.x1 - cx) * k, y0: cy + (v.y0 - cy) * k, y1: cy + (v.y1 - cy) * k };
    draw();
  }
  function panBy(dx, dy) {
    const v = view();
    const ux = ((v.x1 - v.x0) / W) * dx, uy = ((v.y1 - v.y0) / H) * dy;
    st.view = { x0: v.x0 - ux, x1: v.x1 - ux, y0: v.y0 + uy, y1: v.y1 + uy };
    draw();
  }

  // ── Drawing ──
  let frame = 0;
  function draw() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function paint() {
    frame = 0;
    if (!W || !H) return;
    const css = getComputedStyle(sheet);
    const fg = css.getPropertyValue('--fg').trim() || '#111';
    const minor = css.getPropertyValue('--graph-minor').trim() || 'rgba(127,127,127,0.12)';
    const major = css.getPropertyValue('--graph-major').trim() || 'rgba(127,127,127,0.3)';
    const bg = css.getPropertyValue('--graph-bg').trim() || '#fff';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    grid(fg, minor, major);
    const e = env();
    graph.items.forEach((it, i) => {
      if (st.hidden.has(i) || !isDrawn(it)) return;
      ctx.strokeStyle = ctx.fillStyle = COLORS[i % COLORS.length];
      ctx.lineWidth = 2.5;
      ctx.lineJoin = ctx.lineCap = 'round';
      try {
        if (it.kind === 'explicit') explicit(it, e);
        else if (it.kind === 'implicit') implicit(it, e);
        else if (it.kind === 'parametric') curve(t => [it.fx({ ...e, t }), it.fy({ ...e, t })], 0, 2 * Math.PI);
        else if (it.kind === 'polar') curve(th => { const r = it.r({ ...e, theta: th }); return [r * Math.cos(th), r * Math.sin(th)]; }, 0, 4 * Math.PI);
        else if (it.kind === 'point') point(it.fx(e), it.fy(e), true);
      } catch { /* a bad value draws nothing */ }
    });
    traceMark(e);
  }

  function grid(fg, minorColor, majorColor) {
    const v = view();
    const stepX = niceStep(v.x1 - v.x0, Math.max(3, W / 90));
    const stepY = niceStep(v.y1 - v.y0, Math.max(3, H / 90));
    const lines = (step, from, to, sub, fn) => {
      const s = step / sub;
      for (let k = Math.ceil(from / s); k * s <= to; k++) fn(k * s, k % sub === 0);
    };
    ctx.lineWidth = 1;
    for (const pass of [false, true]) {
      ctx.strokeStyle = pass ? majorColor : minorColor;
      ctx.beginPath();
      lines(stepX, v.x0, v.x1, 5, (x, isMajor) => {
        if (isMajor !== pass) return;
        const p = Math.round(sx(x)) + 0.5;
        ctx.moveTo(p, 0);
        ctx.lineTo(p, H);
      });
      lines(stepY, v.y0, v.y1, 5, (y, isMajor) => {
        if (isMajor !== pass) return;
        const p = Math.round(sy(y)) + 0.5;
        ctx.moveTo(0, p);
        ctx.lineTo(W, p);
      });
      ctx.stroke();
    }
    // Axes, and their numbers along them (held at the edge when off screen).
    const ax = Math.round(sx(0)) + 0.5, ay = Math.round(sy(0)) + 0.5;
    ctx.strokeStyle = fg;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    if (ax > 0 && ax < W) { ctx.moveTo(ax, 0); ctx.lineTo(ax, H); }
    if (ay > 0 && ay < H) { ctx.moveTo(0, ay); ctx.lineTo(W, ay); }
    ctx.stroke();
    ctx.fillStyle = fg;
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    const labelY = Math.min(Math.max(ay + 4, 2), H - 16);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    lines(stepX, v.x0, v.x1, 1, x => {
      if (Math.abs(x) < stepX / 2) return;
      halo(formatTick(x, stepX), sx(x), labelY);
    });
    const leftSide = ax > W - 40;
    ctx.textAlign = leftSide ? 'right' : 'left';
    ctx.textBaseline = 'middle';
    const labelX = leftSide ? Math.min(ax - 5, W - 3) : Math.max(ax + 5, 3);
    lines(stepY, v.y0, v.y1, 1, y => {
      if (Math.abs(y) < stepY / 2) return;
      halo(formatTick(y, stepY), labelX, sy(y));
    });
    if (ax > 0 && ax < W && ay > 0 && ay < H) {
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      halo('0', ax - 4, ay + 4);
    }
  }

  function halo(text, x, y) {
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = getComputedStyle(sheet).getPropertyValue('--graph-bg').trim() || '#fff';
    ctx.strokeText(text, x, y);
    ctx.restore();
    ctx.fillText(text, x, y);
  }

  // y = f(x), one sample per pixel; a jump across the screen is a pole, not a line.
  function explicit(it, e) {
    const along = it.sideways ? H : W;
    const step = 1;
    ctx.beginPath();
    let pen = false, prev = null;
    for (let p = 0; p <= along; p += step) {
      const t = it.sideways ? wy(p) : wx(p);
      e[it.axis] = t;
      const val = it.f(e);
      if (!Number.isFinite(val)) {
        pen = false;
        prev = null;
        continue;
      }
      let q = it.sideways ? sx(val) : sy(val);
      const span = it.sideways ? W : H;
      if (prev !== null && Math.abs(q - prev) > span && (q - span / 2) * (prev - span / 2) < 0) pen = false;
      prev = q;
      q = Math.max(-1e4, Math.min(1e4, q));
      const [X, Y] = it.sideways ? [q, p] : [p, q];
      if (pen) ctx.lineTo(X, Y);
      else ctx.moveTo(X, Y);
      pen = true;
    }
    ctx.stroke();
  }

  // F(x, y) = 0 by marching squares.
  function implicit(it, e) {
    const cell = 4;
    const nx = Math.ceil(W / cell) + 1, ny = Math.ceil(H / cell) + 1;
    const vals = new Float64Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      e.y = wy(j * cell);
      for (let i = 0; i < nx; i++) {
        e.x = wx(i * cell);
        vals[j * nx + i] = it.F(e);
      }
    }
    ctx.beginPath();
    const lerp = (a, b) => a / (a - b);
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = vals[j * nx + i], b = vals[j * nx + i + 1], c = vals[(j + 1) * nx + i + 1], d = vals[(j + 1) * nx + i];
        if (![a, b, c, d].every(Number.isFinite)) continue;
        const x = i * cell, y = j * cell;
        const pts = [];
        if ((a > 0) !== (b > 0)) pts.push([x + lerp(a, b) * cell, y]);
        if ((b > 0) !== (c > 0)) pts.push([x + cell, y + lerp(b, c) * cell]);
        if ((d > 0) !== (c > 0)) pts.push([x + lerp(d, c) * cell, y + cell]);
        if ((a > 0) !== (d > 0)) pts.push([x, y + lerp(a, d) * cell]);
        // A sign flip through a pole (1/x = y) is huge on both sides: skip it.
        const big = Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
        if (pts.length >= 2 && big < 1e6) {
          ctx.moveTo(...pts[0]);
          ctx.lineTo(...pts[1]);
          if (pts.length === 4) {
            ctx.moveTo(...pts[2]);
            ctx.lineTo(...pts[3]);
          }
        }
      }
    }
    ctx.stroke();
  }

  function curve(fn, t0, t1) {
    const n = 1200;
    ctx.beginPath();
    let pen = false;
    for (let k = 0; k <= n; k++) {
      const [x, y] = fn(t0 + ((t1 - t0) * k) / n);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        pen = false;
        continue;
      }
      const X = Math.max(-1e4, Math.min(1e4, sx(x))), Y = Math.max(-1e4, Math.min(1e4, sy(y)));
      if (pen) ctx.lineTo(X, Y);
      else ctx.moveTo(X, Y);
      pen = true;
    }
    ctx.stroke();
  }

  function point(x, y, label) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const X = sx(x), Y = sy(y);
    ctx.beginPath();
    ctx.arc(X, Y, 5, 0, 2 * Math.PI);
    ctx.fill();
    if (label) {
      const color = ctx.fillStyle;
      ctx.fillStyle = getComputedStyle(sheet).getPropertyValue('--fg').trim() || '#111';
      ctx.font = '13px system-ui, -apple-system, sans-serif';
      ctx.textAlign = X > W - 110 ? 'right' : 'left';
      ctx.textBaseline = 'bottom';
      halo(`(${fmt(x)}, ${fmt(y)})`, X + (X > W - 110 ? -8 : 8), Y - 6);
      ctx.fillStyle = color;
    }
  }
  const fmt = v => {
    const r = +v.toPrecision(4);
    return (Math.abs(r) < 1e-12 ? 0 : r).toString().replace('-', '−');
  };

  // ── Trace: a tap shows the point on the nearest curve ──
  function traceAt(px, py) {
    const e = env();
    let best = null;
    graph.items.forEach((it, i) => {
      if (st.hidden.has(i) || it.kind !== 'explicit' || it.sideways) return;
      e[it.axis] = wx(px);
      const val = it.f(e);
      if (!Number.isFinite(val)) return;
      const d = Math.abs(sy(val) - py);
      if (d < 36 && (!best || d < best.d)) best = { i, d };
    });
    st.trace = best ? { i: best.i, x: wx(px) } : null;
    draw();
  }
  function traceMark(e) {
    if (!st.trace) return;
    const it = graph.items[st.trace.i];
    if (!it || it.kind !== 'explicit' || st.hidden.has(st.trace.i)) return;
    e[it.axis] = st.trace.x;
    const val = it.f(e);
    ctx.fillStyle = COLORS[st.trace.i % COLORS.length];
    point(st.trace.x, val, true);
  }

  // ── Gestures ──
  const pointers = new Map();
  let gesture = null; // { moved, startX, startY, dist, cx, cy }
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (pointers.size === 1) gesture = { moved: false, startX: e.offsetX, startY: e.offsetY, t: performance.now() };
    else if (pointers.size === 2) {
      gesture.moved = true;
      const [a, b] = [...pointers.values()];
      gesture.dist = Math.hypot(a.x - b.x, a.y - b.y);
      gesture.cx = (a.x + b.x) / 2;
      gesture.cy = (a.y + b.y) / 2;
    }
  });
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (!p || !gesture) return;
    if (pointers.size === 1) {
      if (!gesture.moved && Math.hypot(e.offsetX - gesture.startX, e.offsetY - gesture.startY) < 6) return;
      gesture.moved = true;
      panBy(e.offsetX - p.x, e.offsetY - p.y);
      p.x = e.offsetX;
      p.y = e.offsetY;
    } else if (pointers.size === 2) {
      p.x = e.offsetX;
      p.y = e.offsetY;
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      panBy(cx - gesture.cx, cy - gesture.cy);
      if (dist > 10 && gesture.dist > 10) zoomAt(cx, cy, gesture.dist / dist);
      gesture.dist = dist;
      gesture.cx = cx;
      gesture.cy = cy;
    }
  });
  const end = e => {
    if (!pointers.delete(e.pointerId)) return;
    if (gesture && !gesture.moved && e.type === 'pointerup' && performance.now() - gesture.t < 500) traceAt(e.offsetX, e.offsetY);
    if (pointers.size === 1 && gesture) {
      // From pinch back to pan: carry on from the finger left down.
      const [p] = [...pointers.values()];
      gesture.startX = p.x;
      gesture.startY = p.y;
    }
    if (!pointers.size) gesture = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) zoomAt(e.offsetX, e.offsetY, Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    else panBy(-e.deltaX, 0);
  }, { passive: false });
  // Safari's own pinch, which arrives as gesture events on iPad trackpads.
  canvas.addEventListener('gesturestart', e => e.preventDefault());

  sheet.querySelectorAll('[data-z]').forEach(b => b.addEventListener('click', () => zoomAt(W / 2, H / 2, b.dataset.z === 'in' ? 0.6 : 1 / 0.6)));
  sheet.querySelector('.graph-fit').addEventListener('click', () => {
    st.view = null;
    fit();
  });
  sheet.querySelector('.graph-add').addEventListener('click', () => {
    st.lines.push('');
    recompute();
    buildList(st.lines.length - 1);
  });

  const ro = new ResizeObserver(() => {
    const r = plot.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    const first = !W;
    W = Math.max(1, Math.floor(r.width));
    H = Math.max(1, Math.floor(r.height));
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    if (first && !st.view) fit();
    else paint();
  });
  ro.observe(plot);

  const onKey = e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      ctrl.close();
    }
  };
  // Keys typed into the sheet are its own: the reader's shortcuts stay out.
  sheet.addEventListener('keydown', e => e.stopPropagation());
  document.addEventListener('keydown', onKey, true);
  // A redraw when the theme changes.
  const mo = new MutationObserver(draw);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  const ctrl = {
    close() {
      if (open !== ctrl) return;
      open = null;
      ro.disconnect();
      mo.disconnect();
      document.removeEventListener('keydown', onKey, true);
      sheet.remove();
      document.body.classList.remove('graph-open');
      onSave?.(ctrl.state());
    },
    state() {
      return {
        lines: [...st.lines],
        params: { ...st.params },
        ranges: { ...st.ranges },
        axes: { ...st.axes },
        hidden: [...st.hidden],
        view: st.view ? { ...st.view } : null,
      };
    },
    element: sheet,
  };
  sheet.querySelector('.graph-close').addEventListener('click', () => ctrl.close());

  buildSliders();
  // A phone's keyboard would cover the graph, so only a mouse and keyboard start in the box.
  buildList(st.lines.length === 1 && !st.lines[0] && matchMedia('(pointer: fine)').matches ? 0 : -1);
  open = ctrl;
  return ctrl;
}
