// Why Academy — shared spaces (browser)
//
// A space is a small private group of accounts with a shared paper library
// (worker/spaces.js). Unlike the vault, spaces live on the server only: the
// reader fetches them when they are shown and keeps each shelf in memory,
// pulling only posts newer than its cursor. Nothing here touches the vault
// except "Add to my library", which goes through the reader's own import.

const FILE_ID = /^[0-9a-f]{64}$/;

export class SpaceApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, init = {}) {
  const resp = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: init.body ? { 'Content-Type': 'application/json', ...(init.headers || {}) } : init.headers,
  });
  if (!resp.ok) {
    let message = 'HTTP ' + resp.status;
    try {
      message = (await resp.json()).error || message;
    } catch {
      // not JSON
    }
    throw new SpaceApiError(resp.status, message);
  }
  return resp;
}

const send = (method, body) => ({ method, body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

// ── Pure helpers (tests/spaces.test.js) ──

// Applies pulled posts to a Map(id -> post); later seq wins, tombstones stay
// so a re-pull cannot resurrect them.
export function applyPosts(posts, incoming) {
  for (const p of incoming) {
    const cur = posts.get(p.id);
    if (!cur || cur.seq === undefined || p.seq >= cur.seq) posts.set(p.id, p);
  }
  return posts;
}

// The shelf: live papers, newest first.
export function shelfOf(posts) {
  return [...posts.values()]
    .filter(p => p.kind === 'paper' && !p.deleted)
    .sort((a, b) => (b.seq || 0) - (a.seq || 0));
}

// "Ada Lovelace" -> "AL", "bob" -> "B".
export function initials(name) {
  const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return letters.map(w => [...w][0]).join('').toUpperCase() || '?';
}

// "#join=ABCD-EFGH" or a pasted link -> "ABCDEFGH", else null.
export function inviteCodeFrom(text) {
  const m = String(text || '').match(/join=([A-Za-z0-9-]+)/);
  const code = (m ? m[1] : String(text || '')).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === 8 ? code : null;
}

export function formatInviteCode(code) {
  return code.slice(0, 4) + '-' + code.slice(4);
}

// What a paper post carries: the doc's public fields, never its marks or notes.
export function paperPost(doc, note, now = Date.now()) {
  if (!FILE_ID.test(doc.id)) throw new Error('not a paper id');
  const data = {
    title: String(doc.data.title || 'Untitled').slice(0, 500),
    filename: String(doc.data.filename || 'paper.pdf').slice(0, 300),
    pages: doc.data.pages || 0,
    size: doc.data.size || 0,
  };
  if (doc.data.authors) data.authors = String(doc.data.authors).slice(0, 2000);
  if (note && note.trim()) data.note = note.trim().slice(0, 1000);
  return { id: doc.id, kind: 'paper', updatedAt: now, deleted: false, data };
}

// ── Client ──

export class Spaces extends EventTarget {
  constructor() {
    super();
    this.list = null; // [{ id, name, role, memberCount }] once loaded
    this.details = new Map(); // id -> { space, role, members, invite }
    this.shelves = new Map(); // id -> { posts: Map, cursor }
  }

  reset() {
    this.list = null;
    this.details.clear();
    this.shelves.clear();
    this._changed();
  }

  _changed() {
    this.dispatchEvent(new Event('change'));
  }

  async loadList() {
    const { spaces } = await (await api('/api/spaces')).json();
    this.list = spaces;
    this._changed();
    return spaces;
  }

  async create(name) {
    const space = await (await api('/api/spaces', send('POST', { name }))).json();
    await this.loadList();
    return space;
  }

  async load(id) {
    const detail = await (await api('/api/spaces/' + enc(id))).json();
    this.details.set(id, detail);
    await this.pull(id);
    this._changed();
    return detail;
  }

  async pull(id) {
    const shelf = this.shelves.get(id) || { posts: new Map(), cursor: 0 };
    for (;;) {
      const page = await (await api(`/api/spaces/${enc(id)}/pull?since=${shelf.cursor}`)).json();
      applyPosts(shelf.posts, page.posts);
      shelf.cursor = page.cursor;
      if (!page.more) break;
    }
    this.shelves.set(id, shelf);
    return shelf;
  }

  shelf(id) {
    const s = this.shelves.get(id);
    return s ? shelfOf(s.posts) : [];
  }

  async rename(id, name) {
    await api('/api/spaces/' + enc(id), send('PATCH', { name }));
    await Promise.all([this.load(id), this.loadList()]);
  }

  async remove(id) {
    await api('/api/spaces/' + enc(id), send('DELETE'));
    this.details.delete(id);
    this.shelves.delete(id);
    await this.loadList();
  }

  async leave(id, accountId) {
    await api(`/api/spaces/${enc(id)}/members/${enc(accountId)}`, send('DELETE'));
    this.details.delete(id);
    this.shelves.delete(id);
    await this.loadList();
  }

  async removeMember(id, accountId) {
    await api(`/api/spaces/${enc(id)}/members/${enc(accountId)}`, send('DELETE'));
    await this.load(id);
  }

  async newInvite(id) {
    const invite = await (await api(`/api/spaces/${enc(id)}/invite`, send('POST'))).json();
    const d = this.details.get(id);
    if (d) d.invite = invite;
    return invite;
  }

  async stopInvite(id) {
    await api(`/api/spaces/${enc(id)}/invite`, send('DELETE'));
    const d = this.details.get(id);
    if (d) d.invite = null;
  }

  async previewInvite(code) {
    return (await api('/api/invites/' + enc(code))).json();
  }

  async join(code) {
    const result = await (await api(`/api/invites/${enc(code)}/join`, send('POST'))).json();
    await this.loadList();
    return result;
  }

  // Puts papers on the shelf. Returns the posts that did not go up as ours
  // (already shared by someone else, or rejected).
  async share(id, posts) {
    const { stale, rejected } = await (await api(`/api/spaces/${enc(id)}/push`, send('POST', { posts }))).json();
    await this.pull(id);
    this._changed();
    return { stale, rejected };
  }

  async unshare(id, paperId) {
    await api(`/api/spaces/${enc(id)}/posts/${enc(paperId)}`, send('DELETE'));
    await this.pull(id);
    this._changed();
  }

  async download(id, paperId) {
    const resp = await api(`/api/spaces/${enc(id)}/files/${enc(paperId)}`);
    return new Uint8Array(await resp.arrayBuffer());
  }
}
