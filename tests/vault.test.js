import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  validateItem,
  pushItems,
  pullItems,
  isPdf,
  sha256Hex,
} from '../worker/vault.js';
import {
  newId,
  inkId,
  mergeInk,
  resolveIncoming,
  parseLinks,
  buildLinkIndex,
  notesForDoc,
  selectionRects,
  annoPages,
  annoRects,
  studyQueue,
  nextUpdatedAt,
} from '../lib/vault/model.js';

const DOC = 'a'.repeat(64);
const ACCOUNT = 'acct1';

// Minimal D1 binding over node:sqlite: enough of prepare/bind/run/all/first
// and batch (one transaction) to exercise the real SQL.
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE accounts (id TEXT PRIMARY KEY)");
  db.exec(readFileSync(new URL('../worker/migrations/0003_vault.sql', import.meta.url), 'utf8'));
  db.prepare('INSERT INTO accounts (id) VALUES (?)').run(ACCOUNT);
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) || null,
    _exec: () => db.prepare(sql).run(...args),
  });
  return {
    raw: db,
    prepare: sql => wrap(sql),
    batch: async stmts => {
      db.exec('BEGIN');
      try {
        for (const s of stmts) s._exec();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function item(kind, data, extra = {}) {
  return { id: newId(), kind, updatedAt: 1000, deleted: false, data, ...extra };
}

const stroke = id => ({ id, tool: 'pen', color: '#1f2937', width: 0.003, points: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5] });

describe('marks over a page break', () => {
  const a = { data: { page: 3, rects: [[0, 0.9, 1, 0.02]], more: [{ page: 4, rects: [[0, 0.05, 0.5, 0.02]] }] } };
  test('cover their own page and the next', () => {
    assert.deepEqual(annoPages(a), [3, 4]);
    assert.deepEqual(annoRects(a, 4), [[0, 0.05, 0.5, 0.02]]);
    assert.deepEqual(annoRects(a, 5), []);
    assert.deepEqual(annoPages({ data: { page: 2, rects: [] } }), [2]);
  });
});

describe('vault item validation', () => {
  test('accepts every kind the client creates', () => {
    const items = [
      { id: DOC, kind: 'doc', updatedAt: 1, deleted: false, data: { title: 'Attention', filename: 'a.pdf', pages: 12, size: 1000 } },
      item('note', { title: 'Softmax', blocks: [{ id: newId(), type: 'md', text: 'see [[@x]]' }, { id: newId(), type: 'ink', aspect: 0.5, strokes: [stroke(newId())] }] }),
      item('anno', { docId: DOC, page: 3, type: 'highlight', rects: [[0.1, 0.2, 0.3, 0.02]], quote: 'scaled dot-product', color: 'yellow' }),
      item('anno', { docId: DOC, page: 3, type: 'highlight', rects: [[0.1, 0.9, 0.3, 0.02]], more: [{ page: 4, rects: [[0.1, 0.05, 0.2, 0.02]] }], quote: 'over the break', color: 'yellow' }),
      { id: inkId(DOC, 3), kind: 'ink', updatedAt: 1, deleted: false, data: { docId: DOC, page: 3, strokes: [stroke(newId())], erased: [] } },
      item('card', { front: 'Why scale by sqrt(d_k)?', back: 'Keeps logits O(1)', docId: DOC, srs: { due: 0, state: 0 } }),
      item('task', { text: 'Explain layer norm', type: 'explain', status: 'open', docId: DOC }),
    ];
    for (const it of items) {
      const { error } = validateItem(it);
      assert.equal(error, undefined, it.kind + ': ' + JSON.stringify(error));
    }
  });

  test('keeps unknown data fields from newer clients', () => {
    const { item: out } = validateItem(item('task', { text: 't', type: 'todo', status: 'open', priority: 2 }));
    assert.equal(out.data.priority, 2);
  });

  test('rejects bad shapes', () => {
    assert.ok(validateItem({ ...item('task', {}), kind: 'nope' }).error);
    assert.ok(validateItem(item('anno', { docId: 'short', page: 1, type: 'highlight', rects: [[0, 0, 1, 1]], quote: '', color: 'y' })).error);
    assert.ok(validateItem(item('anno', { docId: DOC, page: 1, type: 'highlight', rects: [[0, 0, 1, 1]], more: [{ page: 2, rects: [] }], quote: '', color: 'y' })).error);
    assert.ok(validateItem({ id: 'bad id!', kind: 'task', updatedAt: 1, deleted: false, data: {} }).error);
    assert.ok(validateItem({ id: 'not-a-sha', kind: 'doc', updatedAt: 1, deleted: false, data: { title: '', filename: '', pages: 0, size: 0 } }).error);
  });

  test('tombstones carry no data', () => {
    const { item: out } = validateItem({ ...item('note', { anything: true }), deleted: true });
    assert.deepEqual(out.data, {});
  });
});

describe('vault push/pull', () => {
  test('seq increases and pull returns only newer items', async () => {
    const db = fakeD1();
    const a = item('task', { text: 'a', type: 'todo', status: 'open' });
    const b = item('task', { text: 'b', type: 'todo', status: 'open' });
    await pushItems(db, ACCOUNT, [a, b]);
    const first = await pullItems(db, ACCOUNT, 0);
    assert.deepEqual(first.items.map(i => i.id), [a.id, b.id]);
    assert.equal(first.more, false);

    await pushItems(db, ACCOUNT, [{ ...a, updatedAt: 2000, data: { ...a.data, status: 'done' } }]);
    const second = await pullItems(db, ACCOUNT, first.cursor);
    assert.deepEqual(second.items.map(i => [i.id, i.data.status]), [[a.id, 'done']]);
    assert.ok(second.cursor > first.cursor);
  });

  test('an older write loses and comes back as stale', async () => {
    const db = fakeD1();
    const a = item('task', { text: 'new', type: 'todo', status: 'open' }, { updatedAt: 5000 });
    await pushItems(db, ACCOUNT, [a]);
    const { stale } = await pushItems(db, ACCOUNT, [{ ...a, updatedAt: 4000, data: { ...a.data, text: 'old' } }]);
    assert.equal(stale.length, 1);
    assert.equal(stale[0].data.text, 'new');
    const { items } = await pullItems(db, ACCOUNT, 0);
    assert.equal(items[0].data.text, 'new');
  });

  test('re-pushing the same copy is not stale', async () => {
    const db = fakeD1();
    const a = item('task', { text: 'x', type: 'todo', status: 'open' });
    await pushItems(db, ACCOUNT, [a]);
    assert.deepEqual((await pushItems(db, ACCOUNT, [a])).stale, []);
  });

  test('an id cannot change kind', async () => {
    const db = fakeD1();
    const a = item('task', { text: 'x', type: 'todo', status: 'open' });
    await pushItems(db, ACCOUNT, [a]);
    const { stale } = await pushItems(db, ACCOUNT, [{ ...a, kind: 'note', updatedAt: 9000, data: { title: 'n', blocks: [] } }]);
    assert.equal(stale[0].kind, 'task');
  });

  test('accounts are isolated', async () => {
    const db = fakeD1();
    db.raw.prepare('INSERT INTO accounts (id) VALUES (?)').run('other');
    await pushItems(db, ACCOUNT, [item('task', { text: 'mine', type: 'todo', status: 'open' })]);
    assert.equal((await pullItems(db, 'other', 0)).items.length, 0);
  });

  test('pull pages through large result sets', async () => {
    const db = fakeD1();
    const many = Array.from({ length: 250 }, (_, i) => item('task', { text: 't' + i, type: 'todo', status: 'open' }));
    await pushItems(db, ACCOUNT, many.slice(0, 200));
    await pushItems(db, ACCOUNT, many.slice(200));
    const seen = [];
    let cursor = 0;
    for (;;) {
      const page = await pullItems(db, ACCOUNT, cursor);
      seen.push(...page.items.map(i => i.id));
      cursor = page.cursor;
      if (!page.more) break;
    }
    assert.equal(new Set(seen).size, 250);
  });
});

describe('vault files', () => {
  test('recognizes PDFs and hashes like the client', async () => {
    assert.ok(isPdf(new TextEncoder().encode('%PDF-1.7\n...')));
    assert.ok(!isPdf(new TextEncoder().encode('<html>')));
    assert.equal(await sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('vault model', () => {
  test('ink merge is a union minus erased strokes', () => {
    const merged = mergeInk(
      { docId: DOC, page: 1, strokes: [stroke('s1'), stroke('s2')], erased: [] },
      { docId: DOC, page: 1, strokes: [stroke('s1'), stroke('s3')], erased: ['s2'] },
    );
    assert.deepEqual(merged.strokes.map(s => s.id).sort(), ['s1', 's3']);
    assert.deepEqual(merged.erased, ['s2']);
  });

  test('incoming copy replaces clean local items', () => {
    const remote = item('task', { text: 'r', type: 'todo', status: 'open' }, { updatedAt: 1 });
    const out = resolveIncoming({ ...remote, data: { text: 'l' }, dirty: false, updatedAt: 99 }, remote, 100);
    assert.equal(out.item, remote);
    assert.equal(out.dirty, false);
  });

  test('newer local edits survive a pull', () => {
    const remote = item('task', { text: 'r', type: 'todo', status: 'open' }, { updatedAt: 1 });
    const local = { ...remote, data: { ...remote.data, text: 'l' }, updatedAt: 5, dirty: true };
    const out = resolveIncoming(local, remote, 100);
    assert.equal(out.item.data.text, 'l');
    assert.equal(out.dirty, true);
  });

  test('dirty ink merges with the incoming copy and stays dirty', () => {
    const id = inkId(DOC, 2);
    const local = { id, kind: 'ink', updatedAt: 10, deleted: false, dirty: true, data: { docId: DOC, page: 2, strokes: [stroke('a')], erased: [] } };
    const remote = { id, kind: 'ink', updatedAt: 20, deleted: false, data: { docId: DOC, page: 2, strokes: [stroke('b')], erased: [] } };
    const out = resolveIncoming(local, remote, 15);
    assert.deepEqual(out.item.data.strokes.map(s => s.id).sort(), ['a', 'b']);
    assert.equal(out.dirty, true);
    assert.ok(out.item.updatedAt > 20);
  });

  test('a losing local note is kept as a conflict copy', () => {
    const remote = item('note', { title: 'Attention', blocks: [{ id: 'b1xxxx', type: 'md', text: 'server' }] }, { updatedAt: 50 });
    const local = { ...remote, data: { ...remote.data, blocks: [{ id: 'b1xxxx', type: 'md', text: 'mine' }] }, updatedAt: 40, dirty: true };
    const out = resolveIncoming(local, remote, 60);
    assert.equal(out.item, remote);
    assert.equal(out.extra.length, 1);
    assert.equal(out.extra[0].data.title, 'Attention (conflict copy)');
    assert.equal(out.extra[0].data.blocks[0].text, 'mine');
  });

  test('nextUpdatedAt never repeats or goes back', () => {
    assert.equal(nextUpdatedAt(100, 50), 101);
    assert.equal(nextUpdatedAt(100, 500), 500);
  });

  test('wikilinks', () => {
    const links = parseLinks('See [[Transformers]] and [[@abc123|eq. 1]] or [[Layer Norm|LN]].');
    assert.deepEqual(links.map(l => [l.type, l.title || l.id, l.label]), [
      ['title', 'Transformers', null],
      ['anno', 'abc123', 'eq. 1'],
      ['title', 'Layer Norm', 'LN'],
    ]);
  });

  test('link index resolves notes, docs and passages; reports missing targets', () => {
    const anno = item('anno', { docId: DOC, page: 1, type: 'highlight', rects: [[0, 0, 1, 1]], quote: 'q', color: 'y' });
    const doc = { id: DOC, kind: 'doc', updatedAt: 1, deleted: false, data: { title: 'Attention Is All You Need' } };
    const target = item('note', { title: 'Softmax', blocks: [] });
    const source = item('note', {
      title: 'Reading log',
      blocks: [{ id: newId(), type: 'md', text: `[[softmax]] [[attention is all you need]] [[@${anno.id}]] [[Nowhere]]` }],
    });
    const idx = buildLinkIndex([anno, doc, target, source]);
    assert.deepEqual(idx.outgoing.get(source.id).map(l => l.kind), ['note', 'doc', 'anno', 'missing']);
    assert.ok(idx.backlinks.get(target.id).has(source.id));
    assert.ok(idx.unresolved.has('nowhere'));
    assert.deepEqual([...notesForDoc(idx, [anno, doc, target, source], DOC)], [source.id]);
  });

  test('selection rects merge per line and normalize', () => {
    const rects = selectionRects(
      [
        { left: 10, top: 100, width: 50, height: 12 },
        { left: 60, top: 101, width: 40, height: 12 },
        { left: 10, top: 120, width: 80, height: 12 },
      ],
      200,
      400,
    );
    assert.deepEqual(rects, [[0.05, 0.25, 0.45, 0.0325], [0.05, 0.3, 0.4, 0.03]]);
  });

  test('study queue orders due cards and splits tasks by status', () => {
    const now = 10_000;
    const card = due => item('card', { front: 'f', back: 'b', srs: { due, state: 2 } });
    const items = [card(500), card(50), card(now + 1), item('task', { text: 'x', type: 'explain', status: 'ready' }), item('task', { text: 'y', type: 'todo', status: 'open' })];
    const q = studyQueue(items, now);
    assert.deepEqual(q.dueCards.map(c => c.data.srs.due), [50, 500]);
    assert.equal(q.toReview.length, 1);
    assert.equal(q.open.length, 1);
  });
});

describe('ink sync across devices', () => {
  const ink = (strokes, updatedAt, erased = []) => ({
    id: inkId(DOC, 1), kind: 'ink', updatedAt, deleted: false, data: { docId: DOC, page: 1, strokes, erased },
  });

  test('two devices inking the same page offline both keep their strokes', async () => {
    const db = fakeD1();
    await pushItems(db, ACCOUNT, [ink([stroke('base')], 100)]);
    // Both devices start from "base", add a stroke offline, then push.
    const a = await pushItems(db, ACCOUNT, [ink([stroke('base'), stroke('fromA')], 200)]);
    const b = await pushItems(db, ACCOUNT, [ink([stroke('base'), stroke('fromB')], 300)]);
    const { items } = await pullItems(db, ACCOUNT, 0);
    assert.deepEqual(items[0].data.strokes.map(s => s.id).sort(), ['base', 'fromA', 'fromB']);
    assert.deepEqual(a.stale, []);
    // B's copy lacked fromA, so B gets the merged page back.
    assert.equal(b.stale.length, 1);
    assert.equal(b.stale[0].data.strokes.length, 3);
  });

  test('an older push still merges instead of being dropped', async () => {
    const db = fakeD1();
    await pushItems(db, ACCOUNT, [ink([stroke('new')], 500)]);
    await pushItems(db, ACCOUNT, [ink([stroke('old')], 100)]);
    const { items } = await pullItems(db, ACCOUNT, 0);
    assert.deepEqual(items[0].data.strokes.map(s => s.id).sort(), ['new', 'old']);
  });

  test('erasing on one device removes the stroke after merge', async () => {
    const db = fakeD1();
    await pushItems(db, ACCOUNT, [ink([stroke('s1'), stroke('s2')], 100)]);
    await pushItems(db, ACCOUNT, [ink([stroke('s2')], 200, ['s1'])]);
    const { items } = await pullItems(db, ACCOUNT, 0);
    assert.deepEqual(items[0].data.strokes.map(s => s.id), ['s2']);
  });

  test('a client that receives a merged page it already covers stays clean', () => {
    const remote = ink([stroke('a'), stroke('b')], 300);
    const local = { ...ink([stroke('a')], 200), dirty: true };
    const out = resolveIncoming(local, remote, 400);
    assert.equal(out.dirty, false);
    assert.equal(out.item, remote);
  });
});

describe('equation LaTeX tidy-up', async () => {
  const { tidyLatex } = await import('../lib/vault/ai.js');

  test('turns plain-text math copied from a PDF into LaTeX', () => {
    assert.equal(tidyLatex('Var( q .k / \\text{sqrt}(d\\_k) ) = d\\_k / d\\_k = 1'), 'Var( q .k / \\sqrt{d_k} ) = d_k / d_k = 1');
    assert.equal(tidyLatex('s_i (\\text{delta}_{ij} - s_j)'), 's_i (\\delta_{ij} - s_j)');
    assert.equal(tidyLatex('\\text{Var}(x) + sqrt(y)'), '\\operatorname{Var}(x) + \\sqrt{y}');
  });

  test('leaves good LaTeX alone', () => {
    const good = 'q \\cdot k = \\sum_{i=1}^{d_k} q_i k_i, \\quad \\sqrt{x}';
    assert.equal(tidyLatex(good), good);
  });
});

describe('streamChat stop and idle timeout', async () => {
  const { streamChat } = await import('../lib/vault/ai.js');
  const enc = s => new TextEncoder().encode(s);
  // Runs fn with a fake backend whose stream body is written by feed(controller, signal).
  const withBackend = async (feed, fn) => {
    const saved = { window: globalThis.window, fetch: globalThis.fetch };
    globalThis.window = { WhyCommon: { chatRequest: () => ({ url: 'http://bridge.test', init: {}, backend: 'test' }) } };
    globalThis.fetch = async (url, init) => new Response(new ReadableStream({
      start(c) {
        init.signal.addEventListener('abort', () => c.error(init.signal.reason));
        feed(c, init.signal);
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    try {
      return await fn();
    } finally {
      globalThis.window = saved.window;
      globalThis.fetch = saved.fetch;
    }
  };
  // One delta, then silence forever.
  const stall = c => c.enqueue(enc('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));

  test('a stream that goes silent for the idle time fails with a retryable error', async () => {
    const seen = [];
    await withBackend(stall, () => assert.rejects(streamChat([], 10, 0, t => seen.push(t), undefined, 50), /sent nothing for .* Retry/));
    assert.deepEqual(seen, ['Hi']);
  });

  test('keep-alives past the idle time keep a slow first token alive', async () => {
    const feed = (c, signal) => {
      let n = 0;
      const tick = setInterval(() => {
        if (signal.aborted) return clearInterval(tick);
        if (++n < 8) return c.enqueue(enc(': OPENROUTER PROCESSING\n\n')); // 8 x 20 ms, well past the 50 ms idle limit
        clearInterval(tick);
        c.enqueue(enc('data: {"choices":[{"delta":{"content":"Late"}}]}\n\ndata: [DONE]\n\n'));
        c.close();
      }, 20);
    };
    assert.equal(await withBackend(feed, () => streamChat([], 10, 0, () => {}, undefined, 50)), 'Late');
  });

  test('Stop aborts the request with its own reason', async () => {
    const stop = new AbortController();
    await withBackend(stall, () => assert.rejects(streamChat([], 10, 0, () => stop.abort(new Error('Stopped.')), stop, 5000), /^Error: Stopped\.$/));
  });
});

describe('friendly AI errors', async () => {
  const { friendlyError } = await import('../lib/vault/ai.js');

  test('the bridge is recognised by its own error bodies, other endpoints are not', () => {
    assert.match(friendlyError(new Error('lmstudio HTTP 401: {"error":{"message":"Bad or missing bridge token"}}')), /endpoint token.*Settings/);
    assert.match(friendlyError(new Error('lmstudio HTTP 429: {"error":{"message":"The bridge is busy"}}')), /busy with other questions/);
    assert.match(friendlyError(new Error('AI service error: claude exited without a reply (code null)')), /stopped before it answered/);
    // LM Studio or any other own endpoint keeps the generic wording.
    assert.match(friendlyError(new Error('lmstudio HTTP 401: Unauthorized')), /rejected the API key/);
    assert.match(friendlyError(new Error('openrouter HTTP 429: slow down')), /rate limiting/);
  });

  test('network failures are friendly, other TypeErrors keep their message', () => {
    assert.match(friendlyError(new TypeError('Failed to fetch')), /Couldn't reach/);
    assert.equal(friendlyError(new TypeError('x is undefined')), 'x is undefined');
  });
});

describe('card draft parsing', async () => {
  const { parseCardReply } = await import('../lib/vault/ai.js');

  test('reads FRONT/BACK sections with raw LaTeX', () => {
    const card = parseCardReply('FRONT:\nWhat is $\\frac{\\partial s_i}{\\partial z_j}$?\nBACK:\n$s_i(\\delta_{ij} - s_j)$');
    assert.equal(card.front, 'What is $\\frac{\\partial s_i}{\\partial z_j}$?');
    assert.equal(card.back, '$s_i(\\delta_{ij} - s_j)$');
  });

  test('accepts valid JSON and rejects junk', () => {
    assert.deepEqual(parseCardReply('{"front": "Q", "back": "A"}'), { front: 'Q', back: 'A' });
    assert.throws(() => parseCardReply('{"front": "\\delta bad"}'));
    assert.throws(() => parseCardReply('Sure, here is a card about softmax.'));
  });
});

describe('push batches with bad items', async () => {
  const { partitionItems } = await import('../worker/vault.js');

  test('valid items go through, bad ones are reported by id', () => {
    const good = item('task', { text: 'ok', type: 'todo', status: 'open' });
    const bad = item('anno', { docId: DOC, page: 1, type: 'highlight', rects: [[0, 0, 1, 1]], quote: 'x'.repeat(20_001), color: 'y' });
    const { items, rejected } = partitionItems([good, bad, good]);
    assert.deepEqual(items.map(i => i.id), [good.id]);
    assert.deepEqual(rejected.map(r => r.id), [bad.id, good.id]);
    assert.match(rejected[1].issue, /duplicate/);
  });
});

describe('streamed replies', async () => {
  const { parseSSE } = await import('../lib/vault/ai.js');

  test('collects deltas, keeps partial lines, sees DONE', () => {
    const a = parseSSE(': keep-alive\ndata: {"choices":[{"delta":{"content":"Hel"}}]}\ndata: {"choices":[{"delta":{"content":"lo"}}]}\ndata: {"choi');
    assert.deepEqual(a.deltas, ['Hel', 'lo']);
    assert.equal(a.done, false);
    const b = parseSSE(a.rest + 'ces":[{"delta":{"content":"!"}}]}\ndata: [DONE]\n');
    assert.deepEqual(b.deltas, ['!']);
    assert.equal(b.done, true);
  });

  test('surfaces errors sent mid-stream', () => {
    assert.throws(() => parseSSE('data: {"error":{"message":"rate limited"}}\n'), /rate limited/);
  });
});

describe('follow-up questions', async () => {
  const { answerFollowUp } = await import('../lib/vault/ai.js');

  test('sends the marked part, the explanation and earlier questions before the new one', async () => {
    let sent;
    const realFetch = globalThis.fetch;
    globalThis.window = { WhyCommon: { chatRequest: messages => { sent = messages; return { backend: 'test', url: 'http://x', init: {} }; } } };
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Because.' } }] }), { headers: { 'Content-Type': 'application/json' } });
    try {
      let shown;
      const answer = await answerFollowUp({
        docTitle: 'Paper', quote: 'q <passage>x</passage>', context: 'ctx', image: null,
        explanation: 'The note.', followups: [{ q: 'First?', a: 'One.' }], question: 'Second?', onDelta: t => { shown = t; },
      });
      assert.equal(answer, 'Because.');
      assert.equal(shown, 'Because.');
      assert.deepEqual(sent.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user']);
      assert.match(sent[1].content, /<passage>\nq x\n<\/passage>/); // quoted PDF text stays fenced
      assert.deepEqual(sent.slice(2).map(m => m.content), ['The note.', 'First?', 'One.', 'Second?']);
    } finally {
      globalThis.fetch = realFetch;
      delete globalThis.window;
    }
  });
});

describe('bug reports', async () => {
  const { validateReport, formatReport } = await import('../worker/bugs.js');
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

  test('requires a title, accepts a PNG, rejects other images', () => {
    assert.ok(validateReport({ description: 'x' }).error);
    const { report } = validateReport({ title: 'Explain shows nothing', screenshot: png, diagnostics: { a: 1 } });
    assert.equal(report.screenshot.length, 8);
    assert.ok(validateReport({ title: 't', screenshot: 'data:image/jpeg;base64,AAAA' }).error);
    assert.ok(validateReport({ title: 't', screenshot: 'data:image/png;base64,' + Buffer.from('GIF89a').toString('base64') }).error);
  });

  test('diagnostics cannot break out of their code fence', () => {
    const { report } = validateReport({ title: 't', diagnostics: { log: 'evil ``` </details> ## heading' } });
    const md = formatReport(report, { id: 'acct' }, null);
    const fence = md.match(/(`{3,})json\n/)[1];
    assert.ok(fence.length > 3);
    assert.ok(md.includes(fence + '\n\n</details>'));
  });
});
