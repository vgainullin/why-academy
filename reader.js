// Why Academy — Reader
//
// PDF reader + linked notes + study queue, built on the vault store
// (lib/vault/store.js). Everything the reader marks becomes an item:
//   anno  a highlighted passage or a region of a page
//   ink   Pencil strokes on a page
//   card  a flashcard (FSRS schedule), often from an equation region
//   task  a todo, an "explain this" follow-up, a derivation, or a question
//         for journal club
//   note  Markdown + ink blocks, linked with [[Title]] and [[@anno]]
//   spaces  shared paper libraries of small groups (lib/vault/spaces.js);
//           not in the vault, fetched from the server when shown
// Routes: #doc=<id>[&p=<page>], #note=<id>, #study, #space=<id>, #join=<code>

import { VaultStore } from './lib/vault/store.js';
import {
  newId,
  inkId,
  selectionRects,
  buildLinkIndex,
  notesForDoc,
  noteText,
  normTitle,
  studyQueue,
  WIKILINK,
} from './lib/vault/model.js';
import { PdfView, readPdfInfo } from './lib/vault/pdf-view.js';
import { TouchSelect, textParts } from './lib/vault/touch-select.js';
import { NoteEditor, noteBackup } from './lib/vault/notes.js';
import { renderMarkdown, escapeHtml } from './lib/vault/markdown.js';
import { INK_COLORS, HIGHLIGHT_COLORS } from './lib/vault/ink.js';
import { explainPassage, answerFollowUp, equationToLatex, draftCard, friendlyError } from './lib/vault/ai.js';
import { newSrs, previewReview, GRADES } from './lib/vault/srs.js';
import { History } from './lib/vault/history.js';
import { exportAnnotatedPdf, deliverPdf } from './lib/vault/export.js';
import { Spaces, initials, inviteCodeFrom, formatInviteCode, paperPost } from './lib/vault/spaces.js';

const $ = sel => document.querySelector(sel);
const C = window.WhyCommon;

// Stroke widths relative to the page width, per size.
const PEN_WIDTHS = {
  fine: { pen: 0.0018, highlighter: 0.011 },
  medium: { pen: 0.0028, highlighter: 0.016 },
  thick: { pen: 0.0046, highlighter: 0.024 },
};
const PEN_SIZES = ['fine', 'medium', 'thick'];
const COLOR_NAMES = {
  '#1f2937': 'Black', '#2563eb': 'Blue', '#dc2626': 'Red', '#059669': 'Green',
  '#fde047': 'Yellow', '#86efac': 'Green', '#f9a8d4': 'Pink', '#93c5fd': 'Blue',
};
const NARROW = matchMedia('(max-width: 900px)');
// Set by the first Apple Pencil touch. With a Pencil, fingers scroll and the
// Pencil draws; without one (a phone, a bare iPad) fingers draw with the
// drawing tools and Select scrolls.
const hasPen = () => localStorage.getItem('reader.pen') === '1';
// Touch screens with no Pencil select text with our word-snapping handles (TouchSelect).
const COARSE = matchMedia('(pointer: coarse)');
const fingerSelects = () => COARSE.matches && !hasPen();
// Up to iPad landscape: the library beside a paper (and its notebook) leaves
// the page too little room, so opening a paper puts the library away.
const CRAMPED = matchMedia('(max-width: 1279px)');
const MAX_PDF_BYTES = 64 * 1024 * 1024; // worker/vault.js MAX_FILE_BYTES

const store = new VaultStore();
const spaces = new Spaces();
const state = {
  view: 'empty',
  docId: null,
  noteId: null,
  pdf: null,
  tool: {
    tool: hasPen() ? 'pen' : 'select',
    color: INK_COLORS[0],
    hlColor: HIGHLIGHT_COLORS[0],
    // Pen and highlighter keep their own sizes, as in GoodNotes.
    sizes: {
      pen: PEN_SIZES.includes(localStorage.getItem('reader.penSize')) ? localStorage.getItem('reader.penSize') : 'medium',
      highlighter: PEN_SIZES.includes(localStorage.getItem('reader.hlSize')) ? localStorage.getItem('reader.hlSize') : 'medium',
    },
  },
  links: null,
  // On narrow screens the panel covers the page, so it never reopens by itself.
  panelOpen: localStorage.getItem('reader.panel') === '1' && !NARROW.matches,
  notebookOpen: localStorage.getItem('reader.notebook') === '1',
  thread: null, // explain task whose thread sheet is open
  notebookBehind: false, // the notebook was open when the sheet took its place
  target: null, // current action target: { kind: 'selection'|'region'|'anno', ... }
  review: null, // { queue: [ids], index, revealed, done }
  panelFilter: 'all', // marks panel: 'all' | 'unclear'
  panelMode: localStorage.getItem('reader.panelMode') === 'contents' ? 'contents' : 'marks', // doc panel
};

// Notes made with "New note" stay here until their first edit, so an
// abandoned new note never reaches the vault.
const pendingNotes = new Map();

// A note without a title is shown by its first line of text.
function noteTitle(n) {
  if (n.data.title && n.data.title.trim()) return n.data.title;
  const md = (n.data.blocks || []).find(b => b.type === 'md' && b.text.trim());
  if (!md) return 'Untitled';
  return snippet(md.text.trim().split('\n')[0].replace(/^[#>*\-\s]+|\[\[|\]\]/g, ''), 50) || 'Untitled';
}

function snippet(s, n = 120) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  const space = cut.lastIndexOf(' ');
  return (space > n * 0.6 ? cut.slice(0, space) : cut) + '…';
}

// ── Recently deleted ──
//
// Removing a paper moves it to the trash (doc.data.trashedAt) for 30 days:
// hidden everywhere, restorable, then purged with its marks, ink and file.

const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// Papers and notes go to Recently deleted.
function isTrashed(d) {
  return !!(d && (d.kind === 'doc' || d.kind === 'note') && d.data.trashedAt);
}

// A paper that is in the library (not in the trash).
function liveDoc(id) {
  const d = store.get(id);
  return d && d.kind === 'doc' && !d.data.trashedAt ? d : null;
}

// The vault as the app shows it: trashed papers, and their marks and ink,
// are left out.
function visibleItems() {
  const trashed = new Set(store.all('doc').filter(isTrashed).map(d => d.id));
  return store.all().filter(it => !isTrashed(it)
    && !((it.kind === 'anno' || it.kind === 'ink') && trashed.has(it.data.docId)));
}

// Deletes a paper for good: marks, ink, the file and its search text.
// Cards, tasks and notes are study material and stay.
async function purgePaper(docId) {
  for (const it of [...store.forDoc(docId, 'anno'), ...store.forDoc(docId, 'ink')]) await store.remove(it.id);
  await store.remove(docId);
  await store.removeFile(docId);
  if (textIndex) textIndex.delete(docId);
  localStorage.removeItem('reader.page.' + docId);
}

async function purgeExpiredTrash() {
  const cutoff = Date.now() - TRASH_DAYS * DAY_MS;
  for (const d of store.all().filter(d => isTrashed(d) && d.data.trashedAt < cutoff)) {
    try {
      if (d.kind === 'note') await store.remove(d.id);
      else await purgePaper(d.id);
    } catch (e) {
      console.error('Emptying the trash failed for', d.id, e);
    }
  }
}

// "in 5 min", "in 3 h", "tomorrow", "in 12 days".
function relativeTime(t) {
  const min = Math.round((t - Date.now()) / 60000);
  if (min < 1) return 'now';
  if (min < 60) return `in ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `in ${h} h`;
  const d = Math.round(h / 24);
  return d === 1 ? 'tomorrow' : `in ${d} days`;
}

// ── Toast ──

let toastTimer = null;
let touchSel = { clear() {} }; // a TouchSelect once the page is set up
// action: optional { label, run } shown as a button in the toast.
function toast(msg, isError, action) {
  const el = $('#toast');
  el.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.className = 'toast-action';
    b.textContent = action.label;
    b.addEventListener('click', () => {
      el.classList.add('hidden');
      Promise.resolve(action.run()).catch(e => reportError(action.label + ' failed', e));
    });
    el.append(' ', b);
  }
  el.classList.toggle('error', !!isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), action ? 8000 : isError ? 7000 : 3500);
}

function reportError(context, e) {
  console.error(context, e);
  toast(context + ': ' + (e && e.message ? e.message : e), true);
}

// ── Tools ──

function getTool() {
  const t = state.tool;
  const isHl = t.tool === 'highlighter';
  const kind = isHl ? 'highlighter' : 'pen';
  return { tool: t.tool, color: isHl ? t.hlColor : t.color, width: PEN_WIDTHS[t.sizes[kind]][kind] };
}

// Notebook ink pads always take the Pencil: Select and Region are reading
// tools and mean nothing on a pad.
function getInkTool() {
  const t = getTool();
  if (t.tool === 'select' || t.tool === 'region') return { tool: 'pen', color: state.tool.color, width: PEN_WIDTHS[state.tool.sizes.pen].pen };
  // lasso, pen, highlighter and eraser work on pads as on pages.
  return t;
}

// ── Undo ──

const undoHistory = new History();

function removeStrokes(d, ids) {
  const gone = new Set(ids);
  d.strokes = d.strokes.filter(s => !gone.has(s.id));
  d.erased.push(...ids);
}

// Ink merges by stroke id and erasing an id is permanent, so undo and redo
// bring strokes back under fresh ids. inkAlias records old id -> new id, so
// every older undo step still finds the stroke it refers to.
const inkAlias = new Map();

function liveId(id) {
  while (inkAlias.has(id)) id = inkAlias.get(id);
  return id;
}

function revive(strokes) {
  return strokes.map(s => {
    const id = newId();
    inkAlias.set(liveId(s.id), id);
    return { ...s, id };
  });
}

function inkAdded(docId, page, stroke) {
  saveInk(docId, page, d => d.strokes.push(stroke));
  undoHistory.push({
    label: 'Pen stroke',
    undo: () => saveInk(docId, page, d => removeStrokes(d, [liveId(stroke.id)])),
    redo: () => {
      const [again] = revive([stroke]);
      return saveInk(docId, page, d => d.strokes.push(again));
    },
  });
}

function inkErased(docId, page, ids, label = 'Erase', gesture) {
  let removed = [];
  const done = saveInk(docId, page, d => {
    const gone = new Set(ids);
    removed = d.strokes.filter(s => gone.has(s.id));
    removeStrokes(d, ids);
  });
  undoHistory.push({
    label,
    gesture,
    undo: () => {
      const back = revive(removed);
      return saveInk(docId, page, d => d.strokes.push(...back));
    },
    redo: () => saveInk(docId, page, d => removeStrokes(d, removed.map(s => liveId(s.id)))),
  });
  return done;
}

// Lasso move/resize/recolor/duplicate: `before` strokes are replaced by `after`.
function inkReplaced(docId, page, before, after) {
  saveInk(docId, page, d => {
    removeStrokes(d, before.map(s => s.id));
    d.strokes.push(...after);
  });
  const swap = (out, inn) => () => {
    const gone = out.map(s => liveId(s.id));
    const back = revive(inn);
    return saveInk(docId, page, d => {
      removeStrokes(d, gone);
      d.strokes.push(...back);
    });
  };
  undoHistory.push({ label: 'Edit ink', undo: swap(after, before), redo: swap(before, after) });
}

// Vault writes that can be undone.
async function trackedPut(kind, id, data) {
  const before = store.get(id);
  const prev = before ? structuredClone(before.data) : null;
  const snapshot = structuredClone(data);
  const item = await store.put(kind, id, data);
  undoHistory.push({
    label: kind,
    undo: () => (prev ? store.put(kind, id, prev) : store.remove(id)),
    redo: () => store.put(kind, id, structuredClone(snapshot)),
  });
  return item;
}

function trackedCreate(kind, data) {
  return trackedPut(kind, newId(), data);
}

function trackedUpdate(id, patch) {
  const it = store.get(id);
  return trackedPut(it.kind, id, { ...it.data, ...patch });
}

async function trackedRemove(id, gesture) {
  const it = store.get(id);
  if (!it) return;
  const prev = structuredClone(it.data);
  await store.remove(id);
  undoHistory.push({ label: gesture ? 'Erase' : 'Delete', gesture, undo: () => store.put(it.kind, id, prev), redo: () => store.remove(id) });
}

async function undo() {
  try {
    const e = await undoHistory.undo();
    if (e) toast('Undid ' + e.label.toLowerCase());
  } catch (e) {
    reportError('Undo failed', e);
  }
}

async function redo() {
  try {
    const e = await undoHistory.redo();
    if (e) toast('Redid ' + e.label.toLowerCase());
  } catch (e) {
    reportError('Redo failed', e);
  }
}

function renderUndoButtons() {
  document.querySelectorAll('[data-history="undo"]').forEach(b => { b.disabled = !undoHistory.canUndo; });
  document.querySelectorAll('[data-history="redo"]').forEach(b => { b.disabled = !undoHistory.canRedo; });
}
undoHistory.addEventListener('change', renderUndoButtons);

// Highlights the eraser passed over. Marks that carry work (cards, tasks,
// comments, an understanding state) are left alone: deleting those is an
// explicit action on the mark.
const erasingMarks = new Set();
let eraseWarned = 0;
function eraseMark(a, gesture) {
  if (erasingMarks.has(a.id) || !store.get(a.id)) return;
  const linked = (itemsByAnno().get(a.id) || []).length;
  if (linked || a.data.comment || a.data.status) {
    if (Date.now() - eraseWarned > 4000) {
      eraseWarned = Date.now();
      const why = linked ? 'has cards or tasks' : a.data.comment ? 'has a comment' : 'is marked ' + (a.data.status === 'unclear' ? 'not clear yet' : 'understood');
      toast(`This highlight ${why}, so the eraser keeps it. Tap it and choose Delete.`);
    }
    return;
  }
  erasingMarks.add(a.id);
  trackedRemove(a.id, gesture).catch(e => reportError('Erasing the highlight failed', e)).finally(() => erasingMarks.delete(a.id));
}

function setTool(tool) {
  state.tool.tool = tool;
  document.querySelectorAll('.tool[data-tool]').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === tool);
    b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
  });
  document.body.dataset.tool = tool;
  $('#clear-page').classList.toggle('hidden', tool !== 'eraser');
  // Erase and Lasso use no color, on pages or pads.
  $('#color-group').classList.toggle('hidden', tool === 'eraser' || tool === 'lasso');
  // Switching tools ends a lasso selection.
  window.dispatchEvent(new Event('ink-tool-change'));
  renderColors();
}

// One button shows the current color; tapping it opens the choices.
function renderColors() {
  const isHl = state.tool.tool === 'highlighter';
  const colors = isHl ? HIGHLIGHT_COLORS : INK_COLORS;
  const current = isHl ? state.tool.hlColor : state.tool.color;
  for (const group of [$('#color-group'), $('#note-color-group')]) {
    group.innerHTML = '';
    const btn = document.createElement('button');
    btn.className = 'swatch active';
    btn.style.setProperty('--swatch', current);
    const kind = isHl ? 'highlighter' : 'pen';
    // With Select or Region the chip sets the pen that notebook pads use.
    const label = isHl ? 'Highlighter' : state.tool.tool === 'pen' ? 'Pen' : 'Notebook pen';
    btn.title = `${label}: ${COLOR_NAMES[current].toLowerCase()}, ${state.tool.sizes[kind]} (tap for colors and sizes)`;
    btn.dataset.size = state.tool.sizes[kind];
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-expanded', 'false');
    const menu = document.createElement('div');
    menu.className = 'swatch-menu hidden';
    for (const c of colors) {
      const b = document.createElement('button');
      b.className = 'swatch' + (c === current ? ' active' : '');
      b.style.setProperty('--swatch', c);
      b.title = COLOR_NAMES[c];
      b.setAttribute('aria-label', COLOR_NAMES[c]);
      b.addEventListener('click', () => {
        if (isHl) state.tool.hlColor = c;
        else state.tool.color = c;
        renderColors();
      });
      menu.appendChild(b);
    }
    const sizes = document.createElement('div');
    sizes.className = 'size-row';
    for (const size of PEN_SIZES) {
      const b = document.createElement('button');
      b.className = 'size-dot size-' + size + (size === state.tool.sizes[kind] ? ' active' : '');
      b.title = size[0].toUpperCase() + size.slice(1) + ' line';
      b.setAttribute('aria-label', b.title);
      b.setAttribute('aria-pressed', String(size === state.tool.sizes[kind]));
      b.addEventListener('click', e => {
        e.stopPropagation();
        state.tool.sizes[kind] = size;
        try {
          localStorage.setItem(kind === 'pen' ? 'reader.penSize' : 'reader.hlSize', size);
        } catch (err) {
          console.warn('Could not remember the pen size', err);
        }
        renderColors();
      });
      sizes.appendChild(b);
    }
    menu.appendChild(sizes);
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const open = menu.classList.toggle('hidden') === false;
      btn.setAttribute('aria-expanded', String(open));
    });
    group.append(btn, menu);
  }
}

// ── Routing ──

function parseHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.has('doc')) return { view: 'doc', id: h.get('doc'), page: +h.get('p') || null, anno: h.get('a'), q: h.get('q') };
  if (h.has('note')) return { view: 'note', id: h.get('note') };
  if (h.has('study')) return { view: 'study', task: h.get('t') };
  if (h.has('space')) return { view: 'space', id: h.get('space') };
  if (h.has('join')) return { view: 'join', code: inviteCodeFrom(h.get('join')) };
  return { view: 'empty' };
}

function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function route() {
  const r = parseHash();
  hideActions();
  // A dialog belongs to the view it was opened in.
  const dlg = $('#dialog');
  if (dlg.open) dlg.close('cancel');
  const exists = id => (r.view === 'note' ? (store.get(id) && !isTrashed(store.get(id))) || pendingNotes.has(id) || noteBackup(id) : liveDoc(id));
  if ((r.view === 'doc' || r.view === 'note') && !exists(r.id)) {
    const trashedDoc = isTrashed(store.get(r.id)) ? store.get(r.id) : null;
    if (trashedDoc) {
      const target = location.hash;
      toast(trashedDoc.kind === 'note' ? 'That note is in Recently deleted.' : 'That paper is in Recently deleted.', false, {
        label: 'Restore',
        run: async () => {
          await trackedUpdate(trashedDoc.id, { trashedAt: undefined });
          navigate(target);
        },
      });
    } else {
      toast(r.view === 'note' ? 'That note was empty or has been deleted' : 'That paper is not in your library', r.view !== 'note');
    }
    // From inside the app: stay where you were. On a fresh load: resume.
    if (state.routedHash) {
      history.replaceState(null, '', state.routedHash);
      return;
    }
    const last = localStorage.getItem('reader.last');
    const lr = last && new URLSearchParams(last.slice(1));
    const lastId = lr && (lr.get('doc') || lr.get('note'));
    history.replaceState(null, '', lastId && store.get(lastId) ? last : location.pathname);
    return route();
  }
  // In portrait the panel covers the page, so it does not follow you around.
  if (NARROW.matches && state.panelOpen) state.panelOpen = false;
  // On narrow screens the library covers the content: any navigation out of
  // it (even to the paper already open) puts it away, before slow loading.
  if (NARROW.matches && r.view !== 'empty') setSidebar(false);
  if (r.view === 'doc' && liveDoc(r.id)) {
    await openDoc(r.id, r.page, r.anno, r.q);
  } else if (r.view === 'note' && exists(r.id)) {
    openNoteView(r.id);
    if (pendingNotes.has(r.id)) $('#note-root .note-title')?.focus();
  } else if (r.view === 'space') {
    showView('space');
    await openSpace(r.id);
  } else if (r.view === 'join') {
    showView('space');
    await joinFromLink(r.code);
  } else if (r.view === 'study') {
    showView('study');
    if (state.review && state.review.done) state.review = null;
    renderStudy();
    if (r.task) focusStudyItem(r.task);
  } else {
    showView('empty');
  }
  state.routedHash = location.hash || '#';
  // Only saved items: an unsaved new note is no place to resume.
  if ((r.view === 'doc' || r.view === 'note') && store.get(r.id)) {
    try {
      localStorage.setItem('reader.last', location.hash);
    } catch (e) {
      console.warn('Could not remember the last page', e);
    }
  }
  renderSidebar();
}

function showView(view) {
  if (state.view === 'note' && view !== 'note') closeNoteView();
  if (state.view === 'doc' && view !== 'doc') closeDoc();
  state.view = view;
  for (const v of ['empty', 'doc', 'note', 'study', 'space']) $('#view-' + v).classList.toggle('hidden', v !== view);
  $('#panel').classList.toggle('hidden', !(state.panelOpen && (view === 'doc' || view === 'note')));
  const titles = { empty: '', study: 'Study', space: 'Space' };
  if (view in titles) $('#view-title').textContent = titles[view];
  // The library is the way forward from the empty view; elsewhere it covers
  // the content on narrow screens.
  if (view === 'empty') setSidebar(true);
  else if (NARROW.matches || (view === 'doc' && CRAMPED.matches)) setSidebar(false);
}

// ── Sidebar ──

function setSidebar(open) {
  document.body.classList.toggle('sidebar-closed', !open);
  $('#sidebar-toggle').setAttribute('aria-expanded', String(open));
}

function renderSidebar() {
  const docs = store.all('doc').filter(d => !isTrashed(d)).sort((a, b) => b.updatedAt - a.updatedAt);
  renderTrash(store.all().filter(isTrashed));
  const notes = store.all('note').filter(n => !isTrashed(n)).sort((a, b) => b.updatedAt - a.updatedAt);

  const markCounts = new Map();
  for (const a of store.all('anno')) markCounts.set(a.data.docId, (markCounts.get(a.data.docId) || 0) + 1);

  const docList = $('#doc-list');
  docList.innerHTML = '';
  if (!docs.length) docList.innerHTML = '<li class="side-empty">No papers yet</li>';
  for (const d of docs) {
    const li = document.createElement('li');
    const marks = markCounts.get(d.id) || 0;
    li.className = 'side-row';
    li.innerHTML = `<a href="#doc=${d.id}" class="side-item${state.docId === d.id ? ' active' : ''}">
      <span class="side-item-title"></span><span class="side-item-meta">${d.data.pages} pp${marks ? ' &middot; ' + marks + ' marks' : ''}</span></a>
      <button class="icon-btn side-more" aria-label="Rename or remove paper" title="Rename or remove">&#8943;</button>`;
    li.querySelector('.side-item-title').textContent = d.data.title;
    li.querySelector('.side-more').addEventListener('click', () => paperDialog(d.id));
    docList.appendChild(li);
  }

  const noteList = $('#note-list');
  noteList.innerHTML = '';
  if (!notes.length) noteList.innerHTML = '<li class="side-empty">No notes yet</li>';
  for (const n of notes) {
    const li = document.createElement('li');
    li.innerHTML = `<a href="#note=${n.id}" class="side-item${state.noteId === n.id && state.view === 'note' ? ' active' : ''}"><span class="side-item-title"></span></a>`;
    li.querySelector('.side-item-title').textContent = noteTitle(n);
    noteList.appendChild(li);
  }

  const q = studyQueue(store.all().filter(it => !(it.data.docId && isTrashed(store.get(it.data.docId)))), Date.now());
  const parts = [];
  if (q.dueCards.length) parts.push(`<span class="count due">${q.dueCards.length} due</span>`);
  if (q.toReview.length) parts.push(`<span class="count ready">${q.toReview.length} to read</span>`);
  if (q.open.length) parts.push(`<span class="count open">${q.open.length} open</span>`);
  $('#study-counts').innerHTML = parts.join('') || '<span class="count">all clear</span>';
  $('#open-study').classList.toggle('active', state.view === 'study');
  renderSpaceList();
}

// ── Search ──

let lastQuery = '';

function search(q) {
  const box = $('#search-results');
  q = q.trim().toLowerCase();
  if (!q) {
    box.classList.add('hidden');
    return;
  }
  const hits = [];
  for (const it of visibleItems()) {
    let text = '', label = '', href = '';
    if (it.kind === 'doc') { text = it.data.title + ' ' + (it.data.authors || ''); label = 'Paper'; href = '#doc=' + it.id; }
    else if (it.kind === 'note') { text = it.data.title + '\n' + noteText(it); label = 'Note'; href = '#note=' + it.id; }
    else if (it.kind === 'anno') { text = it.data.quote + ' ' + (it.data.comment || ''); label = 'p. ' + it.data.page; href = `#doc=${it.data.docId}&a=${it.id}`; }
    else if (it.kind === 'card') { text = it.data.front + ' ' + it.data.back; label = 'Card'; href = markHref(it) || '#study'; }
    else if (it.kind === 'task' && it.data.type === 'explain') {
      text = it.data.text + ' ' + (it.data.explanation || '');
      label = 'Explain';
      // Study lists explanations, and open explain tasks; a closed one with nothing to read goes to its passage.
      const inStudy = it.data.explanation || it.data.status !== 'done';
      href = inStudy || !markHref(it) ? '#study&t=' + it.id : markHref(it);
    }
    else continue;
    const at = text.toLowerCase().indexOf(q);
    if (at < 0) continue;
    text = text.replace(/[#*>`$]+/g, '').replace(/\\(operatorname|mathrm|text)\{([^}]*)\}/g, '$2');
    const at2 = text.toLowerCase().indexOf(q);
    let from = Math.max(0, (at2 < 0 ? at : at2) - 30);
    while (from > 0 && /\S/.test(text[from - 1])) from--;
    const title = it.kind === 'doc' ? it.data.title : it.kind === 'note' ? noteTitle(it) : (from > 0 ? '\u2026' : '') + snippet(text.slice(from), 90);
    hits.push({ label, href, title, rank: it.kind === 'doc' || it.kind === 'note' ? 0 : 1 });
  }
  hits.sort((a, b) => a.rank - b.rank);
  box.innerHTML = hits.length ? '' : '<div class="side-empty no-matches">No matches</div>';
  appendSearchHits(box, hits.slice(0, 40));
  box.classList.remove('hidden');
  searchPaperText(q, box);
}

function appendSearchHits(box, hits) {
  for (const h of hits) {
    const a = document.createElement('a');
    a.className = 'search-hit';
    a.href = h.href;
    a.innerHTML = '<span class="search-kind"></span><span class="search-title"></span>';
    a.querySelector('.search-kind').textContent = h.label;
    a.querySelector('.search-title').textContent = h.title;
    box.appendChild(a);
  }
}

// ── Full-text search of papers ──

// Page texts of papers, extracted once per device when a paper is opened.
let textIndex = null; // Map docId -> [page text]

async function loadTextIndex() {
  if (!textIndex) textIndex = new Map((await store.allText()).map(r => [r.id, r.pages]));
  return textIndex;
}

// Extracts and stores a paper's text in the background after it opens.
async function indexPaperText(docId, view) {
  const index = await loadTextIndex();
  if (index.has(docId)) return;
  const pages = [];
  for (let n = 1; n <= view.numPages; n++) {
    if (state.pdf !== view) return; // paper closed; next open retries
    pages.push(await view.pageText(n));
  }
  await store.putText(docId, pages);
  index.set(docId, pages);
}

// Appends "p. N" hits from the text of every indexed paper.
async function searchPaperText(q, box) {
  const query = q;
  let index;
  try {
    index = await loadTextIndex();
  } catch (e) {
    console.error('Search index unavailable', e);
    return;
  }
  if (query !== lastQuery.trim().toLowerCase()) return;
  const hits = [];
  for (const [docId, pages] of index) {
    const doc = liveDoc(docId);
    if (!doc) continue;
    let perDoc = 0;
    pages.forEach((text, i) => {
      if (perDoc >= 8) return;
      const at = text.toLowerCase().indexOf(query);
      if (at < 0) return;
      perDoc++;
      hits.push({
        label: 'p. ' + (i + 1),
        href: `#doc=${docId}&p=${i + 1}&q=${encodeURIComponent(query)}`,
        title: snippet(doc.data.title, 40) + ': ' + contextSnippet(text, at, query.length),
      });
    });
  }
  if (!hits.length) return;
  box.querySelector('.no-matches')?.remove();
  const head = document.createElement('div');
  head.className = 'search-section';
  head.textContent = 'In the papers';
  box.appendChild(head);
  appendSearchHits(box, hits.slice(0, 40));
}

// [before, match, after] with the original spacing, cut at word boundaries.
function splitAround(text, at, len, radius) {
  let from = Math.max(0, at - radius);
  let to = Math.min(text.length, at + len + radius);
  while (from > 0 && /\S/.test(text[from - 1])) from--;
  while (to < text.length && /\S/.test(text[to])) to++;
  const clean = s => s.replace(/\s+/g, ' ');
  return [
    (from > 0 ? '\u2026' : '') + clean(text.slice(from, at)).replace(/^ /, ''),
    text.slice(at, at + len),
    clean(text.slice(at + len, to)).replace(/ $/, '') + (to < text.length ? '\u2026' : ''),
  ];
}

// "...words around the match..." cut at word boundaries.
function contextSnippet(text, at, len, radius = 50) {
  let from = Math.max(0, at - radius);
  let to = Math.min(text.length, at + len + radius);
  while (from > 0 && /\S/.test(text[from - 1])) from--;
  while (to < text.length && /\S/.test(text[to])) to++;
  return (from > 0 ? '\u2026' : '') + text.slice(from, to).replace(/\s+/g, ' ').trim() + (to < text.length ? '\u2026' : '');
}

// Link to the passage a card or task came from, if it still exists.
function markHref(it) {
  const a = it.data.annoId && store.get(it.data.annoId);
  return a ? `#doc=${a.data.docId}&a=${a.id}` : null;
}

// ── Links between notes, papers and passages ──

function linkIndex() {
  if (!state.links) state.links = buildLinkIndex(visibleItems());
  return state.links;
}

function resolveLink(link) {
  if (link.type === 'anno') {
    const a = store.get(link.id);
    if (!a) return { label: link.label || 'missing passage', cls: 'wl-missing', attrs: { kind: 'missing' } };
    const doc = store.get(a.data.docId);
    const label = link.label || (a.data.type === 'region' ? `${doc ? doc.data.title + ', ' : ''}p. ${a.data.page} region` : '“' + snippet(a.data.quote, 60) + '”');
    return { label, cls: 'wl-anno', attrs: { kind: 'anno', id: a.id } };
  }
  const idx = linkIndex();
  const key = normTitle(link.title);
  const label = link.label || link.title;
  if (idx.notesByTitle.has(key)) return { label, cls: 'wl-note', attrs: { kind: 'note', id: idx.notesByTitle.get(key) } };
  if (idx.docsByTitle.has(key)) return { label, cls: 'wl-doc', attrs: { kind: 'doc', id: idx.docsByTitle.get(key) } };
  // A paper in Recently deleted: offer to restore it, never make a stray note.
  const binned = store.all('doc').find(d => isTrashed(d) && normTitle(d.data.title) === key);
  if (binned) return { label, cls: 'wl-missing wl-trashed', attrs: { kind: 'trashed', id: binned.id } };
  return { label, cls: 'wl-missing', attrs: { kind: 'new', title: link.title } };
}

// Following a link to a note that does not exist yet creates it (as in Obsidian).
async function openLink(el) {
  const { kind, id, title } = el.dataset;
  if (kind === 'note') navigate('#note=' + id);
  else if (kind === 'doc') navigate('#doc=' + id);
  else if (kind === 'anno') {
    const a = store.get(id);
    navigate(`#doc=${a.data.docId}&a=${id}`);
  } else if (kind === 'trashed') {
    toast('That paper is in Recently deleted.', false, {
      label: 'Restore',
      run: async () => {
        await trackedUpdate(id, { trashedAt: undefined });
        navigate('#doc=' + id);
      },
    });
  } else if (kind === 'new') {
    const note = await store.create('note', { title, blocks: [{ id: newId(), type: 'md', text: '' }] });
    navigate('#note=' + note.id);
  }
}

function titles() {
  return [
    ...store.all('note').filter(n => !isTrashed(n) && n.data.title && n.data.title.trim()).map(n => ({ title: n.data.title, kind: 'note' })),
    ...store.all('doc').filter(d => !isTrashed(d)).map(d => ({ title: d.data.title, kind: 'paper' })),
  ];
}

function renderNoteLinks(box, noteId) {
  const idx = linkIndex();
  const back = [...(idx.backlinks.get(noteId) || [])].map(id => store.get(id)).filter(Boolean);
  box.innerHTML = back.length ? '<h4>Linked from</h4>' : '';
  for (const n of back) {
    const a = document.createElement('a');
    a.href = '#note=' + n.id;
    a.className = 'chip';
    a.textContent = noteTitle(n);
    box.appendChild(a);
  }
}

// A note's title changed: links to the old title follow it.
async function noteRenamed(oldTitle, newTitle) {
  if (!oldTitle.trim()) return;
  try {
    const n = await retitleLinks(oldTitle, newTitle);
    if (n) toast(`Updated links in ${n} note${n === 1 ? '' : 's'}`);
  } catch (e) {
    reportError('Updating links to the renamed note failed', e);
  }
}

const editorApp = { store, getTool: getInkTool, resolveLink, openLink, titles, toast, renderNoteLinks, history: undoHistory, noteRenamed };
const mainEditor = new NoteEditor($('#note-root'), editorApp);
const sideEditor = new NoteEditor($('#doc-notebook'), editorApp);

// ── Notes view ──

function openNoteView(noteId) {
  if (state.view === 'note' && state.noteId !== noteId) closeNoteView();
  showView('note');
  state.noteId = noteId;
  mainEditor.open(noteId, pendingNotes.get(noteId));
  $('#view-title').textContent = mainEditor.draft.title || 'Untitled';
  renderPanel();
}

function closeNoteView() {
  mainEditor.close();
  // A new note that was never edited was never saved; forget it.
  if (state.noteId && !store.get(state.noteId)) pendingNotes.delete(state.noteId);
}

function newNote() {
  const id = newId();
  pendingNotes.set(id, { title: '', blocks: [{ id: newId(), type: 'md', text: '' }] });
  navigate('#note=' + id);
}

// ── Documents ──

async function importFiles(files) {
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      toast(file.name + ' is not a PDF', true);
      continue;
    }
    try {
      if (file.size > MAX_PDF_BYTES) {
        toast(`${file.name} is ${Math.round(file.size / 1048576)} MB; the limit is ${MAX_PDF_BYTES / 1048576} MB`, true);
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      navigate('#doc=' + (await addPdf(bytes, file.name)));
    } catch (e) {
      reportError('Could not add ' + file.name, e);
    }
  }
}

// Adds PDF bytes to the library (or brings a trashed copy back) and returns
// its id. known: title and authors to use instead of the file's own metadata,
// for a paper added from a space's shelf.
async function addPdf(bytes, filename, known) {
  const id = await store.addFile(bytes);
  if (isTrashed(store.get(id))) {
    // Adding a paper that is in the trash brings it back, marks and all.
    await trackedUpdate(id, { trashedAt: undefined });
    toast('Restored from Recently deleted, with its marks');
  } else if (!store.get(id)) {
    const meta = await readPdfInfo(bytes);
    const fallback = filename.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ');
    const title = known?.title || (meta.title && meta.title.length > 3 && !/^untitled|\.(docx?|tex|dvi)$/i.test(meta.title) ? meta.title : fallback);
    const authors = known?.authors || meta.authors;
    await store.put('doc', id, {
      title: title.slice(0, 500),
      filename: filename.slice(0, 300),
      pages: meta.pages,
      size: bytes.length,
      authors: authors ? authors.slice(0, 2000) : undefined,
    });
  }
  return id;
}

function closeDoc() {
  sideEditor.close();
  state.thread = null;
  renderThread();
  if (state.notebookBehind) state.notebookOpen = true;
  state.notebookBehind = false;
  if (state.pdf) state.pdf.destroy();
  state.pdf = null;
  state.docId = null;
}

let pageSaveTimer = null;

async function openDoc(docId, page, annoId, query) {
  const doc = store.get(docId);
  if (state.docId !== docId) {
    showView('doc');
    closeDoc();
    state.docId = docId;
    // A filter left on from another paper made marks look lost (tester U6).
    state.panelFilter = 'all';
    $('#view-title').textContent = doc.data.title;
    const scroll = $('#pdf-scroll');
    touchSel.clear();
    scroll.innerHTML = '<div class="loading">Loading PDF...</div>';

    let bytes;
    try {
      bytes = await store.getFile(docId);
    } catch (e) {
      scroll.innerHTML = '';
      const msg = document.createElement('div');
      msg.className = 'loading error';
      msg.textContent = e.message;
      scroll.appendChild(msg);
      return;
    }
    if (state.docId !== docId) return;

    const view = new PdfView(scroll, {
      getTool,
      fingersDraw: () => !hasPen(),
      onInkAdd: (p, stroke) => inkAdded(docId, p, stroke),
      onInkErase: (p, ids, gesture) => inkErased(docId, p, ids, 'Erase', gesture),
      onInkTransform: (p, before, after) => inkReplaced(docId, p, before, after),
      onEraseMark: (a, gesture) => eraseMark(a, gesture),
      onRegion: (p, rect) => showActions({ kind: 'region', page: p, rects: [rect], quote: view.textIn(p, rect) }),
      // Pencil tap on a mark opens it without switching to Select (#18).
      onTapMark: tapMark,
      onTapAway: () => {
        if (!state.target) return false;
        hideActions();
        return true;
      },
    });
    state.pdf = view;
    let n;
    try {
      n = await view.load(bytes);
    } catch (e) {
      // Another paper was opened while this one loaded.
      if (e.closed || state.pdf !== view) return;
      throw e;
    }
    if (state.pdf !== view) return;
    $('#page-count').textContent = '/ ' + n;
    $('#page-input').max = n;
    if (doc.data.pages !== n) store.update(docId, { pages: n });
    // Fit shows the zoom level when zoomed; tapping it goes back to fit.
    const zoomLabel = () => {
      const z = Math.round(view.zoom * 100);
      $('#zoom-fit').textContent = z === 100 ? 'Fit' : z + '%';
      $('#view-doc').classList.toggle('zoomed', z !== 100);
      $('#zoom-fit').title = z === 100 ? 'Fit width' : `Zoom ${z}% of fit width: tap to fit`;
    };
    zoomLabel();
    view.addEventListener('zoom', zoomLabel);
    view.addEventListener('page', e => {
      $('#page-input').value = e.detail;
      markCurrentSection();
      // Locally at once (survives an immediate reload), synced after a pause.
      try {
        localStorage.setItem('reader.page.' + docId, String(e.detail));
      } catch (err) {
        console.warn('Could not remember the page', err);
      }
      clearTimeout(pageSaveTimer);
      pageSaveTimer = setTimeout(() => {
        const d = store.get(docId);
        if (d && d.data.lastPage !== e.detail) store.update(docId, { lastPage: e.detail });
      }, 4000);
    });
    let sectionFrame = 0;
    $('#pdf-scroll').addEventListener('scroll', () => {
      if (sectionFrame || state.pdf !== view || !state.panelOpen || state.panelMode !== 'contents') return;
      sectionFrame = requestAnimationFrame(() => {
        sectionFrame = 0;
        markCurrentSection();
      });
    }, { passive: true, signal: view.signal });
    refreshDocOverlays();
    // Open the notebook first: it changes the PDF pane's size, and the
    // scroll position must be set for the final size.
    await applyNotebook();
    if (state.pdf !== view) return;
    const localPage = +localStorage.getItem('reader.page.' + docId) || 0;
    view.goTo(page || localPage || doc.data.lastPage || 1, 0, 'instant');
    indexPaperText(docId, view).catch(e => console.error('Indexing the paper text failed', e));
  } else if (page) {
    state.pdf.goTo(page);
  }
  // From a search hit: highlight the words on that page.
  if (query && page) state.pdf.markText(page, query);
  if (annoId) {
    const a = store.get(annoId);
    if (a) state.pdf.showAnno(a);
  }
  renderPanel();
}

// Cards and tasks grouped by the mark they belong to, in one pass.
function itemsByAnno() {
  const map = new Map();
  for (const it of store.all()) {
    // Tasks are explanations; older vaults also hold follow-up, question and derive tasks, which are no longer shown.
    if (!it.data.annoId || !(it.kind === 'card' || (it.kind === 'task' && it.data.type === 'explain'))) continue;
    if (!map.has(it.data.annoId)) map.set(it.data.annoId, []);
    map.get(it.data.annoId).push(it);
  }
  return map;
}

// The state of a mark's explanation, drawn as a chip at the end of the mark.
function explainChip(anno, linked) {
  const t = linked.filter(it => it.kind === 'task' && it.data.type === 'explain').sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!t) return null;
  const gen = explainState(t);
  if (gen === 'writing') return { state: 'writing', text: '…', title: 'Explanation being written' };
  if (gen === 'failed' || gen === 'interrupted') return { state: 'failed', text: '!', title: 'Explanation failed: ' + (t.data.error || 'interrupted') };
  if (!t.data.explanation) return null;
  if (anno.data.status === 'understood' || t.data.status === 'done') return { state: 'understood', text: '✓', title: 'Explained, understood' };
  const turns = 1 + (t.data.followups || []).length;
  return { state: 'unclear', text: turns > 1 ? '?' + turns : '?', title: `Explained, not clear yet (${turns} ${turns > 1 ? 'answers' : 'answer'})` };
}

function refreshDocOverlays() {
  if (!state.pdf) return;
  const openAnno = threadAnno()?.id;
  const byAnno = itemsByAnno();
  const annos = store.forDoc(state.docId, 'anno').map(a => {
    const linked = byAnno.get(a.id) || [];
    const chip = explainChip(a, linked);
    // The chip shows the explanation; the margin marker keeps cards and comments.
    const labels = linked.filter(it => !chip || it.kind === 'card').map(it => (it.kind === 'card' ? 'Card' : 'Explain'));
    const details = linked.map(it => (it.kind === 'card'
      ? 'Card: ' + snippet(it.data.front, 60)
      : 'Explain: ' + snippet(it.data.text.replace(/^Explain:\s*/, ''), 60)));
    let marker = labels.map(l => l[0]).join('');
    if (a.data.status === 'unclear' && !chip) marker = '?' + marker;
    // Regions have no text to tap: a small tag shows they are marks.
    if (!marker && a.data.type === 'region') marker = 'Eq';
    const markerTitle = [
      a.data.status === 'unclear' ? 'Not understood yet' : a.data.status === 'understood' ? 'Understood' : '',
      ...details,
      a.data.comment ? 'Comment: ' + a.data.comment : '',
    ].filter(Boolean).join('\n');
    return { ...a, marker, markerTitle, chip, open: a.id === openAnno };
  });
  // A draft's mark is saved only on send; it is drawn meanwhile so the passage stays shown.
  const draft = state.thread?.draft;
  if (draft && !draft.saved && draft.anno.data.docId === state.docId) annos.push({ ...draft.anno, open: true, draft: true });
  state.pdf.setAnnos(annos);
  state.pdf.setBookmarks(pageBookmarks(state.docId).map(b => b.page));
  for (const ink of store.forDoc(state.docId, 'ink')) state.pdf.setInk(ink.data.page, ink.data.strokes);
}

// Ink writes are serialized per page so quick strokes never overwrite each other.
const inkQueues = new Map();
function saveInk(docId, page, mutate) {
  const id = inkId(docId, page);
  const prev = inkQueues.get(id) || Promise.resolve();
  const next = prev.then(() => {
    const cur = store.get(id);
    const data = cur ? structuredClone(cur.data) : { docId, page, strokes: [], erased: [] };
    mutate(data);
    if (data.erased.length > 5000) data.erased = data.erased.slice(-5000);
    return store.put('ink', id, data);
  }).catch(e => reportError('Saving ink failed', e));
  inkQueues.set(id, next);
  return next;
}

// Rewrites [[Old title]] links in every note after a rename, keeping any
// |label, as Obsidian does. Undoable with the rename it belongs to.
async function retitleLinks(oldTitle, newTitle) {
  const key = normTitle(oldTitle);
  if (!key || !newTitle.trim() || key === normTitle(newTitle)) return 0;
  let changed = 0;
  for (const note of store.all('note')) {
    let touched = false;
    const blocks = note.data.blocks.map(b => {
      if (b.type !== 'md') return b;
      const text = b.text.replace(WIKILINK, (m, target, label) => {
        if (normTitle(target) !== key) return m;
        touched = true;
        return `[[${newTitle}${label !== undefined ? '|' + label : ''}]]`;
      });
      return text === b.text ? b : { ...b, text };
    });
    if (touched) {
      changed++;
      await trackedPut('note', note.id, { ...note.data, blocks });
    }
  }
  return changed;
}

function renderTrash(trashed) {
  const box = $('#trash');
  box.classList.toggle('hidden', !trashed.length);
  if (!trashed.length) return;
  box.querySelector('summary').textContent = `Recently deleted (${trashed.length})`;
  const list = box.querySelector('ul');
  list.innerHTML = '';
  for (const d of trashed.sort((a, b) => b.data.trashedAt - a.data.trashedAt)) {
    const days = Math.max(0, Math.ceil((d.data.trashedAt + TRASH_DAYS * DAY_MS - Date.now()) / DAY_MS));
    const li = document.createElement('li');
    li.className = 'trash-item';
    li.dataset.doc = d.id;
    li.innerHTML = `<div class="trash-title"></div><div class="side-item-meta">${d.kind === 'note' ? 'Note' : 'Paper'} \u00b7 deleted for good in ${days} day${days === 1 ? '' : 's'}</div>
      <div class="trash-actions"><button class="btn-small" data-act="restore">Restore</button><button class="btn-small danger" data-act="purge">Delete now</button></div>`;
    const name = d.kind === 'note' ? noteTitle(d) : d.data.title;
    li.querySelector('.trash-title').textContent = name;
    li.querySelector('[data-act="restore"]').addEventListener('click', async () => {
      try {
        await trackedUpdate(d.id, { trashedAt: undefined });
        toast('Restored ' + snippet(name, 50));
        navigate((d.kind === 'note' ? '#note=' : '#doc=') + d.id);
      } catch (e) {
        reportError('Restoring failed', e);
      }
    });
    li.querySelector('[data-act="purge"]').addEventListener('click', async () => {
      if (!confirm(d.kind === 'note' ? `Delete "${name}" for good? This cannot be undone.` : `Delete "${name}" for good, with its marks and ink? Cards, tasks and notes are kept. This cannot be undone.`)) return;
      try {
        if (d.kind === 'note') await store.remove(d.id);
        else await purgePaper(d.id);
        toast('Deleted for good');
      } catch (e) {
        reportError('Deleting failed', e);
      }
    });
    list.appendChild(li);
  }
}

// The paper as a PDF with its ink, highlights and regions drawn in.
async function exportPaper(docId) {
  const doc = store.get(docId);
  toast('Preparing the annotated PDF...');
  const bytes = await store.getFile(docId);
  const out = await withPaper(docId, view => exportAnnotatedPdf(bytes, view, {
    annos: store.forDoc(docId, 'anno'),
    inks: store.forDoc(docId, 'ink'),
  }));
  const name = (doc.data.title || 'paper').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 120).trim() + ' (annotated).pdf';
  const how = await deliverPdf(out, name);
  if (how === 'downloaded') toast('Annotated PDF downloaded');
}

// Rename a paper, or remove it with its marks and ink. Cards, tasks and notes
// are study material and stay.
async function paperDialog(docId) {
  const doc = store.get(docId);
  if (!doc) return;
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form">
      <h3>Paper</h3>
      <label>Title <input type="text" name="title" maxlength="500"></label>
      <label>Authors <input type="text" name="authors" maxlength="2000"></label>
      <p class="muted paper-meta"></p>
      <button type="button" class="btn btn-secondary" data-export>Export with annotations</button>
      <div class="dialog-actions">
        <button value="remove" class="btn btn-secondary danger">Remove paper</button>
        <span class="spacer"></span>
        <button value="cancel" class="btn btn-secondary">Cancel</button>
        <button value="ok" class="btn btn-primary">Save</button>
      </div>
    </form>`;
  const title = dlg.querySelector('[name=title]');
  title.value = doc.data.title;
  const authors = dlg.querySelector('[name=authors]');
  authors.value = doc.data.authors || '';
  const marks = store.forDoc(docId, 'anno').length;
  dlg.querySelector('[value="remove"]').textContent = 'Move to Recently deleted';
  dlg.querySelector('[data-export]').addEventListener('click', () => {
    dlg.close('cancel');
    exportPaper(docId).catch(e => reportError('Export failed', e));
  });
  dlg.querySelector('.paper-meta').textContent = `${doc.data.filename} \u00b7 ${doc.data.pages} pages \u00b7 ${marks} marks`;
  const done = new Promise(r => { dlg.onclose = r; });
  dlg.showModal();
  await done;
  try {
    if (dlg.returnValue === 'ok' && authors.value.trim() !== (doc.data.authors || '')) {
      await trackedUpdate(docId, { authors: authors.value.trim() || undefined });
    }
    if (dlg.returnValue === 'ok' && title.value.trim() && title.value.trim() !== doc.data.title) {
      const newTitle = title.value.trim();
      const n = await undoHistory.batch('Rename', async () => {
        await trackedUpdate(docId, { title: newTitle });
        const nb = paperNotebook(docId);
        if (nb && nb.data.title === ('Notes: ' + doc.data.title).slice(0, 300)) {
          await trackedUpdate(nb.id, { title: ('Notes: ' + newTitle).slice(0, 300) });
        }
        return retitleLinks(doc.data.title, newTitle);
      });
      if (state.docId === docId) $('#view-title').textContent = newTitle;
      if (n) toast(`Renamed; updated links in ${n} note${n === 1 ? '' : 's'}`);
    } else if (dlg.returnValue === 'remove') {
      if (state.docId === docId) navigate('#');
      await trackedUpdate(docId, { trashedAt: Date.now() });
      toast(`Moved to Recently deleted for ${TRASH_DAYS} days: Undo or restore it from the library`);
    }
  } catch (e) {
    reportError('Updating the paper failed', e);
  }
}

// ── Paper notebook (split view) ──

// One notebook per paper, with an id derived from the paper, so two devices
// that open it offline create the same note (and sync merges it) rather than
// two notebooks.
function notebookId(docId) {
  return 'nb-' + docId.slice(0, 40);
}

function paperNotebook(docId) {
  return store.get(notebookId(docId)) || store.all('note').find(n => n.data.notebookFor === docId);
}

async function ensurePaperNotebook(docId) {
  const existing = paperNotebook(docId);
  // Opening the notebook of a paper brings it back from Recently deleted.
  if (existing && isTrashed(existing)) return trackedUpdate(existing.id, { trashedAt: undefined });
  if (existing) return existing;
  const doc = store.get(docId);
  // Deterministic content too: two untouched notebooks from two devices are
  // identical, so merging them makes no conflict copy.
  return store.put('note', notebookId(docId), {
    title: ('Notes: ' + doc.data.title).slice(0, 300),
    notebookFor: docId,
    blocks: [{ id: 'nbb-' + docId.slice(0, 40), type: 'md', text: `Reading [[${doc.data.title}]]\n` }],
  });
}

async function applyNotebook() {
  const pane = $('#doc-notebook');
  pane.classList.toggle('hidden', !state.notebookOpen);
  $('#split-handle').classList.toggle('hidden', !state.notebookOpen && !state.thread);
  $('#toggle-notebook').classList.toggle('active', state.notebookOpen);
  $('#toggle-notebook').setAttribute('aria-pressed', String(state.notebookOpen));
  if (!state.docId) return;
  if (state.notebookOpen) {
    const note = await ensurePaperNotebook(state.docId);
    if (sideEditor.noteId !== note.id) sideEditor.open(note.id);
  } else {
    sideEditor.close();
  }
  // The PDF view re-fits itself when its pane changes size.
}

// Drag (or arrow keys on) the handle between the PDF and the notebook. The
// notebook's share is kept per orientation: side by side, or stacked.
function wireSplitHandle() {
  const handle = $('#split-handle');
  const split = $('.doc-split');
  const key = () => (NARROW.matches ? 'reader.nbSizeV' : 'reader.nbSize');
  const prop = () => (NARROW.matches ? '--nb-size-v' : '--nb-size');
  const apply = frac => {
    const f = Math.min(0.8, Math.max(0.2, frac));
    split.style.setProperty(prop(), String(f));
    handle.setAttribute('aria-valuenow', String(Math.round(f * 100)));
    return f;
  };
  const save = f => {
    try {
      localStorage.setItem(key(), String(f));
    } catch (e) {
      console.warn('Could not remember the notebook size', e);
    }
  };
  for (const [k, p] of [['reader.nbSize', '--nb-size'], ['reader.nbSizeV', '--nb-size-v']]) {
    const v = parseFloat(localStorage.getItem(k));
    if (v >= 0.2 && v <= 0.8) split.style.setProperty(p, String(v));
  }
  handle.setAttribute('aria-orientation', NARROW.matches ? 'horizontal' : 'vertical');
  NARROW.addEventListener('change', () => handle.setAttribute('aria-orientation', NARROW.matches ? 'horizontal' : 'vertical'));

  let dragging = false;
  let frac = 0;
  handle.addEventListener('pointerdown', e => {
    e.preventDefault();
    dragging = true;
    handle.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', e => {
    if (!dragging) return;
    const r = split.getBoundingClientRect();
    frac = apply(NARROW.matches ? (r.bottom - e.clientY) / r.height : (r.right - e.clientX) / r.width);
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    if (frac) save(frac);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('keydown', e => {
    const grow = NARROW.matches ? 'ArrowUp' : 'ArrowLeft';
    const shrink = NARROW.matches ? 'ArrowDown' : 'ArrowRight';
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    const cur = parseFloat(getComputedStyle(split).getPropertyValue(prop())) || (NARROW.matches ? 0.45 : 0.46);
    save(apply(cur + (e.key === grow ? 0.05 : -0.05)));
  });
}

// ── Selection, regions and actions ──

function currentSelectionTarget() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  return selectionTarget(sel.getRangeAt(0));
}

// A selection over a page break makes one mark on its first page that runs on
// (data.more) to the next.
function selectionTarget(range) {
  const parts = textParts(range).map(({ range: r }) => {
    const frag = r.cloneContents();
    for (const br of frag.querySelectorAll('br')) br.replaceWith(' ');
    return rangeTarget(r, frag.textContent);
  }).filter(Boolean);
  if (!parts.length) return null;
  const [first, ...rest] = parts;
  const last = parts[parts.length - 1];
  return {
    ...first,
    quote: parts.map(t => t.quote).join(' ').slice(0, 20_000),
    more: rest.length ? rest.map(t => ({ page: t.page, rects: t.rects })) : undefined,
    anchor: rest.length ? { left: last.anchor.left, width: last.anchor.width, top: first.anchor.top, bottom: last.anchor.bottom } : first.anchor,
  };
}

function rangeTarget(range, text) {
  const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
  const pageEl = startEl && startEl.closest('.pdf-page');
  if (!pageEl || !startEl.closest('.textLayer')) return null;
  // Capped at the vault's limit; a select-all highlight still works.
  const quote = text.replace(/\s+/g, ' ').trim().slice(0, 20_000);
  if (!quote) return null;
  const box = pageEl.getBoundingClientRect();
  const rects = [...range.getClientRects()]
    .filter(r => r.top >= box.top - 2 && r.bottom <= box.bottom + 2)
    .map(r => ({ left: r.left - box.left, top: r.top - box.top, width: r.width, height: r.height }));
  const norm = selectionRects(rects, box.width, box.height);
  if (!norm.length) return null;
  return { kind: 'selection', page: +pageEl.dataset.page, rects: norm, quote, anchor: range.getBoundingClientRect() };
}

const ACTIONS = {
  selection: ['highlight', 'explain', 'comment', 'card'],
  region: ['explain', 'comment', 'eqcard'],
  anno: ['thread', 'explain', 'comment', 'card', 'delete'],
};
const ACTION_LABELS = {
  highlight: 'Highlight', comment: 'Comment', card: 'Card', explain: 'Explain', eqcard: 'Equation card',
  delete: 'Delete', thread: 'Explanation',
};

function showActions(target) {
  state.target = target;
  const bar = $('#action-bar');
  bar.innerHTML = '';
  if (target.kind === 'anno') {
    const head = document.createElement('div');
    head.className = 'action-head';
    head.textContent = target.anno.data.type === 'region' ? `Region, p. ${target.anno.data.page}` : '“' + snippet(target.anno.data.quote, 80) + '”';
    bar.appendChild(head);
  }
  // A saved region keeps the equation card it had when new.
  const isSavedRegion = target.kind === 'anno' && target.anno.data.type === 'region';
  for (const act of isSavedRegion ? ['thread', 'explain', 'comment', 'eqcard', 'delete'] : ACTIONS[target.kind]) {
    // One thread per mark: Explanation opens it, so a mark has one or the other.
    if (target.kind === 'anno' && act === (threadFor(target.anno.id) ? 'explain' : 'thread')) continue;
    const b = document.createElement('button');
    b.className = 'action-btn' + (act === 'delete' ? ' danger' : '');
    b.textContent = ACTION_LABELS[act];
    b.addEventListener('pointerdown', e => e.preventDefault()); // keep the text selection
    b.addEventListener('click', () => runAction(act).catch(e => reportError(ACTION_LABELS[act] + ' failed', e)));
    bar.appendChild(b);
  }
  const recolor = target.kind === 'anno' && target.anno.data.type === 'highlight';
  if (target.kind === 'selection' || recolor) {
    for (const c of HIGHLIGHT_COLORS) {
      const s = document.createElement('button');
      s.className = 'swatch small' + (c === (recolor ? target.anno.data.color : state.tool.hlColor) ? ' active' : '');
      s.style.setProperty('--swatch', c);
      s.setAttribute('aria-label', 'Highlight ' + COLOR_NAMES[c].toLowerCase());
      s.title = 'Highlight ' + COLOR_NAMES[c].toLowerCase();
      s.addEventListener('pointerdown', e => e.preventDefault());
      s.addEventListener('click', () => {
        state.tool.hlColor = c;
        if (recolor) {
          trackedUpdate(target.anno.id, { color: c }).catch(e => reportError('Changing the color failed', e));
          hideActions();
        } else {
          runAction('highlight').catch(e => reportError('Highlight failed', e));
        }
      });
      bar.appendChild(s);
    }
  }
  bar.classList.remove('hidden');
  if (!unzipFor(target)) positionBar(target);
}

// A region's actions open the page under it like a zipper (#18) instead of
// floating over the equation. Anything else closes an open zip.
function unzipFor(target) {
  const bar = $('#action-bar');
  const region = target.kind === 'region' || (target.kind === 'anno' && target.anno.data.type === 'region');
  if (!region || !state.pdf) {
    if (state.pdf && state.pdf.zipped) state.pdf.closeZip();
    return false;
  }
  bar.home = bar.home || bar.parentNode;
  const undock = () => {
    bar.classList.remove('docked');
    bar.home.appendChild(bar);
  };
  const [, y, , h] = target.kind === 'anno' ? target.anno.data.rects[0] : target.rects[0];
  const page = target.kind === 'anno' ? target.anno.data.page : target.page;
  const opened = state.pdf.openZip(page, Math.min(1, y + h + 0.005), bar, () => {
    undock();
    if (state.target === target) hideActions();
  });
  if (!opened) {
    undock();
    return false;
  }
  bar.classList.add('docked');
  requestAnimationFrame(() => bar.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  return true;
}

function positionBar(target) {
  const bar = $('#action-bar');
  if (bar.classList.contains('docked')) return;
  let anchor = target.anchor;
  if (!anchor && state.pdf) {
    const pageEl = state.pdf.pageElement(target.page || target.anno.data.page);
    const [x, y, w, h] = (target.rects || target.anno.data.rects).slice(-1)[0];
    const r = pageEl.getBoundingClientRect();
    anchor = { left: r.left + x * r.width, top: r.top + y * r.height, bottom: r.top + (y + h) * r.height, width: w * r.width };
  }
  // Phones pin the bar above the tools (reader.css); it moves to the top when
  // the selection is low, so it never covers the passage or its handles.
  const scroll = $('#pdf-scroll').getBoundingClientRect();
  const low = anchor.top - scroll.top > scroll.bottom - anchor.bottom;
  bar.classList.toggle('at-top', low);
  bar.style.setProperty('--bar-top', scroll.top + 8 + 'px');
  const bw = bar.offsetWidth, bh = bar.offsetHeight;
  // Below the selection: iPad shows its own copy/look-up menu above it.
  let top = anchor.bottom + 12;
  if (top + bh > innerHeight - 8) top = anchor.top - bh - 12;
  top = Math.min(Math.max(8, top), innerHeight - bh - 8);
  const left = Math.min(Math.max(8, anchor.left + anchor.width / 2 - bw / 2), innerWidth - bw - 8);
  bar.style.top = top + 'px';
  bar.style.left = left + 'px';
}

function hideActions() {
  $('#action-bar').classList.add('hidden');
  if (state.target && state.target.kind === 'selection') touchSel.clear();
  state.target = null;
  if (state.pdf && state.pdf.zipped) state.pdf.closeZip();
}

// The mark an action applies to. Marks from a fresh selection or region are
// saved only when the action completes, so a cancelled dialog or a failed AI
// call leaves nothing behind. Returns { anno, saved }.
function pendingAnno(target) {
  if (target.kind === 'anno') return { anno: target.anno, saved: true };
  const type = target.kind === 'region' ? 'region' : 'highlight';
  if (type === 'region') {
    // Dragging around an equation that is already marked reuses that mark.
    const same = store.forDoc(state.docId, 'anno').find(a => a.data.type === 'region'
      && a.data.page === target.page && overlap(a.data.rects[0], target.rects[0]) > 0.6);
    if (same) return { anno: same, saved: true };
  }
  return {
    saved: false,
    anno: {
      id: newId(),
      kind: 'anno',
      data: {
        docId: state.docId,
        page: target.page,
        type,
        rects: target.rects,
        ...(target.more ? { more: target.more } : {}),
        quote: target.quote || '',
        color: type === 'region' ? '#2563eb' : state.tool.hlColor,
      },
    },
  };
}

// Intersection over union of two [x, y, w, h] rects.
function overlap([ax, ay, aw, ah], [bx, by, bw, bh]) {
  const iw = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const ih = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const inter = iw * ih;
  return inter / (aw * ah + bw * bh - inter || 1);
}

// Saves the mark (with any extra fields) and returns the stored item.
async function commitAnno(p, patch = {}) {
  if (p.saved) {
    if (Object.keys(patch).length) await trackedUpdate(p.anno.id, patch);
    return store.get(p.anno.id);
  }
  p.anno = await trackedPut('anno', p.anno.id, { ...p.anno.data, ...patch });
  p.saved = true;
  window.getSelection().removeAllRanges();
  touchSel.clear();
  return p.anno;
}

function docTitle() {
  const d = store.get(state.docId);
  return d ? d.data.title : '';
}

// Everything one action writes (mark, task, card) undoes as one step.
function runAction(act) {
  return undoHistory.batch(ACTION_LABELS[act] || act, () => runActionNow(act));
}

async function runActionNow(act) {
  const target = state.target;
  if (!target) return;
  const isRegion = target.kind === 'region' || (target.anno && target.anno.data.type === 'region');

  if (act === 'delete') {
    const a = target.anno;
    const linked = store.all().filter(it => (it.kind === 'card' || it.kind === 'task') && it.data.annoId === a.id);

    // Cards and tasks keep what they were about.
    const source = { page: a.data.page, quote: a.data.type === 'region' ? (a.data.latex ? `$${a.data.latex}$` : '') : snippet(a.data.quote, 2000) };
    for (const it of linked) await trackedUpdate(it.id, { source });
    await trackedRemove(a.id);
    hideActions();
    toast(linked.length ? `Mark deleted; its ${linked.length} card(s)/task(s) keep the passage` : 'Mark deleted', false, { label: 'Undo', run: undo });
    return;
  }

  if (act === 'thread') {
    hideActions();
    openThread(threadFor(target.anno.id).id);
    return;
  }

  const p = pendingAnno(target);
  hideActions();
  const quote = p.anno.data.quote;

  if (act === 'highlight') {
    await commitAnno(p);
  } else if (act === 'comment') {
    const text = await promptDialog('Comment', p.anno.data.comment || '', { multiline: true, placeholder: 'Margin note for this passage', context: quote, maxLength: 50_000 });
    if (text !== null) await commitAnno(p, { comment: text });
  } else if (act === 'card' || act === 'eqcard') {
    await cardDialog(p, act === 'eqcard' || isRegion);
  } else if (act === 'explain') {
    // A region dragged over a marked one reuses that mark and so its thread.
    const t = p.saved && threadFor(p.anno.id);
    openThread(t ? t.id : { draft: p, isRegion });
  }
}

// A mark's explanation thread: its newest explain task, written or not.
function threadFor(annoId) {
  return store.all('task')
    .filter(t => t.data.type === 'explain' && t.data.annoId === annoId)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
}

// One explanation thread per mark, in the split slot beside or under the
// PDF. It shares the slot with the notebook: opening one closes the other.
// The notebook is only put aside, not turned off: it comes back with the
// sheet closed, and reader.notebook keeps its setting.
// sheet: a taskId, or a draft { draft: p, isRegion } for a fresh Explain,
// whose mark (p from pendingAnno) is saved only when its question is sent.
function openThread(sheet) {
  state.thread = sheet;
  if (state.notebookOpen) {
    state.notebookOpen = false;
    state.notebookBehind = true;
    applyNotebook().catch(e => reportError('Notebook failed', e));
  }
  renderThread();
  refreshDocOverlays(); // outline the mark
  const a = threadAnno();
  // After the PDF has re-fitted to the smaller pane.
  if (a && state.pdf) setTimeout(() => state.thread === sheet && state.pdf && state.pdf.showAnno(a), 300);
}

// The mark the open sheet is about (unsaved for a draft).
function threadAnno() {
  if (state.thread?.draft) return state.thread.draft.anno;
  const t = state.thread && store.get(state.thread);
  return t && store.get(t.data.annoId);
}

// A tap on a mark's chip opens its thread; on the mark itself, its actions.
function tapMark(a, x, y) {
  const thread = document.elementFromPoint(x, y)?.closest('[data-anno-chip]') && threadFor(a.id);
  if (!thread) return showActions({ kind: 'anno', anno: store.get(a.id), anchor: { left: x, top: y, bottom: y, width: 0 } });
  hideActions();
  openThread(thread.id);
}

function closeThread() {
  state.thread = null;
  renderThread();
  refreshDocOverlays();
  if (state.notebookBehind) {
    state.notebookBehind = false;
    state.notebookOpen = true;
    applyNotebook().catch(e => reportError('Notebook failed', e));
  }
}

// The sheet is redrawn only when its own thread changes, and then in place:
// its scroll position and the composer (text, caret, focus and so the iOS
// keyboard) stay. The composer node is built once per opening and never
// replaced, not even when a draft's first question turns it into a thread.
// threadFollow: a sent question's answer is kept in view while it streams,
// until the sheet scrolls by any other hand (finger, wheel, keys, scrollbar).
let threadKey = '';
let threadFollow = false;
let threadTop = 0; // the scrollTop the sheet last set itself

function setThreadTop(v) {
  const pane = $('#doc-thread');
  pane.scrollTop = v;
  threadTop = pane.scrollTop;
}

function renderThread() {
  const pane = $('#doc-thread');
  const draft = state.thread?.draft && state.thread;
  const t = !draft && state.thread && store.get(state.thread);
  const a = threadAnno();
  if (!a) state.thread = null;
  pane.classList.toggle('hidden', !state.thread);
  $('#split-handle').classList.toggle('hidden', !state.notebookOpen && !state.thread);
  if (!state.thread) {
    pane.innerHTML = '';
    threadKey = '';
    return;
  }
  const id = draft ? 'draft:' + a.id : t.id;
  const other = t && otherAsk(t);
  // other.interrupted turns with the clock (the timer below re-renders).
  const key = JSON.stringify(draft ? [id] : [id, t.updatedAt, a.updatedAt, explainState(t), asking.has(t.id), other && other.interrupted, stops.has(t.id), stops.has(t.id + ':f'), unsentAsk.get(t.id)]);
  if (key === threadKey) return;
  const was = JSON.parse(threadKey || '[]');
  const wasAsking = was[0] === id && was[4];
  threadKey = key;
  if (!pane.querySelector('.thread-composer')) buildThreadPane(pane);
  const card = draft ? askCard(a) : threadCard(t);
  const old = pane.querySelector('.thread-slot > .explain-card');
  const form = pane.querySelector('.thread-composer');

  if (!old || old.dataset.task !== id) {
    pane.querySelector('.thread-slot').replaceChildren(card);
    setThreadTop(0);
    threadFollow = false;
    form.q.value = (t && unsentAsk.get(t.id)) || '';
  } else {
    const top = pane.scrollTop;
    // Moved by hand since the sheet last set it, even if its scroll event has not fired yet.
    if (Math.abs(top - threadTop) > 2) threadFollow = false;
    for (const sel of ['.explain-head', '.explain-body', '.followups', '.explain-foot']) old.querySelector(sel).replaceWith(card.querySelector(sel));
    old.querySelector('.thread-error')?.remove();
    const err = card.querySelector('.thread-error');
    if (err) old.querySelector('.explain-body').after(err);
    old.className = card.className;
    // A sent question leaves the box; a failed or stopped one comes back to it.
    if (asking.has(t.id)) form.q.value = '';
    else if (!form.q.value && unsentAsk.has(t.id)) form.q.value = unsentAsk.get(t.id);
    setThreadTop(top);
  }
  // Nothing to follow up on yet, or an answer on its way (here or elsewhere).
  const busy = !draft && (!t.data.explanation || explainState(t) === 'writing' || asking.has(t.id) || (other && !other.interrupted));
  form.q.disabled = form.querySelector('button').disabled = !!busy;
  form.q.placeholder = draft ? 'What do you want explained?' : 'Ask a follow-up question';
  form.q.setAttribute('aria-label', form.q.placeholder);
  form.querySelector('button').textContent = draft ? 'Explain' : 'Ask';
  pane.querySelector('.thread-page').textContent = 'p. ' + a.data.page;
  pane.querySelector('.thread-quote').textContent = a.data.type === 'region' ? 'Region' : '“' + snippet(a.data.quote, 120) + '”';
  // Still inside the Explain tap, so iOS opens the keyboard.
  if (draft) form.q.focus();

  if (t && asking.has(t.id) && !wasAsking) threadFollow = true;
  if (!t || !asking.has(t.id)) threadFollow = false;
  if (threadFollow) keepInThreadView(pane.querySelector('.followup:last-child'));
}

function buildThreadPane(pane) {
  pane.innerHTML = `<div class="thread-top">
      <button class="thread-head" title="Show the passage"><span class="thread-page"></span> <span class="thread-quote"></span></button>
      <button class="icon-btn thread-close" aria-label="Close the explanation" title="Close (Esc)">&times;</button>
    </div>
    <div class="thread-slot"></div>
    <form class="thread-composer">
      <input type="text" name="q" maxlength="2000" autocomplete="off" enterkeyhint="send">
      <button class="btn btn-primary">Ask</button>
    </form>`;
  pane.querySelector('.thread-head').addEventListener('click', () => {
    const mark = threadAnno();
    if (mark && state.pdf) state.pdf.showAnno(mark);
  });
  pane.querySelector('.thread-close').addEventListener('click', closeThread);
  const form = pane.querySelector('.thread-composer');
  form.addEventListener('submit', e => {
    e.preventDefault();
    const sheet = state.thread;
    const q = form.q.value.trim();
    if (sheet?.draft) {
      // The mark and its task are saved now, as one undo step; empty asks for all of it.
      if (sheet.sending) return;
      sheet.sending = true;
      undoHistory.batch(ACTION_LABELS.explain, async () => createExplainTask(await commitAnno(sheet.draft), sheet.isRegion, q))
        .catch(err => {
          sheet.sending = false;
          reportError('Explain failed', err);
        });
    } else if (sheet && q) {
      askFollowUp(sheet, q);
    }
  });
}

// A fresh Explain: the passage, and the composer waiting for the question.
function askCard(a) {
  const el = document.createElement('article');
  el.className = 'explain-card';
  el.dataset.task = 'draft:' + a.id;
  el.innerHTML = '<blockquote class="dialog-context"></blockquote><p class="muted">Ask what you want explained below, or send it empty to explain all of it.</p>';
  el.querySelector('blockquote').textContent = a.data.type === 'region' ? `Region on p. ${a.data.page}` : snippet(a.data.quote, 300);
  return el;
}

// Scrolls the sheet just enough to show the bottom of el above the composer.
function keepInThreadView(el) {
  const pane = $('#doc-thread');
  if (!el || !pane.contains(el)) return;
  if (Math.abs(pane.scrollTop - threadTop) > 2) {
    threadFollow = false;
    return;
  }
  const floor = pane.querySelector('.thread-composer').getBoundingClientRect().top;
  const below = el.getBoundingClientRect().bottom - Math.min(floor, pane.getBoundingClientRect().bottom);
  if (below > 0) setThreadTop(pane.scrollTop + below + 8);
}

// The card in the sheet: the Study card, plus the states Study shows as a row.
function threadCard(t) {
  const card = explanationCard(t, t.data.status === 'done');
  const gen = explainState(t);
  const body = card.querySelector('.explain-body');
  if (gen === 'writing' && !body.innerHTML) body.innerHTML = `<p class="muted" data-wait="${t.data.pending || Date.now()}">Waiting for the model...</p>`;
  if (gen === 'failed' || gen === 'interrupted') {
    const err = document.createElement('div');
    err.className = 'thread-error';
    err.innerHTML = '<p class="task-error"></p><button class="btn-small" data-retry>Retry</button>';
    err.querySelector('p').textContent = t.data.error || 'Interrupted before it finished (the page was closed or reloaded).';
    err.querySelector('[data-retry]').addEventListener('click', () => generateExplanation(t.id));
    if (/Settings/.test(t.data.error || '')) {
      const s = document.createElement('button');
      s.className = 'btn-small';
      s.textContent = 'Settings';
      s.addEventListener('click', () => $('#settings-btn').click());
      err.appendChild(s);
    }
    body.after(err);
  }
  // Nothing to act on yet; writing keeps its Stop.
  if (!t.data.explanation && gen !== 'writing') card.querySelector('.explain-foot').hidden = true;
  return card;
}

// A region you work with (pin, rate, explain) gets its LaTeX read in the
// background, so the Marks panel can show which equation it is.
function ensureRegionLatex(anno) {
  if (anno.data.type !== 'region' || anno.data.latex || !state.pdf || state.docId !== anno.data.docId) return;
  if (C.handwriteBackend() === 'openrouter' && !C.openrouterApiKey()) return;
  state.pdf.regionImage(anno.data.page, anno.data.rects[0])
    .then(img => equationToLatex(img))
    .then(latex => store.get(anno.id) && store.update(anno.id, { latex }))
    .catch(e => console.warn('Could not read the LaTeX of a region', e));
}

async function createExplainTask(anno, isRegion, question) {
  const docId = anno.data.docId;
  ensureRegionLatex(anno);
  // Asking for an explanation means it is not clear (again).
  if (anno.data.status !== 'unclear') await trackedUpdate(anno.id, { status: 'unclear' });
  const task = await trackedCreate('task', {
    text: 'Explain: ' + (question ? snippet(question, 100) : isRegion ? `region on p. ${anno.data.page}` : snippet(anno.data.quote, 100)),
    question: question || undefined,
    type: 'explain',
    status: 'open',
    docId,
    annoId: anno.id,
  });
  generateExplanation(task.id);
  if (state.docId === docId) openThread(task.id);
}

// Runs fn with a PdfView for the paper: the open one, or the file loaded
// off screen (e.g. when writing an explanation from Study).
async function withPaper(docId, fn) {
  if (state.pdf && state.docId === docId) return fn(state.pdf);
  const view = new PdfView(document.createElement('div'), { getTool });
  await view.open(await store.getFile(docId));
  try {
    return await fn(view);
  } finally {
    view.destroy();
  }
}

// A generation older than this with no result was interrupted (tab closed,
// reload); Study offers Retry for it.
const EXPLAIN_STALE_MS = 3 * 60 * 1000;
const explaining = new Set();
// One AbortController per request in flight: taskId (explanation) or
// taskId + ':f' (follow-up). Stop aborts it.
const stops = new Map();
const STOPPED = 'Stopped.';
function stopRequest(key) {
  const c = stops.get(key);
  if (c) c.abort(new Error(STOPPED));
}

// Explanations stream in: the text so far, shown in Study while it is written.
const liveText = new Map(); // taskId -> markdown so far
let liveTimer = null;
// "Waiting for the model... 12 s" until the first words arrive.
setInterval(() => {
  for (const el of document.querySelectorAll('[data-wait]')) {
    const s = Math.round((Date.now() - +el.dataset.wait) / 1000);
    el.textContent = `Waiting for the model... ${s} s (you can keep reading meanwhile)`;
  }
  // A pending answer or question going stale turns into Retry.
  if (state.thread) renderThread();
}, 1000);

function showLiveText() {
  if (liveTimer) return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    for (const el of document.querySelectorAll('[data-live]')) {
      const text = liveText.get(el.dataset.live);
      if (text) el.innerHTML = renderMarkdown(text, resolveLink);
      if (threadFollow) keepInThreadView(el);
    }
  }, 200);
}

function explainState(task) {
  if (explaining.has(task.id)) return 'writing';
  if (task.data.error) return 'failed';
  if (task.data.pending && Date.now() - task.data.pending > EXPLAIN_STALE_MS) return 'interrupted';
  if (task.data.pending) return 'writing';
  return 'idle';
}

// What the model needs from the paper about a mark: the text around it, and
// the picture of a region.
function paperMaterial(anno) {
  return withPaper(anno.data.docId, async view => ({
    context: await view.contextFor(anno.data.page, anno.data.quote),
    where: `page ${anno.data.page} of ${view.numPages}`,
    image: anno.data.type === 'region' ? await view.regionImage(anno.data.page, anno.data.rects[0]) : null,
  }));
}

// Follow-up questions on an explanation. asking: the question being answered
// in this tab. It is also stored on the task as data.asking = { q, at, tab }:
// other tabs and devices show it as in progress, and once older than
// EXPLAIN_STALE_MS (like an explanation's pending) as interrupted with Retry.
// This tab's own, cut off by a reload, is interrupted at once.
// unsentAsk: a question whose answer failed, put back in the box to retry; a
// failed Retry must keep doing that and clear data.asking.
const asking = new Map(); // taskId -> question
const unsentAsk = new Map(); // taskId -> question
// shortcut: a duplicated tab copies sessionStorage and so this id, and sees the other tab's live question as interrupted; fine until that bites.
const TAB_ID = (() => {
  try {
    return sessionStorage['reader.tab'] ||= newId();
  } catch {
    return newId();
  }
})();

// data.asking not being answered in this tab, or null.
function otherAsk(t) {
  const s = !asking.has(t.id) && t.data.asking;
  return s ? { q: s.q, interrupted: s.tab === TAB_ID || Date.now() - s.at > EXPLAIN_STALE_MS } : null;
}

async function askFollowUp(taskId, question) {
  const task = store.get(taskId);
  if (!task || asking.has(taskId)) return;
  const anno = store.get(task.data.annoId);
  const doc = anno && store.get(anno.data.docId);
  asking.set(taskId, question);
  unsentAsk.delete(taskId);
  const stop = new AbortController();
  stops.set(taskId + ':f', stop);
  renderStudy();
  renderThread();
  try {
    await store.update(taskId, { asking: { q: question, at: Date.now(), tab: TAB_ID } });
    if (!anno) throw new Error('The marked passage was deleted');
    const answer = await answerFollowUp({
      docTitle: doc ? doc.data.title : '',
      quote: anno.data.quote || anno.data.latex,
      ...(await paperMaterial(anno)),
      asked: task.data.question,
      explanation: task.data.explanation,
      followups: task.data.followups,
      question,
      stop,
      onDelta: text => {
        liveText.set(taskId + ':f', text);
        showLiveText();
      },
    });
    const now = store.get(taskId);
    if (now) await store.update(taskId, { followups: [...(now.data.followups || []), { q: question, a: answer }], asking: undefined });
  } catch (e) {
    console.error('Follow-up failed', e);
    unsentAsk.set(taskId, question);
    if (store.get(taskId)) await store.update(taskId, { asking: undefined }).catch(err => console.error('Could not clear the follow-up', err));
    const msg = friendlyError(e);
    if (msg !== STOPPED) toast('Follow-up failed: ' + msg, true);
  } finally {
    asking.delete(taskId);
    stops.delete(taskId + ':f');
    liveText.delete(taskId + ':f');
    if (state.view === 'study' && !state.review) renderStudy();
    renderThread();
  }
}

async function generateExplanation(taskId) {
  if (explaining.has(taskId) || !store.get(taskId)) return;
  explaining.add(taskId);
  const stop = new AbortController();
  stops.set(taskId, stop);
  const task = store.get(taskId);
  const anno = store.get(task.data.annoId);
  const doc = anno && store.get(anno.data.docId);
  try {
    await store.update(taskId, { pending: Date.now(), error: undefined });
    if (!anno) throw new Error('The marked passage was deleted');
    const explanation = await explainPassage({
      docTitle: doc ? doc.data.title : '',
      quote: anno.data.quote || anno.data.latex,
      ...(await paperMaterial(anno)),
      question: task.data.question,
      stop,
      onDelta: text => {
        liveText.set(taskId, text);
        showLiveText();
      },
    });
    // The task may have been undone while the model was writing.
    if (!store.get(taskId)) return;
    // Follow-ups stay: they are the reader's own questions and answers.
    await store.update(taskId, { explanation, status: 'ready', pending: undefined, error: undefined });
    if (state.thread !== taskId) toast('Explanation ready in Study');
  } catch (e) {
    console.error('Explanation failed', e);
    const msg = friendlyError(e);
    // Stopped is not failed: an explanation already there stays good.
    if (store.get(taskId)) await store.update(taskId, msg === STOPPED ? { pending: undefined } : { error: msg, pending: undefined });
    if (msg !== STOPPED && state.thread !== taskId) toast('Explanation failed: ' + msg, true, /Settings/.test(msg) ? { label: 'Settings', run: () => $('#settings-btn').click() } : undefined);
  } finally {
    explaining.delete(taskId);
    stops.delete(taskId);
    liveText.delete(taskId);
    renderSidebar();
    if (state.view === 'doc') refreshDocOverlays(); // the mark's chip leaves "writing"
    renderThread();
    if (state.view === 'study' && !state.review) renderStudy();
  }
}

// ── Dialogs ──

function promptDialog(title, value = '', opts = {}) {
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form">
      <h3></h3>
      ${opts.context ? '<blockquote class="dialog-context"></blockquote>' : ''}
      ${opts.multiline ? '<textarea rows="4"></textarea>' : '<input type="text">'}
      <div class="dialog-actions">
        <button value="cancel" class="btn btn-secondary">Cancel</button>
        <button value="ok" class="btn btn-primary">Save</button>
      </div>
    </form>`;
  dlg.querySelector('h3').textContent = title;
  dlg.querySelector('textarea, input').setAttribute('aria-label', title);
  if (opts.context) dlg.querySelector('.dialog-context').textContent = snippet(opts.context, 300);
  const field = dlg.querySelector('textarea, input');
  // Matches the vault's limits (task text 5k, comments 50k).
  field.maxLength = opts.maxLength || 5000;
  field.value = value;
  if (opts.placeholder) field.placeholder = opts.placeholder;
  return new Promise(resolve => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? field.value.trim() : null);
    dlg.showModal();
    field.focus();
  });
}

// p: { anno, saved } from pendingAnno. The mark is saved with the card.
async function cardDialog(p, fromEquation) {
  const anno = p.anno;
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form card-form">
      <h3>New card</h3>
      <div class="card-source md-view"></div>
      <p class="dialog-status" role="status"></p>
      <label>Front <textarea name="front" rows="3" maxlength="20000" placeholder="A precise question"></textarea></label>
      <div class="card-preview" data-for="front"></div>
      <label>Back <textarea name="back" rows="4" maxlength="20000" placeholder="Answer, with $math$"></textarea></label>
      <div class="card-preview" data-for="back"></div>
      <div class="dialog-actions">
        <button type="button" class="btn btn-secondary" data-draft>Draft with AI</button>
        <span class="spacer"></span>
        <button value="cancel" class="btn btn-secondary">Cancel</button>
        <button value="ok" class="btn btn-primary">Save card</button>
      </div>
    </form>`;
  const front = dlg.querySelector('[name=front]');
  const back = dlg.querySelector('[name=back]');
  const status = dlg.querySelector('.dialog-status');
  const preview = () => {
    for (const f of [front, back]) {
      dlg.querySelector(`[data-for=${f.name}]`).innerHTML = renderMarkdown(f.value, resolveLink);
    }
  };
  // Text the user typed is never replaced by a draft that arrives later.
  const typed = { front: false, back: false };
  front.addEventListener('input', () => { typed.front = true; preview(); });
  back.addEventListener('input', () => { typed.back = true; preview(); });

  let latex = anno.data.latex || '';
  // A region's text-layer text is unformatted math; only real LaTeX goes in the back.
  back.value = latex ? `$$${latex}$$` : anno.data.type === 'region' ? '' : anno.data.quote;
  preview();
  // The source stays in view, to check the draft against.
  const source = dlg.querySelector('.card-source');
  const showSource = () => {
    source.innerHTML = renderMarkdown('**From the paper:**\n\n' + (latex ? `$$${latex}$$` : anno.data.type === 'region' ? '' : '> ' + snippet(anno.data.quote, 600)), resolveLink);
    if (latex || anno.data.type !== 'region') return;
    // No LaTeX (no AI, or not read yet): show the region itself.
    withPaper(anno.data.docId, v => v.regionImage(anno.data.page, anno.data.rects[0], 600)).then(src => {
      if (latex || source.querySelector('.card-region')) return;
      const img = document.createElement('img');
      img.className = 'card-region';
      img.alt = 'Region on page ' + anno.data.page;
      img.src = src;
      source.appendChild(img);
    }).catch(e => console.warn('Region preview failed', e));
  };
  showSource();

  const draft = async () => {
    status.classList.remove('error');
    status.textContent = 'Drafting...';
    try {
      if (fromEquation && !latex) {
        status.textContent = 'Reading the equation...';
        latex = await equationToLatex(await withPaper(anno.data.docId, v => v.regionImage(anno.data.page, anno.data.rects[0])));
        if (!back.value.trim()) back.value = `$$${latex}$$`;
        preview();
        showSource();
        status.textContent = 'Drafting...';
      }
      const context = await withPaper(anno.data.docId, v => v.contextFor(anno.data.page, anno.data.quote, latex ? 1500 : 3000));
      const doc = store.get(anno.data.docId);
      const card = await draftCard({ docTitle: doc ? doc.data.title : '', quote: anno.data.quote, latex, context });
      if (!dlg.open) return;
      if (!typed.front && !typed.back) {
        front.value = card.front;
        back.value = card.back;
        preview();
        status.textContent = 'Edit the draft, then save.';
        return;
      }
      // The user started writing: offer the draft instead of overwriting.
      status.textContent = 'The AI draft is ready. ';
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'btn-small';
      use.textContent = 'Replace my text with it';
      use.addEventListener('click', () => {
        front.value = card.front;
        back.value = card.back;
        typed.front = typed.back = false;
        preview();
        status.textContent = 'Edit the draft, then save.';
      });
      status.appendChild(use);
    } catch (e) {
      console.error('Card draft failed', e);
      status.textContent = 'AI draft failed: ' + friendlyError(e) + ' You can still write the card yourself.';
      status.classList.add('error');
    }
  };
  dlg.querySelector('[data-draft]').addEventListener('click', draft);

  // Saving with an empty front keeps the editor open instead of losing the draft.
  dlg.querySelector('form').addEventListener('submit', e => {
    if (e.submitter && e.submitter.value === 'ok' && !front.value.trim()) {
      e.preventDefault();
      status.textContent = 'Write a question on the front first.';
      status.classList.add('error');
      front.focus();
    }
  });
  const done = new Promise(resolve => { dlg.onclose = resolve; });
  dlg.showModal();
  // Draft right away when an AI backend is set up; otherwise write by hand.
  if (fromEquation || C.handwriteBackend() === 'lmstudio' || C.openrouterApiKey()) draft();
  else front.focus();
  await done;
  if (dlg.returnValue !== 'ok') return;
  const saved = await commitAnno(p, latex && latex !== anno.data.latex ? { latex } : {});
  await trackedCreate('card', {
    front: front.value.trim(),
    back: back.value.trim(),
    docId: saved.data.docId,
    annoId: saved.id,
    srs: newSrs(),
  });
  toast('Card saved');
}

// ── Context panel ──

function setPanel(open, mode) {
  state.panelOpen = open;
  if (mode) state.panelMode = mode;
  try {
    localStorage.setItem('reader.panel', open ? '1' : '0');
    localStorage.setItem('reader.panelMode', state.panelMode);
  } catch (e) {
    console.warn('Could not remember the panel state', e);
  }
  renderPanel();
}

// The Marks and Contents buttons share the doc panel: each opens its own view,
// and pressing it again closes the panel.
function togglePanel(mode) {
  setPanel(!(state.panelOpen && state.panelMode === mode), mode);
}

function renderPanel() {
  const panel = $('#panel');
  const show = state.panelOpen && (state.view === 'doc' || state.view === 'note');
  panel.classList.toggle('hidden', !show);
  const pressed = (id, on) => {
    $(id).classList.toggle('active', on);
    $(id).setAttribute('aria-pressed', String(on));
  };
  pressed('#toggle-panel', state.panelOpen && state.panelMode === 'marks');
  pressed('#toggle-contents', state.panelOpen && state.panelMode === 'contents');
  pressed('#toggle-note-panel', state.panelOpen);
  if (!show) return;
  // In portrait the panel overlays the page; it starts below the toolbar so
  // every toolbar button stays reachable.
  const bar = state.view === 'doc' ? $('.doc-toolbar') : $('.note-toolbar');
  panel.style.top = NARROW.matches && bar ? bar.offsetHeight + 'px' : '';
  panel.setAttribute('aria-label', state.view === 'note' ? 'Links and backlinks' : state.panelMode === 'contents' ? 'Contents' : 'Marks and linked notes');
  if (state.view === 'doc' && state.panelMode === 'contents') renderContentsPanel(panel);
  else if (state.view === 'doc') renderDocPanel(panel);
  else renderNotePanel(panel);
  // Always closable from inside: on narrow screens the panel covers the toolbar.
  const close = document.createElement('button');
  close.className = 'icon-btn panel-close';
  close.title = 'Close panel (Esc)';
  close.setAttribute('aria-label', 'Close panel');
  close.innerHTML = '&times;';
  close.addEventListener('click', () => setPanel(false));
  panel.prepend(close);
}

function renderContentsPanel(panel) {
  const tab = state.contentsTab || 'sections';
  const doc = store.get(state.docId);
  const marks = (doc && doc.data.bookmarks) || [];
  panel.innerHTML = `<section>
      <h3>Contents</h3>
      <div class="find-row">
        <input class="find-box" type="search" placeholder="Find in this paper" aria-label="Find in this paper" enterkeyhint="search">
        <span class="find-count muted" aria-live="polite"></span>
      </div>
      <ol class="find-results hidden"></ol>
      <div class="contents-body">
        <div class="contents-tabs" role="tablist">
          <button role="tab" data-tab="sections">Sections</button>
          <button role="tab" data-tab="pages">Pages</button>
          <button role="tab" data-tab="bookmarks">Bookmarks${marks.length ? ' (' + marks.length + ')' : ''}</button>
        </div>
        <button class="btn-small bookmark-toggle"></button>
        <div class="contents-tab" data-panel="sections">
          <p class="muted toc-note">Reading the table of contents...</p>
          <ol class="toc"></ol>
        </div>
        <div class="contents-tab thumbs" data-panel="pages"></div>
        <ol class="contents-tab bookmarks" data-panel="bookmarks"></ol>
      </div>
    </section>`;
  const view = state.pdf;
  if (!view || !view.pdf) return;
  wireFind(panel, view);
  panel.querySelectorAll('[role="tab"]').forEach(b => {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    b.addEventListener('click', () => {
      state.contentsTab = b.dataset.tab;
      renderPanel();
    });
  });
  panel.querySelectorAll('[data-panel]').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== tab));
  wireBookmarkToggle(panel, view);
  if (tab === 'pages') renderThumbs(panel.querySelector('.thumbs'), view, marks);
  if (tab === 'bookmarks') renderBookmarks(panel.querySelector('.bookmarks'), view, marks);
  if (tab !== 'sections') return;
  view.contents().then(({ items, source }) => {
    if (state.pdf !== view || !state.panelOpen || state.panelMode !== 'contents') return;
    const note = panel.querySelector('.toc-note');
    note.textContent = !items.length
      ? 'This PDF has no outline, and no headings could be detected (it may be scanned).'
      : source === 'detected' ? 'This PDF has no outline; these headings were detected from font sizes.' : '';
    note.classList.toggle('hidden', !note.textContent);
    const list = panel.querySelector('.toc');
    items.forEach((it, i) => {
      const li = document.createElement('li');
      li.innerHTML = '<button class="toc-item"><span class="toc-title"></span><span class="toc-page"></span></button>';
      li.className = 'toc-depth-' + Math.min(it.depth, 3);
      li.dataset.i = String(i);
      li.querySelector('.toc-title').textContent = it.title;
      li.querySelector('.toc-page').textContent = String(it.page);
      li.querySelector('button').addEventListener('click', () => {
        if (NARROW.matches) setPanel(false);
        view.goTo(it.page, it.yFrac, 'smooth', 16);
      });
      list.appendChild(li);
    });
    markCurrentSection();
  }).catch(e => reportError('Reading the contents failed', e));
}

// ── Bookmarks and page thumbnails ──

function pageBookmarks(docId) {
  const d = store.get(docId);
  return (d && d.data.bookmarks) || [];
}

async function toggleBookmark(docId, page) {
  const marks = pageBookmarks(docId);
  const on = marks.some(b => b.page === page);
  const next = on ? marks.filter(b => b.page !== page) : [...marks, { page, at: Date.now() }].sort((a, b) => a.page - b.page);
  await trackedUpdate(docId, { bookmarks: next });
  if (state.panelOpen && state.panelMode === 'contents') renderPanel();
  toast(on ? `Removed the bookmark on page ${page}` : `Bookmarked page ${page}`, false, { label: 'Undo', run: undo });
}

function wireBookmarkToggle(panel, view) {
  const btn = panel.querySelector('.bookmark-toggle');
  const sync = () => {
    // A re-rendered panel replaces this button: drop the stale listener.
    if (!btn.isConnected) {
      view.removeEventListener('page', sync);
      return;
    }
    const page = view.currentPage;
    const on = pageBookmarks(state.docId).some(b => b.page === page);
    btn.textContent = on ? `Remove bookmark (page ${page})` : `Bookmark page ${page}`;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  };
  sync();
  view.addEventListener('page', sync, { signal: view.signal });
  btn.addEventListener('click', () => toggleBookmark(state.docId, view.currentPage).catch(e => reportError('Bookmark failed', e)));
}

function renderBookmarks(list, view, marks) {
  if (!marks.length) {
    list.innerHTML = '<li class="muted">No bookmarks yet. Use "Bookmark page" while reading.</li>';
    return;
  }
  for (const b of marks) {
    const li = document.createElement('li');
    li.innerHTML = '<button class="toc-item"><span class="toc-title"></span><span class="toc-page"></span></button>';
    li.querySelector('.toc-page').textContent = String(b.page);
    li.querySelector('.toc-title').textContent = 'Page ' + b.page;
    view.pageText(b.page).then(t => {
      if (t.trim()) li.querySelector('.toc-title').textContent = snippet(t, 70);
    }).catch(e => console.warn('No text for bookmark', e));
    li.querySelector('button').addEventListener('click', () => {
      if (NARROW.matches) setPanel(false);
      view.goTo(b.page, 0, 'smooth', 16);
    });
    list.appendChild(li);
  }
}

// A grid of page thumbnails, rendered as they scroll into view.
function renderThumbs(grid, view, marks) {
  const marked = new Set(marks.map(b => b.page));
  const io = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting || e.target.dataset.drawn) continue;
      e.target.dataset.drawn = '1';
      view.renderThumb(+e.target.dataset.page, e.target.querySelector('canvas'), 110)
        .catch(err => console.warn('Thumbnail failed', err));
    }
  }, { root: grid.closest('.panel'), rootMargin: '300px' });
  for (let n = 1; n <= view.numPages; n++) {
    const b = document.createElement('button');
    b.className = 'thumb' + (n === view.currentPage ? ' current' : '') + (marked.has(n) ? ' bookmarked' : '');
    b.dataset.page = String(n);
    b.setAttribute('aria-label', 'Page ' + n);
    b.innerHTML = '<canvas></canvas><span class="thumb-num"></span>';
    b.querySelector('.thumb-num').textContent = String(n);
    b.addEventListener('click', () => {
      if (NARROW.matches) setPanel(false);
      view.goTo(n, 0, 'smooth', 16);
    });
    grid.appendChild(b);
    io.observe(b);
  }
  view.signal.addEventListener('abort', () => io.disconnect());
  grid.querySelector('.thumb.current')?.scrollIntoView({ block: 'center' });
}

// Find in paper: results replace the contents list while there is a query.
let findTimer = null;
let lastFind = '';
function wireFind(panel, view) {
  const box = panel.querySelector('.find-box');
  const results = panel.querySelector('.find-results');
  const body = panel.querySelector('.contents-body');
  const count = panel.querySelector('.find-count');
  let hitsNow = [];
  let at = -1;
  // Shows hit i: jumps there, highlights it, marks its row, updates "i of n".
  const show = (i, keepPanel) => {
    if (!hitsNow.length) return;
    at = (i + hitsNow.length) % hitsNow.length;
    const h = hitsNow[at];
    results.querySelectorAll('.current').forEach(b => b.classList.remove('current'));
    const btn = results.querySelectorAll('.find-hit-item')[at];
    if (btn) {
      btn.classList.add('current');
      btn.scrollIntoView({ block: 'nearest' });
    }
    count.textContent = `${at + 1} of ${hitsNow.length}`;
    if (!keepPanel && NARROW.matches) setPanel(false);
    view.goTo(h.page, 0, 'instant');
    view.markText(h.page, box.value.trim());
  };
  const run = async () => {
    // The panel may have switched or closed during the debounce.
    if (!box.isConnected) return;
    const q = box.value.trim();
    lastFind = box.value;
    // While finding, results replace the tabs.
    body.classList.toggle('hidden', !!q);
    results.classList.toggle('hidden', !q);
    if (!q) {
      view.markText(null);
      count.textContent = '';
      hitsNow = [];
      return;
    }
    const hits = await view.find(q);
    if (!box.isConnected || box.value.trim() !== q) return;
    hitsNow = hits.slice(0, 200);
    at = -1;
    count.textContent = '';
    results.innerHTML = hits.length ? '' : '<li class="muted">No matches in this paper.</li>';
    hits.slice(0, 200).forEach((h, i) => {
      const li = document.createElement('li');
      li.innerHTML = '<button class="find-hit-item"><span class="toc-page"></span><span class="find-snippet"></span></button>';
      li.querySelector('.toc-page').textContent = 'p. ' + h.page;
      // The match itself is wrapped in <mark>; the text around it is set as text.
      const snip = li.querySelector('.find-snippet');
      const [before, match, after] = splitAround(h.text, h.at, q.length, 45);
      const mark = document.createElement('mark');
      mark.textContent = match;
      snip.append(before, mark, after);
      li.querySelector('button').addEventListener('click', () => show(i, false));
      results.appendChild(li);
    });
    if (hits.length >= 300) results.insertAdjacentHTML('beforeend', '<li class="muted">Showing the first 300 matches.</li>');
    // Like find-as-you-type in a browser: show the first match; Enter goes on.
    if (hitsNow.length) show(0, true);
  };
  box.addEventListener('input', () => {
    clearTimeout(findTimer);
    findTimer = setTimeout(run, 250);
  });
  // Enter / Shift+Enter step through the matches and keep the panel open.
  box.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    show(at < 0 ? (e.shiftKey ? -1 : 0) : at + (e.shiftKey ? -1 : 1), true);
  });
  if (lastFind) {
    box.value = lastFind;
    run();
  }
}

// Highlights the section being read: the last entry that starts at or
// before the top of the current page view.
function markCurrentSection() {
  const list = document.querySelector('#panel .toc');
  const view = state.pdf;
  if (!list || !view || !view._contents) return;
  const pos = view.position();
  if (!pos) return;
  const at = pos.page + pos.frac;
  let current = -1;
  view._contents.items.forEach((it, i) => {
    if (it.page + it.yFrac <= at + 0.05) current = i;
  });
  for (const li of list.children) {
    const on = +li.dataset.i === current;
    li.classList.toggle('current', on);
    if (on && !li.dataset.seen) {
      li.dataset.seen = '1';
      li.scrollIntoView({ block: 'nearest' });
    }
  }
}

function renderDocPanel(panel) {
  const docId = state.docId;
  const all = store.forDoc(docId, 'anno').sort((a, b) => a.data.page - b.data.page || a.data.rects[0][1] - b.data.rects[0][1]);
  const unclearCount = all.filter(a => a.data.status === 'unclear').length;
  const annos = state.panelFilter === 'unclear' ? all.filter(a => a.data.status === 'unclear') : all;
  const linked = store.all().filter(it => (it.kind === 'card' || it.kind === 'task') && it.data.docId === docId);
  const idx = linkIndex();
  const noteIds = notesForDoc(idx, store.all(), docId);

  panel.innerHTML = `
    <section><h3>Linked notes</h3><div class="panel-notes"></div></section>
    <section>
      <h3>Marks <span class="muted">${all.length}</span></h3>
      <div class="mark-filter" role="group" aria-label="Filter marks">
        <button class="btn-small${state.panelFilter === 'all' ? ' active' : ''}" data-filter="all">All</button>
        <button class="btn-small${state.panelFilter === 'unclear' ? ' active' : ''}" data-filter="unclear">Not clear yet (${unclearCount})</button>
      </div>
      <ol class="mark-list"></ol>
    </section>`;
  panel.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => {
    state.panelFilter = b.dataset.filter;
    renderPanel();
  }));
  const notesBox = panel.querySelector('.panel-notes');
  const nb = paperNotebook(docId);
  if (nb) noteIds.add(nb.id);
  if (!noteIds.size) notesBox.innerHTML = '<p class="muted">Link this paper from any note with [[' + escapeHtml(docTitle()) + ']]</p>';
  for (const id of noteIds) {
    const n = store.get(id);
    if (!n) continue;
    const a = document.createElement('a');
    a.className = 'chip';
    a.href = '#note=' + id;
    a.textContent = noteTitle(n);
    notesBox.appendChild(a);
  }

  const list = panel.querySelector('.mark-list');
  if (!annos.length) {
    list.innerHTML = state.panelFilter === 'unclear'
      ? '<li class="muted">Nothing marked as not clear. Use Explain or "Not clear yet" on a mark.</li>'
      : '<li class="muted">Select text or use the Region tool to mark something.</li>';
  }
  for (const a of annos) {
    const li = document.createElement('li');
    li.className = 'mark';
    li.dataset.anno = a.id;
    li.style.setProperty('--anno-color', a.data.color);
    const items = linked.filter(it => it.data.annoId === a.id);
    li.innerHTML = `<div class="mark-page">p. ${a.data.page}</div><div class="mark-quote"></div>
      ${a.data.comment ? '<div class="mark-comment"></div>' : ''}
      <div class="mark-items">${a.data.status ? `<span class="tag tag-${a.data.status}">${a.data.status === 'unclear' ? 'Not clear yet' : 'Understood'}</span>` : ''}${items.map(it => `<span class="tag tag-${it.kind === 'card' ? 'card' : 'explain'} ${it.data.status === 'done' ? 'done' : ''}">${it.kind === 'card' ? 'Card' : 'Explain'}</span>`).join('')}</div>`;
    li.querySelector('.mark-quote').textContent = a.data.type === 'region' ? (a.data.latex ? '' : snippet(a.data.quote, 160) || 'Region') : snippet(a.data.quote, 160);
    if (a.data.type === 'region' && !a.data.latex && state.pdf) {
      // No LaTeX (yet): show the region itself so it can be recognised.
      state.pdf.regionImage(a.data.page, a.data.rects[0], 260).then(src => {
        const img = document.createElement('img');
        img.className = 'mark-region';
        img.alt = a.data.quote ? 'Region: ' + a.data.quote : 'Region on page ' + a.data.page;
        img.src = src;
        li.querySelector('.mark-quote').replaceChildren(img);
      }).catch(e => console.warn('Region preview failed', e));
    }
    if (a.data.type === 'region' && a.data.latex) li.querySelector('.mark-quote').innerHTML = renderMarkdown(`$${a.data.latex}$`, resolveLink);
    if (a.data.comment) li.querySelector('.mark-comment').textContent = a.data.comment;
    li.addEventListener('click', () => {
      // On narrow screens the panel covers the page: get out of the way.
      if (NARROW.matches) setPanel(false);
      state.pdf.showAnno(a);
      setTimeout(() => showActions({ kind: 'anno', anno: a }), 450);
    });
    list.appendChild(li);
  }
}

function pointToMarkRow(annoId) {
  const row = document.querySelector(`#panel .mark[data-anno="${CSS.escape(annoId)}"]`);
  if (!row) return;
  document.querySelectorAll('#panel .mark.current').forEach(r => r.classList.remove('current'));
  row.classList.add('current');
  row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function renderNotePanel(panel) {
  const idx = linkIndex();
  const id = state.noteId;
  const out = idx.outgoing.get(id) || [];
  const back = [...(idx.backlinks.get(id) || [])];
  panel.innerHTML = `<section><h3>Links</h3><div class="panel-out"></div></section>
    <section><h3>Backlinks</h3><div class="panel-back"></div></section>`;
  const outBox = panel.querySelector('.panel-out');
  if (!out.length) outBox.innerHTML = '<p class="muted">Type [[ to link a note or paper.</p>';
  for (const l of out) {
    const a = document.createElement('a');
    a.href = '#';
    a.className = 'chip' + (l.kind === 'missing' ? ' chip-missing' : '');
    if (l.kind === 'anno') {
      const r = resolveLink({ type: 'anno', id: l.id, label: null });
      a.textContent = r.label;
      Object.assign(a.dataset, r.attrs);
    } else if (l.kind === 'missing') {
      a.textContent = l.title + ' (new)';
      Object.assign(a.dataset, { kind: 'new', title: l.title });
    } else {
      a.textContent = l.title;
      Object.assign(a.dataset, { kind: l.kind, id: l.id });
    }
    a.addEventListener('click', e => {
      e.preventDefault();
      openLink(a);
    });
    outBox.appendChild(a);
  }
  const backBox = panel.querySelector('.panel-back');
  if (!back.length) backBox.innerHTML = '<p class="muted">No notes link here yet.</p>';
  for (const nid of back) {
    const n = store.get(nid);
    if (!n) continue;
    const a = document.createElement('a');
    a.className = 'chip';
    a.href = '#note=' + nid;
    a.textContent = noteTitle(n);
    backBox.appendChild(a);
  }
}

// ── Study ──

function sourceLink(it) {
  if (!it.data.annoId || !store.get(it.data.annoId)) {
    const d = it.data.docId && store.get(it.data.docId);
    const page = it.data.source && it.data.source.page;
    return d ? `<a href="#doc=${d.id}${page ? '&p=' + page : ''}" class="source"></a>` : '';
  }
  const a = store.get(it.data.annoId);
  return `<a href="#doc=${a.data.docId}&a=${a.id}" class="source"></a>`;
}

function fillSourceLabels(root, it) {
  const el = root.querySelector('.source');
  if (!el) return;
  const a = it.data.annoId && store.get(it.data.annoId);
  const d = store.get(a ? a.data.docId : it.data.docId);
  const page = a ? a.data.page : it.data.source && it.data.source.page;
  el.textContent = (d ? d.data.title : 'Paper') + (page ? ', p. ' + page : '');
}

function renderStudy() {
  const root = $('#view-study');
  if (state.review) return renderReview(root);
  const now = Date.now();
  // Cards and tasks of papers in Recently deleted wait there with the paper.
  const inTrash = it => it.data.docId && isTrashed(store.get(it.data.docId));
  const all = store.all();
  const hiddenCount = all.filter(it => (it.kind === 'card' || it.kind === 'task') && inTrash(it)).length;
  const q = studyQueue(all.filter(it => !inTrash(it)), now);
  // Explanations still being written, or failed, belong with the others.
  const explaining = q.open.filter(t => t.data.type === 'explain');
  const understood = store.all('task')
    .filter(t => t.data.type === 'explain' && t.data.status === 'done' && t.data.explanation && !inTrash(t))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  root.innerHTML = `
    <div class="study">
      <section class="study-block">
        <h2>Cards</h2>
        <p class="muted cards-line"></p>
        <button class="btn btn-primary" id="start-review" ${q.dueCards.length ? '' : 'disabled'}>Review ${q.dueCards.length} due</button>
      </section>
      <section class="study-block"><h2>Explanations to read <span class="muted">${q.toReview.length + explaining.length}</span></h2>
        <div class="study-list" id="study-ready"></div>
        ${understood.length ? `<details class="study-archive"><summary>Understood (${understood.length})</summary><div class="study-list" id="study-understood"></div></details>` : ''}
      </section>
      ${hiddenCount ? `<p class="muted">${hiddenCount} card(s) and task(s) from papers in Recently deleted are hidden until you restore them.</p>` : ''}
    </div>`;
  const allCards = store.all('card');
  const next = allCards.filter(c => c.data.srs.due > now).sort((a, b) => a.data.srs.due - b.data.srs.due)[0];
  root.querySelector('.cards-line').textContent = `${allCards.length} card${allCards.length === 1 ? '' : 's'}, ${q.dueCards.length} due now` +
    (next ? `, next one due ${relativeTime(next.data.srs.due)}` : '');
  root.querySelector('#start-review').addEventListener('click', () => {
    state.review = { queue: q.dueCards.map(c => c.id), index: 0, revealed: false };
    renderStudy();
  });

  const readyBox = root.querySelector('#study-ready');
  if (!q.toReview.length && !explaining.length) readyBox.innerHTML = '<p class="muted">Select a passage and choose Explain to get one.</p>';
  for (const t of q.toReview) readyBox.appendChild(explanationCard(t));
  for (const t of explaining) readyBox.appendChild(taskRow(t));
  const archive = root.querySelector('#study-understood');
  if (archive) for (const t of understood) archive.appendChild(explanationCard(t, true));
}

// archived: an explanation already marked understood, kept for rereading.
function focusStudyItem(taskId) {
  const el = document.querySelector(`#view-study [data-task="${CSS.escape(taskId)}"]`);
  if (!el) return;
  const archive = el.closest('details');
  if (archive) archive.open = true;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1600);
}

function explanationCard(t, archived) {
  const el = document.createElement('article');
  el.dataset.task = t.id;
  el.className = 'explain-card' + (archived ? ' archived' : '');
  const savedNote = t.data.noteId && store.get(t.data.noteId);
  el.innerHTML = `<div class="explain-head"><h3></h3>${sourceLink(t)}</div>
    <div class="explain-body md-view"></div>
    <div class="followups"></div>
    <div class="explain-foot">
      <button class="btn btn-primary" data-act="done">I understand it now</button>
      ${savedNote ? `<a class="chip" href="#note=${savedNote.id}">Saved as note</a>` : '<button class="btn btn-secondary" data-act="note">Save as note</button>'}
      <button class="btn btn-secondary" data-act="card">Make a card</button>
      <button class="btn btn-secondary" data-act="again">Explain again</button>
    </div>`;
  el.querySelector('h3').textContent = t.data.text;
  fillSourceLabels(el, t);
  el.querySelector('.explain-body').innerHTML = renderMarkdown(t.data.explanation || '', resolveLink);
  const thread = el.querySelector('.followups');
  const pending = asking.get(t.id);
  const other = otherAsk(t);
  for (const f of [...(t.data.followups || []), ...(pending ? [{ q: pending }] : []), ...(other ? [{ q: other.q, interrupted: other.interrupted, elsewhere: !other.interrupted }] : [])]) {
    const item = document.createElement('div');
    item.className = 'followup';
    item.innerHTML = '<p class="followup-q"></p><div class="md-view"></div>';
    item.querySelector('p').textContent = f.q;
    const answer = item.querySelector('div');
    if (f.a) answer.innerHTML = renderMarkdown(f.a, resolveLink);
    else if (f.interrupted) {
      answer.innerHTML = '<p class="task-error">Interrupted before the answer arrived (the page was closed or reloaded).</p><button class="btn-small" data-retry-ask>Retry</button>';
      answer.querySelector('[data-retry-ask]').addEventListener('click', () => askFollowUp(t.id, f.q));
    } else if (f.elsewhere) {
      answer.innerHTML = '<p class="muted">Being answered in another tab or on another device...</p>';
    } else {
      answer.dataset.live = t.id + ':f';
      answer.innerHTML = liveText.has(t.id + ':f')
        ? renderMarkdown(liveText.get(t.id + ':f'), resolveLink)
        : `<p class="muted" data-wait="${Date.now()}">Waiting for the model...</p>`;
      const stopBtn = document.createElement('button');
      stopBtn.className = 'btn-small';
      stopBtn.dataset.stop = '';
      stopBtn.textContent = 'Stop';
      stopBtn.addEventListener('click', () => stopRequest(t.id + ':f'));
      item.appendChild(stopBtn);
    }
    thread.appendChild(item);
  }
  if (archived) {
    const done = el.querySelector('[data-act="done"]');
    done.dataset.act = 'reopen';
    done.textContent = 'Not clear after all';
    done.className = 'btn btn-secondary';
  }
  if (explainState(t) === 'writing') {
    const again = el.querySelector('[data-act="again"]');
    again.disabled = true;
    again.textContent = 'Writing a new one...';
    if (stops.has(t.id)) again.insertAdjacentHTML('afterend', '<button class="btn btn-secondary" data-act="stop">Stop</button>');
    el.classList.add('is-writing');
    const body = el.querySelector('.explain-body');
    body.dataset.live = t.id;
    if (liveText.has(t.id)) body.innerHTML = renderMarkdown(liveText.get(t.id), resolveLink);
  }
  el.querySelector('.explain-foot').addEventListener('click', async e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const a = t.data.annoId && store.get(t.data.annoId);
    try {
      if (act === 'done') {
        await store.update(t.id, { status: 'done' });
        if (a) await store.update(a.id, { status: 'understood' });
      } else if (act === 'reopen') {
        await store.update(t.id, { status: 'ready' });
        if (a) await store.update(a.id, { status: 'unclear' });
      } else if (act === 'note') {
        const heading = (t.data.explanation || '').match(/^#{1,4}\s+(.+)$/m) || (t.data.explanation || '').match(/^\*\*([^*]{8,90})\*\*\s*$/m);
        const suggested = heading ? heading[1].replace(/^(Study note|Explanation)\s*:\s*/i, '').trim() : snippet(t.data.text.replace(/^Explain:\s*/, ''), 60);
        const title = await promptDialog('Note title', suggested);
        if (!title) return;
        const ref = t.data.annoId ? `\n\nSource: [[@${t.data.annoId}]]` : '';
        const asked = (t.data.followups || []).map(f => `\n\n**Q: ${f.q}**\n\n${f.a}`).join('');
        const note = await store.create('note', { title, blocks: [{ id: newId(), type: 'md', text: t.data.explanation + asked + ref }] });
        // Saving is not understanding: the explanation stays to read.
        await store.update(t.id, { noteId: note.id });
        toast('Saved as a note. The explanation stays here until you mark it understood.');
      } else if (act === 'card') {
        if (!a) throw new Error('The marked passage was deleted');
        await cardDialog({ anno: a, saved: true }, a.data.type === 'region');
      } else if (act === 'stop') {
        stopRequest(t.id);
      } else if (act === 'again') {
        toast('Writing a new explanation...');
        generateExplanation(t.id);
      }
    } catch (err) {
      reportError('Action failed', err);
    }
  });
  return el;
}

// The passage a task or card is about, for context in lists.
function quoteOf(it) {
  const a = it.data.annoId && store.get(it.data.annoId);
  if (!a) return (it.data.source && it.data.source.quote) || '';
  if (a.data.type === 'region') return a.data.latex ? `$${a.data.latex}$` : '';
  return a.data.quote;
}

function taskRow(t) {
  const el = document.createElement('div');
  el.dataset.task = t.id;
  el.className = 'task-row';
  const quote = quoteOf(t);
  const gen = t.data.type === 'explain' ? explainState(t) : null;
  const genLabel = { idle: 'Generate', failed: 'Retry', interrupted: 'Retry', writing: 'Writing...' }[gen];
  el.innerHTML = `<input type="checkbox" aria-label="Done">
    <span class="tag tag-explain">Explain</span>
    <span class="task-text md-inline"></span>
    ${sourceLink(t)}
    ${gen ? `<button class="btn-small" data-gen ${gen === 'writing' ? 'disabled' : ''}>${genLabel}</button>` : ''}
    ${gen === 'writing' && stops.has(t.id) ? '<button class="btn-small" data-stop>Stop</button>' : ''}
    ${quote ? '<blockquote class="task-quote md-inline"></blockquote>' : ''}
    ${gen === 'writing' ? `<div class="md-view live-explain" data-live="${t.id}"><p class="muted" data-wait="${t.data.pending || Date.now()}">Waiting for the model...</p></div>` : ''}
    ${t.data.error || gen === 'interrupted' ? '<span class="task-error"></span>' : ''}`;
  el.querySelector('.task-text').innerHTML = renderMarkdown(t.data.text, resolveLink);
  if (quote) el.querySelector('.task-quote').innerHTML = renderMarkdown(snippet(quote, 400), resolveLink);
  fillSourceLabels(el, t);
  if (liveText.has(t.id)) el.querySelector('[data-live]').innerHTML = renderMarkdown(liveText.get(t.id), resolveLink);
  const err = el.querySelector('.task-error');
  if (err) err.textContent = t.data.error || 'Interrupted before it finished (the page was closed or reloaded).';
  if (err && /Settings/.test(t.data.error || '')) {
    const b = document.createElement('button');
    b.className = 'btn-small';
    b.textContent = 'Settings';
    b.addEventListener('click', () => $('#settings-btn').click());
    err.after(b);
  }
  el.querySelector('input').addEventListener('change', () => store.update(t.id, { status: 'done' }).catch(e => reportError('Update failed', e)));
  el.querySelector('[data-stop]')?.addEventListener('click', () => stopRequest(t.id));
  const genBtn = el.querySelector('[data-gen]');
  if (genBtn) genBtn.addEventListener('click', () => {
    genBtn.disabled = true;
    genBtn.textContent = 'Writing...';
    generateExplanation(t.id);
  });
  return el;
}

function renderReview(root) {
  const r = state.review;
  const id = r.queue[r.index];
  const card = id && store.get(id);
  if (!card) {
    // Stay on this screen (sync events re-render Study only when no review is open).
    r.done = true;
    const now = Date.now();
    const cards = store.all('card');
    const dueNow = cards.filter(c => c.data.srs.due <= now);
    // Cards in their learning steps come back within minutes.
    const soon = cards.filter(c => c.data.srs.due > now && c.data.srs.due - now < 30 * 60 * 1000)
      .sort((a, b) => a.data.srs.due - b.data.srs.due);
    const wait = soon.length ? Math.ceil((soon[0].data.srs.due - now) / 60000) : 0;
    root.innerHTML = `<div class="study"><section class="study-block"><h2>Done for now</h2>
      <p class="review-next"></p>
      <div class="review-actions">
        ${dueNow.length ? `<button class="btn btn-primary" id="review-more">Keep going (${dueNow.length} due)</button>` : ''}
        <button class="btn btn-secondary" id="review-back">Back to Study</button>
      </div></section></div>`;
    const lastWait = soon.length ? Math.ceil((soon[soon.length - 1].data.srs.due - now) / 60000) : 0;
    root.querySelector('.review-next').textContent = dueNow.length
      ? `${dueNow.length} card${dueNow.length === 1 ? '' : 's'} came due again while you reviewed.`
      : soon.length === 1 ? `1 card is due again in ${wait} min.`
      : soon.length ? `${soon.length} cards are due again within ${lastWait} min (the first in ${wait} min).`
      : 'No more cards due.';
    root.querySelector('#review-back').addEventListener('click', () => {
      state.review = null;
      renderStudy();
    });
    const more = root.querySelector('#review-more');
    if (more) more.addEventListener('click', () => {
      state.review = { queue: dueNow.sort((a, b) => a.data.srs.due - b.data.srs.due).map(c => c.id), index: 0, revealed: false };
      renderStudy();
    });
    // Offer to continue as soon as the next learning step comes due.
    if (!dueNow.length && soon.length) {
      clearTimeout(state.reviewTimer);
      state.reviewTimer = setTimeout(() => {
        if (state.view === 'study' && state.review && state.review.done) renderReview(root);
      }, soon[0].data.srs.due - now + 500);
    }
    renderSidebar();
    return;
  }
  // Computed once per card so the labels match what grading saves.
  if (!r.preview || r.previewFor !== card.id) {
    r.preview = previewReview(card.data.srs);
    r.previewFor = card.id;
  }
  const intervals = r.preview.map(p => p.interval);
  root.innerHTML = `
    <div class="review">
      <div class="review-progress">${r.index + 1} / ${r.queue.length} <button class="btn-small" id="review-stop">Stop</button></div>
      <div class="review-card">
        <div class="review-front md-view"></div>
        ${r.revealed ? '<hr><div class="review-back md-view"></div>' : ''}
        <div class="review-source">${sourceLink(card)}</div>
      </div>
      <div class="review-actions">
        ${r.revealed
          ? GRADES.map((g, i) => `<button class="btn grade grade-${g.label.toLowerCase()}" data-grade="${i}">${g.label}<small>${intervals[i]}</small></button>`).join('')
          : '<button class="btn btn-primary" id="reveal">Show answer <small>(space)</small></button>'}
      </div>
    </div>`;
  root.querySelector('.review-front').innerHTML = renderMarkdown(card.data.front, resolveLink);
  if (r.revealed) root.querySelector('.review-back').innerHTML = renderMarkdown(card.data.back, resolveLink);
  fillSourceLabels(root, card);
  root.querySelector('#review-stop').addEventListener('click', () => {
    state.review = null;
    renderStudy();
  });
  const reveal = root.querySelector('#reveal');
  if (reveal) reveal.addEventListener('click', () => { r.revealed = true; renderReview(root); });
  root.querySelectorAll('[data-grade]').forEach(b => b.addEventListener('click', () => grade(+b.dataset.grade)));
}

async function grade(i) {
  const r = state.review;
  // A double click or a repeated key must grade the card once, not skip the next.
  if (!r || r.grading || !r.revealed) return;
  r.grading = true;
  const card = store.get(r.queue[r.index]);
  try {
    await store.update(card.id, { srs: r.preview[i].srs });
    r.index += 1;
    r.revealed = false;
  } catch (e) {
    reportError('Saving the review failed', e);
  } finally {
    r.grading = false;
  }
  renderStudy();
}

// ── Spaces ──
//
// A space is a small private group with a shared paper library. Members put
// papers from their library on its shelf; anyone in it can add them to their
// own. Spaces are fetched from the server when shown (lib/vault/spaces.js).

const signedIn = () => !!(window.WhyAuth && window.WhyAuth.getUser());
const myId = () => window.WhyAuth?.getUser()?.id || null;

function renderSpaceList() {
  const list = $('#space-list');
  $('#new-space').classList.toggle('hidden', !signedIn());
  list.innerHTML = '';
  if (!signedIn()) {
    list.innerHTML = '<li class="side-empty">Sign in to share papers with a group</li>';
    return;
  }
  if (!spaces.list) {
    list.innerHTML = '<li class="side-empty">Loading…</li>';
    return;
  }
  if (!spaces.list.length) list.innerHTML = '<li class="side-empty">No spaces yet</li>';
  for (const sp of spaces.list) {
    const li = document.createElement('li');
    const active = state.view === 'space' && state.spaceId === sp.id;
    li.innerHTML = `<a href="#space=${encodeURIComponent(sp.id)}" class="side-item${active ? ' active' : ''}">
      <span class="side-item-title"></span><span class="side-item-meta">${sp.memberCount} ${sp.memberCount === 1 ? 'member' : 'members'}</span></a>`;
    li.querySelector('.side-item-title').textContent = sp.name;
    list.appendChild(li);
  }
}

function loadSpaceList() {
  if (!signedIn()) return;
  spaces.loadList().catch(e => {
    console.warn('Spaces unavailable', e);
    if (!spaces.list) spaces.list = [];
    renderSpaceList();
  });
}

async function newSpace() {
  if (!signedIn()) return toast('Sign in to make a space', true);
  const name = await promptDialog('Name the space', '', { placeholder: 'Journal club, Reading group, Lab…', maxLength: 80 });
  if (!name) return;
  const sp = await spaces.create(name);
  navigate('#space=' + encodeURIComponent(sp.id));
}

async function openSpace(id) {
  state.spaceId = id;
  const root = $('#view-space');
  if (!signedIn()) {
    root.innerHTML = '<div class="space"><p class="muted">Sign in to see this space.</p></div>';
    return;
  }
  if (spaces.details.has(id)) renderSpace(id);
  else root.innerHTML = '<div class="space"><p class="loading">Loading space…</p></div>';
  try {
    await spaces.load(id);
  } catch (e) {
    if (e.status === 404) {
      toast('That space is not available: you may have left it, or it was deleted', true);
      loadSpaceList();
      history.replaceState(null, '', location.pathname);
      return route();
    }
    throw e;
  }
  if (state.view === 'space' && state.spaceId === id) renderSpace(id);
}

function renderSpace(id) {
  const d = spaces.details.get(id);
  if (!d) return;
  const owner = d.role === 'owner';
  const root = $('#view-space');
  $('#view-title').textContent = d.space.name;
  const shelf = spaces.shelf(id);
  root.innerHTML = `
    <div class="space">
      <div class="space-head">
        <div class="space-title">
          <h2></h2>
          <p class="muted space-meta"></p>
        </div>
        <div class="space-actions">
          ${owner ? '<button class="btn btn-primary" id="space-invite">Invite</button>' : ''}
          <button class="btn-small" id="space-settings" title="${owner ? 'Members, rename or delete' : 'Members, leave'}">${owner ? 'Manage' : 'Members'}</button>
        </div>
      </div>
      <ul class="space-members" aria-label="Members"></ul>
      <section class="space-shelf">
        <div class="space-shelf-head">
          <h3>Library <span class="muted">${shelf.length}</span></h3>
          <button class="btn btn-secondary" id="space-add">Add a paper</button>
        </div>
        <ul class="shelf"></ul>
      </section>
      <p class="muted space-privacy">Only members see this space. They see your name and the papers you add here, never your marks, notes or anything else in your library.</p>
    </div>`;
  root.querySelector('h2').textContent = d.space.name;
  const n = d.members.length;
  root.querySelector('.space-meta').textContent = `${n} ${n === 1 ? 'member' : 'members'}` + (owner ? ' · you own this space' : '');
  const members = root.querySelector('.space-members');
  for (const m of d.members) {
    const li = document.createElement('li');
    li.className = 'member-chip';
    li.innerHTML = '<span class="avatar" aria-hidden="true"></span><span class="member-name"></span>';
    li.querySelector('.avatar').textContent = initials(m.displayName);
    li.querySelector('.member-name').textContent = m.id === myId() ? m.displayName + ' (you)' : m.displayName;
    members.appendChild(li);
  }

  const list = root.querySelector('.shelf');
  if (!shelf.length) list.innerHTML = '<li class="shelf-empty muted">No papers yet. Add one from your library and everyone here can read it.</li>';
  for (const post of shelf) list.appendChild(shelfItem(id, post, owner));

  root.querySelector('#space-invite')?.addEventListener('click', () => inviteDialog(id).catch(e => reportError('Invite failed', e)));
  root.querySelector('#space-settings').addEventListener('click', () => spaceSettingsDialog(id).catch(e => reportError('Space settings failed', e)));
  root.querySelector('#space-add').addEventListener('click', () => sharePapersDialog(id).catch(e => reportError('Adding to the space failed', e)));
}

function shelfItem(spaceId, post, owner) {
  const li = document.createElement('li');
  li.className = 'shelf-item';
  li.dataset.paper = post.id;
  const mine = post.authorId === myId();
  const inLibrary = !!liveDoc(post.id);
  li.innerHTML = `
    <div class="shelf-main">
      <div class="shelf-title"></div>
      <div class="shelf-authors muted"></div>
      <blockquote class="shelf-note"></blockquote>
      <div class="shelf-meta muted"></div>
    </div>
    <div class="shelf-actions">
      <button class="btn ${inLibrary ? 'btn-secondary' : 'btn-primary'} shelf-open">${inLibrary ? 'Open' : 'Add to my library'}</button>
      ${mine || owner ? '<button class="btn-small shelf-remove" title="Take this paper off the shelf">Remove</button>' : ''}
    </div>`;
  li.querySelector('.shelf-title').textContent = post.data.title;
  const authors = li.querySelector('.shelf-authors');
  if (post.data.authors) authors.textContent = post.data.authors;
  else authors.remove();
  const note = li.querySelector('.shelf-note');
  if (post.data.note) note.textContent = post.data.note;
  else note.remove();
  li.querySelector('.shelf-meta').textContent = `Added by ${mine ? 'you' : post.authorName}` + (post.data.pages ? ` · ${post.data.pages} pages` : '');

  const open = li.querySelector('.shelf-open');
  open.addEventListener('click', async () => {
    if (liveDoc(post.id)) return navigate('#doc=' + post.id);
    open.disabled = true;
    open.textContent = 'Adding…';
    try {
      const bytes = await spaces.download(spaceId, post.id);
      const id = await addPdf(bytes, post.data.filename || 'paper.pdf', { title: post.data.title, authors: post.data.authors });
      toast('Added to your library');
      navigate('#doc=' + id);
    } catch (e) {
      open.disabled = false;
      open.textContent = 'Add to my library';
      reportError('Could not add the paper', e);
    }
  });
  li.querySelector('.shelf-remove')?.addEventListener('click', async () => {
    const ok = await confirmDialog('Take this paper off the shelf?', mine
      ? 'Members who already added it keep their copy.'
      : `${post.authorName} added it. Members who already added it keep their copy.`, 'Remove');
    if (!ok) return;
    await spaces.unshare(spaceId, post.id).catch(e => reportError('Removing failed', e));
    renderSpace(spaceId);
  });
  return li;
}

// A yes/no dialog. Resolves true for the confirm button.
function confirmDialog(title, text, confirmLabel, danger = false) {
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form">
      <h3></h3><p class="muted"></p>
      <div class="dialog-actions">
        <button value="cancel" class="btn btn-secondary">Cancel</button>
        <button value="ok" class="btn ${danger ? 'btn-secondary danger' : 'btn-primary'}"></button>
      </div>
    </form>`;
  dlg.querySelector('h3').textContent = title;
  dlg.querySelector('p').textContent = text;
  dlg.querySelector('button[value="ok"]').textContent = confirmLabel;
  return new Promise(resolve => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok');
    dlg.showModal();
  });
}

async function sharePapersDialog(spaceId) {
  const onShelf = new Set(spaces.shelf(spaceId).map(p => p.id));
  const docs = store.all('doc').filter(d => !isTrashed(d) && !onShelf.has(d.id)).sort((a, b) => b.updatedAt - a.updatedAt);
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form share-form">
      <h3>Add papers to the shelf</h3>
      <p class="muted">Members can read them and add them to their own libraries. Your marks and notes stay private.</p>
      <ul class="share-list"></ul>
      <label>Note for the group (optional)<textarea rows="2" maxlength="1000" placeholder="Why it is worth reading, which section to start with…"></textarea></label>
      <p class="dialog-status" role="status"></p>
      <div class="dialog-actions">
        <button value="cancel" class="btn btn-secondary">Cancel</button>
        <button value="ok" class="btn btn-primary" disabled>Add</button>
      </div>
    </form>`;
  const list = dlg.querySelector('.share-list');
  const okBtn = dlg.querySelector('button[value="ok"]');
  if (!docs.length) {
    list.innerHTML = `<li class="muted">${store.all('doc').some(d => !isTrashed(d)) ? 'Every paper in your library is already here.' : 'Your library is empty. Add a PDF first.'}</li>`;
  }
  for (const d of docs) {
    const li = document.createElement('li');
    li.innerHTML = '<label class="share-row"><input type="checkbox"><span class="share-title"></span><span class="muted share-pages"></span></label>';
    li.querySelector('input').value = d.id;
    li.querySelector('.share-title').textContent = d.data.title;
    li.querySelector('.share-pages').textContent = d.data.pages ? d.data.pages + ' pp' : '';
    list.appendChild(li);
  }
  // A paper open now is the likely one to share.
  const current = state.docId && list.querySelector(`input[value="${state.docId}"]`);
  if (current) current.checked = true;
  const update = () => {
    const n = list.querySelectorAll('input:checked').length;
    okBtn.disabled = !n;
    okBtn.textContent = n > 1 ? `Add ${n} papers` : 'Add';
  };
  list.addEventListener('change', update);
  update();

  const chosen = await new Promise(resolve => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? [...list.querySelectorAll('input:checked')].map(i => i.value) : null);
    dlg.showModal();
  });
  if (!chosen || !chosen.length) return;
  const note = dlg.querySelector('textarea').value;
  const { stale, rejected } = await spaces.share(spaceId, chosen.map(id => paperPost(store.get(id), note)));
  if (stale.length) toast(`${stale.length === 1 ? 'That paper was' : stale.length + ' papers were'} already on the shelf`);
  else if (rejected.length) toast(`${rejected.length} paper(s) could not be added: ${rejected[0].issue}`, true);
  else toast(chosen.length === 1 ? 'Added to the shelf' : `${chosen.length} papers added to the shelf`);
  renderSpace(spaceId);
}

function inviteLink(code) {
  return location.origin + location.pathname + '#join=' + formatInviteCode(code);
}

async function inviteDialog(spaceId) {
  const d = spaces.details.get(spaceId);
  let invite = d.invite || (await spaces.newInvite(spaceId));
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form invite-form">
      <h3>Invite people</h3>
      <p class="muted">Anyone with this link can join after signing in. It works for 7 days.</p>
      <input type="text" class="invite-link" readonly aria-label="Invite link">
      <p class="dialog-status" role="status"></p>
      <div class="invite-manage">
        <button type="button" class="btn-small invite-new" title="Make a new link; the old one stops working">New link</button>
        <button type="button" class="btn-small invite-stop">Turn off link</button>
      </div>
      <div class="dialog-actions">
        <button value="cancel" class="btn btn-secondary">Done</button>
        <button type="button" class="btn btn-primary invite-copy">${navigator.share && COARSE.matches ? 'Share link' : 'Copy link'}</button>
      </div>
    </form>`;
  const field = dlg.querySelector('.invite-link');
  const status = dlg.querySelector('.dialog-status');
  const show = () => {
    field.value = invite ? inviteLink(invite.code) : '';
    field.placeholder = 'No invite link';
    const days = invite ? Math.max(1, Math.round((invite.expiresAt - Date.now()) / 86400000)) : 0;
    status.textContent = invite ? `Expires in ${days} ${days === 1 ? 'day' : 'days'}.` : 'The link is off. Nobody new can join until you make a new one.';
    dlg.querySelector('.invite-copy').disabled = !invite;
    dlg.querySelector('.invite-stop').disabled = !invite;
  };
  show();
  dlg.querySelector('.invite-copy').addEventListener('click', async () => {
    const url = field.value;
    try {
      if (navigator.share && COARSE.matches) {
        await navigator.share({ title: 'Join ' + d.space.name + ' on Why Academy', url });
        return;
      }
      await navigator.clipboard.writeText(url);
      status.textContent = 'Link copied.';
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      field.select();
      status.textContent = 'Copy the link above.';
    }
  });
  dlg.querySelector('.invite-new').addEventListener('click', async () => {
    invite = await spaces.newInvite(spaceId).catch(e => (reportError('New link failed', e), invite));
    show();
  });
  dlg.querySelector('.invite-stop').addEventListener('click', async () => {
    await spaces.stopInvite(spaceId).then(() => { invite = null; }, e => reportError('Turning off the link failed', e));
    show();
  });
  dlg.showModal();
  field.select();
}

async function spaceSettingsDialog(spaceId) {
  const d = spaces.details.get(spaceId);
  const owner = d.role === 'owner';
  const dlg = $('#dialog');
  dlg.innerHTML = `<form method="dialog" class="dialog-form space-settings">
      <h3></h3>
      <ul class="member-list"></ul>
      <div class="dialog-actions">
        ${owner ? '<button type="button" class="btn-small space-rename">Rename</button><button type="button" class="btn-small danger space-delete">Delete space</button>'
    : '<button type="button" class="btn-small danger space-leave">Leave space</button>'}
        <span class="spacer"></span>
        <button value="cancel" class="btn btn-secondary">Done</button>
      </div>
    </form>`;
  dlg.querySelector('h3').textContent = d.space.name;
  const list = dlg.querySelector('.member-list');
  for (const m of d.members) {
    const li = document.createElement('li');
    li.className = 'member-row';
    li.innerHTML = '<span class="avatar" aria-hidden="true"></span><span class="member-name"></span><span class="muted member-role"></span>';
    li.querySelector('.avatar').textContent = initials(m.displayName);
    li.querySelector('.member-name').textContent = m.displayName + (m.id === myId() ? ' (you)' : '');
    li.querySelector('.member-role').textContent = m.role === 'owner' ? 'Owner' : '';
    if (owner && m.role !== 'owner') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn-small';
      b.textContent = 'Remove';
      b.addEventListener('click', async () => {
        dlg.close();
        if (!(await confirmDialog(`Remove ${m.displayName}?`, 'Papers they added leave the shelf with them.', 'Remove', true))) return;
        await spaces.removeMember(spaceId, m.id).catch(e => reportError('Removing failed', e));
        renderSpace(spaceId);
      });
      li.appendChild(b);
    }
    list.appendChild(li);
  }
  dlg.querySelector('.space-rename')?.addEventListener('click', async () => {
    dlg.close();
    const name = await promptDialog('Rename the space', d.space.name, { maxLength: 80 });
    if (!name || name === d.space.name) return;
    await spaces.rename(spaceId, name).catch(e => reportError('Renaming failed', e));
    renderSpace(spaceId);
  });
  dlg.querySelector('.space-delete')?.addEventListener('click', async () => {
    dlg.close();
    if (!(await confirmDialog(`Delete ${d.space.name}?`, 'The space, its members and its shelf go for everyone. Papers people added to their own libraries stay there.', 'Delete space', true))) return;
    await spaces.remove(spaceId);
    toast('Space deleted');
    navigate('#');
  });
  dlg.querySelector('.space-leave')?.addEventListener('click', async () => {
    dlg.close();
    if (!(await confirmDialog(`Leave ${d.space.name}?`, 'Papers you added leave the shelf. Papers you added to your library stay yours.', 'Leave', true))) return;
    await spaces.leave(spaceId, myId());
    toast('You left the space');
    navigate('#');
  });
  dlg.showModal();
}

// #join=<code>: an invite link. Signed out, it asks for an account first;
// the route runs again once signed in.
async function joinFromLink(code) {
  state.spaceId = null;
  const root = $('#view-space');
  $('#view-title').textContent = 'Invite';
  const card = (title, text, buttons) => {
    root.innerHTML = `<div class="space"><div class="join-card"><h2></h2><p class="muted"></p><div class="join-actions"></div></div></div>`;
    root.querySelector('h2').textContent = title;
    root.querySelector('p').textContent = text;
    for (const [label, cls, run] of buttons) {
      const b = document.createElement('button');
      b.className = 'btn ' + cls;
      b.textContent = label;
      b.addEventListener('click', () => Promise.resolve(run()).catch(e => reportError(label + ' failed', e)));
      root.querySelector('.join-actions').appendChild(b);
    }
  };
  const leave = () => navigate('#');
  if (!code) return card('This invite link is incomplete', 'Ask for the link again, and open all of it.', [['Go to my library', 'btn-secondary', leave]]);
  if (!signedIn()) {
    return card("You're invited to a space", 'Spaces are small groups that share a paper library. Sign in or create an account to see the invite.', [
      ['Sign in', 'btn-primary', () => window.WhyAuth.signIn()],
      ['Create account', 'btn-secondary', () => window.WhyAuth.signUp()],
    ]);
  }
  root.innerHTML = '<div class="space"><p class="loading">Checking the invite…</p></div>';
  let preview;
  try {
    preview = await spaces.previewInvite(code);
  } catch (e) {
    return card('This invite does not work', e.message || 'It may have expired or been turned off. Ask for a new link.', [['Go to my library', 'btn-secondary', leave]]);
  }
  const go = () => {
    history.replaceState(null, '', '#space=' + encodeURIComponent(preview.spaceId));
    return route();
  };
  if (preview.isMember) return go();
  const n = preview.memberCount;
  card(`Join ${preview.name}?`,
    `${preview.ownerName} invited you. ${n} ${n === 1 ? 'member' : 'members'} so far. Members see your name and the papers you add to the shelf; nothing else from your library is shared.`, [
      ['Join', 'btn-primary', async () => {
        await spaces.join(code);
        toast('You joined ' + preview.name);
        await go();
      }],
      ['Not now', 'btn-secondary', leave],
    ]);
}

spaces.addEventListener('change', () => renderSpaceList());

// ── Store events ──

let refreshQueued = false;
store.addEventListener('change', e => {
  state.links = null;
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    renderSidebar();
    if (state.view === 'doc') {
      refreshDocOverlays();
      renderThread();
      if (state.panelMode !== 'contents') renderPanel();
      if (!$('#doc-notebook').contains(document.activeElement)) sideEditor.refreshFromStore();
    } else if (state.view === 'note') {
      mainEditor.refreshFromStore();
      if (mainEditor.draft) $('#view-title').textContent = mainEditor.draft.title || 'Untitled';
      renderPanel();
    } else if (state.view === 'study' && !state.review) {
      renderStudy();
    } else if (state.view === 'space' && state.spaceId) {
      renderSpace(state.spaceId); // "Add to my library" becomes "Open"
    }
    if (lastQuery) search(lastQuery);
  });
  if (e.detail.remote && state.view === 'empty') route();
});

const SYNC_SHORT = { synced: 'Synced', syncing: 'Syncing', offline: 'Offline', error: 'Sync error', local: 'This device', 'signed-out': 'Signed out' };
store.addEventListener('status', e => {
  const el = $('#sync-status');
  el.innerHTML = '<span class="sync-long"></span><span class="sync-short"></span>';
  el.querySelector('.sync-long').textContent = e.detail.message;
  el.querySelector('.sync-short').textContent = SYNC_SHORT[e.detail.state] || e.detail.state;
  el.title = e.detail.message;
  el.dataset.state = e.detail.state;
});

// ── Debug mode and bug reports ──

let buildInfo = null;

async function loadBuildInfo() {
  if (buildInfo) return buildInfo;
  try {
    const resp = await fetch('build.json', { cache: 'no-store' });
    buildInfo = resp.ok ? await resp.json() : { error: 'HTTP ' + resp.status };
  } catch (e) {
    buildInfo = { error: e.message };
  }
  return buildInfo;
}

// When each AI setting last changed, on any device (they sync).
function aiSettingTimes() {
  let times;
  try {
    times = JSON.parse(localStorage.getItem('why-academy.sync.pref-times') || '{}');
  } catch (e) {
    return { error: e.message };
  }
  const out = {};
  for (const k of ['handwriteBackend', 'handwriteEndpoint', 'handwriteModel', 'openrouterModel']) {
    if (times[k]) out[k] = new Date(times[k]).toISOString();
  }
  return out;
}

// What a developer needs to debug this session. No API keys, no note or
// paper text (the report goes to a public repo); ids and counts only.
function collectDiagnostics() {
  const items = [...store.items.values()];
  const counts = {};
  for (const it of items) if (!it.deleted) counts[it.kind] = (counts[it.kind] || 0) + 1;
  const backend = C.handwriteBackend();
  let endpointHost = null;
  try {
    endpointHost = new URL(backend === 'openrouter' ? C.OPENROUTER_URL : C.lmstudioEndpoint()).host;
  } catch (e) {
    endpointHost = 'invalid endpoint';
  }
  const doc = state.docId && store.get(state.docId);
  return {
    build: buildInfo,
    when: new Date().toISOString(),
    page: {
      route: location.hash.replace(/([?&]q=)[^&]*/, '$1...'),
      view: state.view,
      doc: doc ? { id: doc.id, pages: doc.data.pages, size: doc.data.size } : null,
      currentPage: state.pdf ? state.pdf.currentPage : null,
      zoom: state.pdf ? Math.round(state.pdf.zoom * 100) + '%' : null,
      tool: state.tool.tool,
      panel: state.panelOpen ? state.panelMode : null,
      notebookOpen: state.notebookOpen,
    },
    device: {
      userAgent: navigator.userAgent,
      viewport: `${innerWidth}x${innerHeight}@${devicePixelRatio}`,
      touch: matchMedia('(pointer: coarse)').matches,
      online: navigator.onLine,
      standalone: matchMedia('(display-mode: standalone)').matches,
    },
    account: { id: store.accountId || null },
    vault: {
      counts,
      sync: store.status,
      dirty: items.filter(it => it.dirty).length,
      rejected: items.filter(it => it.syncError).map(it => ({ id: it.id, kind: it.kind, issue: it.syncError })).slice(0, 20),
      fileErrors: store._fileErrors || 0,
      textIndexed: textIndex ? textIndex.size : null,
    },
    ai: {
      backend,
      model: backend === 'openrouter' ? C.openrouterModel() : C.lmstudioModel(),
      endpointHost,
      keySet: backend === 'openrouter' ? !!C.openrouterApiKey() : null,
      changedAt: aiSettingTimes(),
      explanationsInFlight: explaining.size,
      recentTaskErrors: store.all('task').filter(t => t.data.error).map(t => ({ id: t.id, error: t.data.error })).slice(-10),
    },
    recorder: window.WhyDebug ? window.WhyDebug.snapshot() : null,
  };
}

function renderDebugMode() {
  const on = !!(window.WhyDebug && window.WhyDebug.enabled());
  $('#bug-btn').classList.toggle('hidden', !on);
  const n = window.WhyDebug ? window.WhyDebug.errorCount() : 0;
  const badge = $('#bug-btn .bug-count');
  badge.textContent = String(n);
  badge.classList.toggle('hidden', !on || !n);
  $('#bug-btn').title = n ? `Report a bug: ${n} error(s) recorded this session (Ctrl+Shift+B)` : 'Report a bug (Ctrl+Shift+B)';
}

async function reportBug() {
  await loadBuildInfo();
  const { openBugReport } = await import('./lib/vault/bugreport.js');
  const user = window.WhyAuth && window.WhyAuth.getUser();
  await openBugReport({
    dialog: $('#dialog'),
    diagnostics: collectDiagnostics,
    toast,
    accountId: user ? user.id : null,
    allowlisted: !!(window.WhyAuth && window.WhyAuth.isAllowlisted()),
  });
}

// ── Wiring ──

function wire() {
  // Debug mode
  renderDebugMode();
  if (window.WhyDebug) window.WhyDebug.onChange(renderDebugMode);
  $('#bug-btn').addEventListener('click', () => reportBug().catch(e => reportError('Bug report failed', e)));
  addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'B' || e.key === 'b') && window.WhyDebug && window.WhyDebug.enabled()) {
      e.preventDefault();
      reportBug().catch(err => reportError('Bug report failed', err));
    }
  });

  $('#sidebar-toggle').addEventListener('click', () => setSidebar(document.body.classList.contains('sidebar-closed')));
  // Tapping the item that is already open changes no URL, so no navigation
  // runs: close the library on narrow screens on any link tap.
  $('#sidebar').addEventListener('click', e => {
    if (NARROW.matches && e.target.closest('a[href^="#"], #open-study')) setSidebar(false);
  });
  $('#search').addEventListener('input', e => {
    lastQuery = e.target.value;
    search(lastQuery);
  });
  $('#open-study').addEventListener('click', () => navigate('#study'));
  $('#file-input').addEventListener('change', e => {
    importFiles([...e.target.files]);
    e.target.value = '';
  });
  $('#new-note').addEventListener('click', newNote);
  $('#new-space').addEventListener('click', () => newSpace().catch(e => reportError('Making the space failed', e)));
  $('#delete-note').addEventListener('click', async () => {
    const n = store.get(state.noteId);
    mainEditor.close();
    navigate('#');
    if (!n) return;
    await trackedUpdate(n.id, { trashedAt: Date.now() });
    toast(`Moved "${snippet(noteTitle(n), 40)}" to Recently deleted`, false, { label: 'Undo', run: undo });
  });

  document.querySelectorAll('.tool[data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
  $('#zoom-in').addEventListener('click', () => state.pdf && state.pdf.setZoom(state.pdf.zoom * 1.2, state.pdf.fitWidth));
  $('#zoom-out').addEventListener('click', () => state.pdf && state.pdf.setZoom(state.pdf.zoom / 1.2, state.pdf.fitWidth));
  $('#zoom-fit').addEventListener('click', e => {
    if (!state.pdf) return;
    // Touch screens without the − and + buttons get them from the chip at
    // fit width; zoomed, the chip fits, as its label says.
    if (matchMedia('(max-width: 1000px) and (pointer: coarse)').matches && Math.round(state.pdf.zoom * 100) === 100) {
      e.stopPropagation();
      $('#zoom-menu').classList.toggle('hidden');
      return;
    }
    state.pdf.setZoom(1, true);
  });
  $('#zoom-menu').addEventListener('click', e => {
    const act = e.target.closest('[data-zoom]')?.dataset.zoom;
    if (!act || !state.pdf) return;
    e.stopPropagation();
    const v = state.pdf;
    if (act === 'fit') v.setZoom(1, true);
    else v.setZoom(v.zoom * (act === 'in' ? 1.25 : 0.8), v.fitWidth);
  });
  $('#page-input').addEventListener('change', e => state.pdf && state.pdf.goTo(+e.target.value));
  document.querySelectorAll('[data-history]').forEach(b => b.addEventListener('click', () => (b.dataset.history === 'undo' ? undo() : redo())));
  $('#clear-page').addEventListener('click', async () => {
    if (!state.pdf) return;
    const page = state.pdf.currentPage;
    const ink = store.get(inkId(state.docId, page));
    if (!ink || !ink.data.strokes.length) {
      toast(`No ink on page ${page}`);
      return;
    }
    await inkErased(state.docId, page, ink.data.strokes.map(s => s.id), 'Clear ink');
    toast(`Cleared ink on page ${page}: Undo brings it back`);
  });
  // Two-finger tap undoes, three-finger tap redoes (as in GoodNotes and
  // Notability). A tap is short and does not move; pinches and scrolls do.
  let tap = null;
  document.addEventListener('touchstart', e => {
    if (!e.target.closest('#view-doc, #view-note') || e.target.closest('input, textarea, button')) {
      tap = null;
      return;
    }
    const now = Date.now();
    if (!tap || now - tap.start > 300) tap = { start: now, max: 0, moved: false, pts: new Map() };
    for (const t of e.changedTouches) tap.pts.set(t.identifier, [t.clientX, t.clientY]);
    tap.max = Math.max(tap.max, e.touches.length);
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!tap) return;
    for (const t of e.changedTouches) {
      const p = tap.pts.get(t.identifier);
      if (p && Math.hypot(t.clientX - p[0], t.clientY - p[1]) > 12) tap.moved = true;
    }
  }, { passive: true });
  document.addEventListener('touchend', e => {
    if (!tap || e.touches.length) return;
    const t = tap;
    tap = null;
    if (t.moved || Date.now() - t.start > 350) return;
    if (t.max === 2) undo();
    else if (t.max === 3) redo();
  }, { passive: true });

  wireSplitHandle();
  $('#toggle-panel').addEventListener('click', () => togglePanel('marks'));
  $('#toggle-contents').addEventListener('click', () => togglePanel('contents'));
  $('#toggle-note-panel').addEventListener('click', () => setPanel(!state.panelOpen));
  // Close the color menus on any outside tap.
  document.addEventListener('click', e => {
    document.querySelectorAll('.swatch-menu:not(.hidden), #zoom-menu:not(.hidden)').forEach(m => m.classList.add('hidden'));
    // The account menu closes on a tap outside it or on one of its buttons.
    const acct = $('#account-menu');
    if (acct.open && (!acct.contains(e.target) || e.target.closest('.account-pop button'))) acct.open = false;
  });
  for (const ev of ['wheel', 'touchmove']) $('#doc-thread').addEventListener(ev, () => { threadFollow = false; }, { passive: true });
  // Keys and the scrollbar move it without either event: any scroll the sheet did not make.
  $('#doc-thread').addEventListener('scroll', e => {
    if (Math.abs(e.currentTarget.scrollTop - threadTop) > 2) threadFollow = false;
  }, { passive: true });
  $('#toggle-notebook').addEventListener('click', () => {
    state.notebookOpen = !state.notebookOpen;
    localStorage.setItem('reader.notebook', state.notebookOpen ? '1' : '0');
    if (state.notebookOpen && CRAMPED.matches) setSidebar(false);
    if (state.notebookOpen && state.thread) closeThread();
    applyNotebook().catch(e => reportError('Notebook failed', e));
  });

  // Text selection -> action bar. Debounced: selectionchange fires per character.
  let selTimer = null;
  document.addEventListener('selectionchange', () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      if (state.view !== 'doc') return;
      const t = currentSelectionTarget();
      if (t) showActions(t);
      else if (state.target && state.target.kind === 'selection') hideActions();
    }, 250);
  });

  touchSel = new TouchSelect($('#pdf-scroll'), {
    enabled: () => fingerSelects() && state.tool.tool === 'select',
    canStartAt: (x, y) => !!state.pdf && !state.pdf.annoAt(x, y),
    onChange: (range, { dragging }) => {
      // The actions step aside while a handle moves.
      if (dragging) return $('#action-bar').classList.add('hidden');
      const t = range && selectionTarget(range);
      if (!t) {
        if (state.target && state.target.kind === 'selection') hideActions();
        return;
      }
      // Below the end handle's knob, not over it.
      t.anchor = { left: t.anchor.left, width: t.anchor.width, top: t.anchor.top - 24, bottom: t.anchor.bottom + 24 };
      showActions(t);
    },
  });

  // Tap on a mark -> its actions. Clicks that end a pen stroke do not count.
  let lastPointer = 'mouse';
  addEventListener('pointerdown', e => {
    if (e.pointerType !== 'pen') return;
    localStorage.setItem('reader.pen', '1');
    document.body.classList.remove('finger-select');
  }, true);
  document.body.classList.toggle('finger-select', fingerSelects());
  COARSE.addEventListener('change', () => document.body.classList.toggle('finger-select', fingerSelects()));
  $('#pdf-scroll').addEventListener('pointerdown', e => { lastPointer = e.pointerType; }, true);
  $('#pdf-scroll').addEventListener('click', e => {
    if (!state.pdf || !window.getSelection().isCollapsed) return;
    const drawing = lastPointer !== 'touch' && state.tool.tool !== 'select';
    const a = drawing ? null : state.pdf.annoAt(e.clientX, e.clientY);
    // Working through marks: a tapped mark is found in the open Marks panel;
    // a tap elsewhere puts a portrait panel away.
    if (a && state.panelOpen && state.panelMode === 'marks') pointToMarkRow(a.id);
    else if (NARROW.matches && state.panelOpen) setPanel(false);
    if (drawing) return;
    if (a) tapMark(a, e.clientX, e.clientY);
    else if (state.target) hideActions();
  });
  $('#pdf-scroll').addEventListener('scroll', () => {
    // An unzipped page stays open while you scroll.
    if (state.target && state.target.kind !== 'selection' && !$('#action-bar').classList.contains('docked')) hideActions();
  }, { passive: true });

  // Drag and drop PDFs anywhere.
  let dragDepth = 0;
  addEventListener('dragenter', e => {
    if (![...e.dataTransfer.types].includes('Files')) return;
    dragDepth++;
    $('#drop-overlay').classList.remove('hidden');
  });
  addEventListener('dragleave', () => {
    if (--dragDepth <= 0) $('#drop-overlay').classList.add('hidden');
  });
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', e => {
    e.preventDefault();
    dragDepth = 0;
    $('#drop-overlay').classList.add('hidden');
    if (e.dataTransfer.files.length) importFiles([...e.dataTransfer.files]);
  });

  addEventListener('keydown', e => {
    if (e.target.closest('input, textarea, [contenteditable], dialog')) return;
    // Cmd/Ctrl +, - and 0 zoom the paper rather than the whole page.
    if ((e.metaKey || e.ctrlKey) && state.view === 'doc' && state.pdf && ['=', '+', '-', '0'].includes(e.key)) {
      e.preventDefault();
      const v = state.pdf;
      if (e.key === '0') v.setZoom(1, true);
      else v.setZoom(v.zoom * (e.key === '-' ? 0.8 : 1.25), v.fitWidth);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'f' && state.view === 'doc') {
      e.preventDefault();
      setPanel(true, 'contents');
      setTimeout(() => {
        const box = document.querySelector('#panel .find-box');
        if (box) {
          box.focus();
          box.select();
        }
      }, 50);
      return;
    }
    // Text fields keep their own undo; everywhere else Cmd/Ctrl+Z is ours.
    if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z' || e.key === 'y')) {
      e.preventDefault();
      if (e.key === 'y' || e.shiftKey) redo();
      else undo();
      return;
    }
    if (state.review && state.view === 'study') {
      if (e.key === ' ' && !state.review.revealed) {
        e.preventDefault();
        state.review.revealed = true;
        renderStudy();
      } else if (state.review.revealed && GRADES.some(g => g.key === e.key)) {
        grade(GRADES.findIndex(g => g.key === e.key));
      }
      return;
    }
    const keys = { s: 'select', p: 'pen', h: 'highlighter', e: 'eraser', r: 'region', l: 'lasso' };
    if (state.view === 'doc' && keys[e.key] && !e.metaKey && !e.ctrlKey) setTool(keys[e.key]);
    if (e.key === 'Escape') {
      const menu = document.querySelector('.swatch-menu:not(.hidden), #zoom-menu:not(.hidden)');
      if (menu) {
        menu.classList.add('hidden');
        return;
      }
      if (state.target) hideActions();
      else if (state.panelOpen && NARROW.matches) setPanel(false);
      else if (state.thread) closeThread();
    }
  });

  $('#guest-adopt').addEventListener('click', async () => {
    try {
      const n = await store.adoptGuest();
      $('#guest-banner').classList.add('hidden');
      toast(`Moved ${n} items into your account`);
    } catch (e) {
      reportError('Moving device-only items failed', e);
    }
  });

  addEventListener('hashchange', () => route().catch(e => reportError('Navigation failed', e)));
  // Rotation: the panel's position depends on portrait or landscape.
  NARROW.addEventListener('change', () => renderPanel());
  const flushEditors = () => {
    mainEditor.flush();
    sideEditor.flush();
  };
  addEventListener('pagehide', flushEditors);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushEditors();
    // Coming back to a space: others may have added papers meanwhile.
    else if (state.view === 'space' && state.spaceId) openSpace(state.spaceId).catch(e => reportError('Refreshing the space failed', e));
  });
}

let vaultOpening = Promise.resolve();
function openVault(user) {
  // The previous failure was already reported; do not let it block this open.
  vaultOpening = vaultOpening.catch(() => {}).then(() => openVaultNow(user));
  return vaultOpening;
}

async function openVaultNow(user) {
  const accountId = user ? user.id : null;
  if (store.db && store.accountId === accountId) return;
  spaces.reset();
  loadSpaceList();
  mainEditor.close();
  sideEditor.close();
  closeDoc();
  await store.open(accountId);
  purgeExpiredTrash();
  // Opening the reader with no route resumes where you left off.
  if (!location.hash || location.hash === '#') {
    const last = localStorage.getItem('reader.last');
    const r = last && new URLSearchParams(last.slice(1));
    const id = r && (r.get('doc') || r.get('note'));
    if (id && store.get(id)) history.replaceState(null, '', last);
  }
  if (accountId) {
    const n = await store.guestItemCount();
    $('#guest-banner').classList.toggle('hidden', n === 0);
    $('#guest-banner-text').textContent = `${n} items were saved on this device while signed out.`;
  } else {
    $('#guest-banner').classList.add('hidden');
  }
  await route();
}

function init() {
  wire();
  setTool(state.tool.tool);
  if (matchMedia('(max-width: 900px)').matches) setSidebar(false);
  C.initSettingsModal();
  window.WhyAuth.onReady(() => openVault(window.WhyAuth.getUser()).catch(e => reportError('Opening the vault failed', e)));
  document.addEventListener('whyauth:change', e => openVault(e.detail.user).catch(err => reportError('Opening the vault failed', err)));
  window.WhyAuth.init();
}

init();
