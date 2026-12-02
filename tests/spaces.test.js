import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  SpaceError,
  MAX_MEMBERS,
  createSpace,
  listSpaces,
  getSpace,
  renameSpace,
  deleteSpace,
  removeMember,
  createInvite,
  revokeInvite,
  previewInvite,
  joinByInvite,
  normalizeInviteCode,
  partitionPosts,
  pushPosts,
  pullPosts,
  removePost,
  shelfFileHolders,
} from '../worker/spaces.js';

const DOC = 'a'.repeat(64);
const DOC2 = 'b'.repeat(64);

// D1 over node:sqlite, with the real migrations (as in vault.test.js).
function fakeD1(accounts = ['ann', 'bob', 'cat']) {
  const db = new DatabaseSync(':memory:');
  for (const f of ['0002_passkeys.sql', '0003_vault.sql', '0004_spaces.sql']) {
    db.exec(readFileSync(new URL('../worker/migrations/' + f, import.meta.url), 'utf8'));
  }
  for (const id of accounts) {
    db.prepare('INSERT INTO accounts (id, display_name, created_at, last_login_at) VALUES (?, ?, 0, 0)').run(id, id.toUpperCase());
  }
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

const paper = (id, extra = {}) => ({
  id,
  kind: 'paper',
  updatedAt: 1000,
  deleted: false,
  data: { title: 'Attention is all you need', filename: 'attention.pdf', pages: 15, size: 2_000_000 },
  ...extra,
});

async function rejects(promise, status) {
  await assert.rejects(promise, e => e instanceof SpaceError && e.status === status);
}

// ann owns a space; bob joins with its invite.
async function spaceWithBob(db) {
  const s = await createSpace(db, 'ann', '  Journal   club ');
  const { code } = await createInvite(db, s.id, 'ann');
  await joinByInvite(db, code, 'bob');
  return s;
}

describe('spaces and members', () => {
  test('creating a space makes the creator its owner', async () => {
    const db = fakeD1();
    const s = await createSpace(db, 'ann', '  Journal   club ');
    assert.equal(s.name, 'Journal club');
    assert.deepEqual((await listSpaces(db, 'ann')).map(x => [x.name, x.role, x.memberCount]), [['Journal club', 'owner', 1]]);
    assert.deepEqual(await listSpaces(db, 'bob'), []);
    await rejects(createSpace(db, 'ann', '   '), 400);
  });

  test('a non-member cannot see that a space exists', async () => {
    const db = fakeD1();
    const s = await createSpace(db, 'ann', 'Club');
    await rejects(getSpace(db, s.id, 'bob'), 404);
    await rejects(getSpace(db, 'not a valid id!', 'bob'), 404);
    await rejects(pullPosts(db, s.id, 0).then(() => getSpace(db, s.id, 'cat')), 404);
  });

  test('an invite lets people join once; only the owner sees and manages it', async () => {
    const db = fakeD1();
    const s = await createSpace(db, 'ann', 'Club');
    const invite = await createInvite(db, s.id, 'ann');
    assert.match(invite.code, /^[A-Z2-9]{8}$/);

    const preview = await previewInvite(db, invite.code.slice(0, 4).toLowerCase() + '-' + invite.code.slice(4), 'bob');
    assert.deepEqual(preview, { spaceId: s.id, name: 'Club', ownerName: 'ANN', memberCount: 1, isMember: false });

    assert.deepEqual(await joinByInvite(db, invite.code, 'bob'), { spaceId: s.id, joined: true });
    assert.deepEqual(await joinByInvite(db, invite.code, 'bob'), { spaceId: s.id, joined: false });
    const view = await getSpace(db, s.id, 'bob');
    assert.equal(view.role, 'member');
    assert.equal(view.invite, null, 'members do not see the invite');
    assert.deepEqual(view.members.map(m => [m.displayName, m.role]), [['ANN', 'owner'], ['BOB', 'member']]);
    assert.equal((await getSpace(db, s.id, 'ann')).invite.code, invite.code);

    await rejects(createInvite(db, s.id, 'bob'), 403);
    await rejects(renameSpace(db, s.id, 'bob', 'Mine'), 403);
    await rejects(deleteSpace(db, s.id, 'bob'), 403);
  });

  test('a new invite replaces the old one, and a revoked or expired one stops working', async () => {
    const db = fakeD1();
    const s = await createSpace(db, 'ann', 'Club');
    const first = await createInvite(db, s.id, 'ann');
    const second = await createInvite(db, s.id, 'ann');
    await rejects(joinByInvite(db, first.code, 'bob'), 404);
    await revokeInvite(db, s.id, 'ann');
    await rejects(joinByInvite(db, second.code, 'bob'), 404);

    const third = await createInvite(db, s.id, 'ann');
    db.raw.prepare('UPDATE space_invites SET expires_at = 1').run();
    await rejects(previewInvite(db, third.code, 'bob'), 404);
    await rejects(joinByInvite(db, 'nonsense', 'bob'), 404);
    assert.equal(normalizeInviteCode('abcd-efgh'), 'ABCDEFGH');
    assert.equal(normalizeInviteCode('abc'), null);
  });

  test('a space is capped at MAX_MEMBERS', async () => {
    const ids = Array.from({ length: MAX_MEMBERS + 1 }, (_, i) => 'u' + i);
    const db = fakeD1(ids);
    const s = await createSpace(db, 'u0', 'Big');
    const { code } = await createInvite(db, s.id, 'u0');
    for (const id of ids.slice(1, MAX_MEMBERS)) await joinByInvite(db, code, id);
    await rejects(joinByInvite(db, code, ids[MAX_MEMBERS]), 409);
  });

  test('leaving takes your shelf papers with you; the owner removes others but cannot leave', async () => {
    const db = fakeD1();
    const s = await spaceWithBob(db);
    await pushPosts(db, s.id, 'bob', [paper(DOC)]);
    await pushPosts(db, s.id, 'ann', [paper(DOC2)]);
    await rejects(removeMember(db, s.id, 'ann', 'ann'), 409);
    await rejects(removeMember(db, s.id, 'bob', 'ann'), 403);

    await removeMember(db, s.id, 'bob', 'bob');
    await rejects(getSpace(db, s.id, 'bob'), 404);
    assert.deepEqual((await pullPosts(db, s.id, 0)).posts.map(p => p.id), [DOC2]);
    assert.equal(await shelfFileHolders(db, s.id, DOC), null);

    const { code } = await createInvite(db, s.id, 'ann');
    await joinByInvite(db, code, 'cat');
    await removeMember(db, s.id, 'ann', 'cat');
    assert.deepEqual((await getSpace(db, s.id, 'ann')).members.map(m => m.id), ['ann']);
  });

  test('deleting a space removes its members, invite and shelf', async () => {
    const db = fakeD1();
    const s = await spaceWithBob(db);
    await pushPosts(db, s.id, 'bob', [paper(DOC)]);
    await deleteSpace(db, s.id, 'ann');
    for (const t of ['spaces', 'space_members', 'space_invites', 'space_posts']) {
      assert.equal(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
    }
    assert.deepEqual(await listSpaces(db, 'bob'), []);
  });
});

describe('shelf posts', () => {
  test('validation keeps good posts and rejects bad ones by id', () => {
    const { posts, rejected } = partitionPosts([
      paper(DOC),
      paper('not-a-sha'),
      { ...paper(DOC2), kind: 'mark' },
      paper(DOC2, { data: { title: 'x' } }),
      paper(DOC, { updatedAt: 2 }),
      { ...paper(DOC2), deleted: true, data: { anything: 1 } },
    ]);
    assert.deepEqual(posts.map(p => [p.id, p.deleted]), [[DOC, false], [DOC2, true]]);
    assert.deepEqual(posts[1].data, {}, 'tombstones carry no data');
    assert.deepEqual(rejected.map(r => r.id), ['not-a-sha', DOC2, DOC2, DOC]);
  });

  test('members pull shelf papers in seq order, with the sharer named', async () => {
    const db = fakeD1();
    const s = await spaceWithBob(db);
    await pushPosts(db, s.id, 'bob', [paper(DOC, { data: { ...paper(DOC).data, note: 'Read section 3' } })]);
    const first = await pullPosts(db, s.id, 0);
    assert.equal(first.posts.length, 1);
    assert.equal(first.posts[0].authorName, 'BOB');
    assert.equal(first.posts[0].data.note, 'Read section 3');

    await pushPosts(db, s.id, 'ann', [paper(DOC2)]);
    const next = await pullPosts(db, s.id, first.cursor);
    assert.deepEqual(next.posts.map(p => [p.id, p.authorId]), [[DOC2, 'ann']]);
    assert.equal(next.more, false);
  });

  test('the first sharer owns a paper; a second share of it comes back stale', async () => {
    const db = fakeD1();
    const s = await spaceWithBob(db);
    await pushPosts(db, s.id, 'bob', [paper(DOC)]);
    const { stale } = await pushPosts(db, s.id, 'ann', [paper(DOC, { updatedAt: 5000 })]);
    assert.deepEqual(stale.map(p => [p.id, p.authorId]), [[DOC, 'bob']]);

    // The author can take it down with a newer tombstone; an older write loses.
    assert.equal((await pushPosts(db, s.id, 'bob', [paper(DOC, { updatedAt: 500, deleted: true, data: {} })])).stale.length, 1);
    await pushPosts(db, s.id, 'bob', [paper(DOC, { updatedAt: 2000, deleted: true, data: {} })]);
    const all = (await pullPosts(db, s.id, 0)).posts;
    assert.deepEqual(all.map(p => [p.id, p.deleted]), [[DOC, true]]);

    // Once taken down, anyone can put it back, and it is theirs.
    assert.deepEqual((await pushPosts(db, s.id, 'ann', [paper(DOC, { updatedAt: 100 })])).stale, []);
    const back = (await pullPosts(db, s.id, 0)).posts;
    assert.deepEqual(back.map(p => [p.id, p.authorId, p.deleted]), [[DOC, 'ann', false]]);
  });

  test('the owner can take down any paper; a member only their own', async () => {
    const db = fakeD1();
    const s = await spaceWithBob(db);
    await pushPosts(db, s.id, 'ann', [paper(DOC2)]);
    await pushPosts(db, s.id, 'bob', [paper(DOC)]);
    await rejects(removePost(db, s.id, 'bob', DOC2), 403);
    const before = (await pullPosts(db, s.id, 0)).cursor;
    await removePost(db, s.id, 'ann', DOC);
    const after = await pullPosts(db, s.id, before);
    assert.deepEqual(after.posts.map(p => [p.id, p.deleted]), [[DOC, true]]);
    await rejects(removePost(db, s.id, 'ann', 'missing-id'), 404);
  });

  test('a shelf paper is served from the sharer, else a member who added it', async () => {
    const db = fakeD1();
    const s = await spaceWithBob(db);
    assert.equal(await shelfFileHolders(db, s.id, DOC), null, 'not on the shelf');
    await pushPosts(db, s.id, 'bob', [paper(DOC)]);
    db.raw.prepare('INSERT INTO vault_files (account_id, id, size, created_at) VALUES (?, ?, 1, 0)').run('ann', DOC);
    db.raw.prepare('INSERT INTO vault_files (account_id, id, size, created_at) VALUES (?, ?, 1, 0)').run('cat', DOC);
    assert.deepEqual(await shelfFileHolders(db, s.id, DOC), ['bob', 'ann'], 'cat is not a member');
  });
});

describe('reader side (lib/vault/spaces.js)', async () => {
  const { applyPosts, shelfOf, initials, inviteCodeFrom, formatInviteCode, paperPost } = await import('../lib/vault/spaces.js');

  test('a paper post carries only the paper, and the worker accepts it', () => {
    const doc = { id: DOC, kind: 'doc', data: { title: 'Attention', filename: 'a.pdf', pages: 15, size: 10, authors: 'Vaswani et al.', lastPage: 7, tags: ['nlp'], trashedAt: undefined } };
    const post = paperPost(doc, '  Start at section 3 ', 42);
    assert.deepEqual(post, {
      id: DOC, kind: 'paper', updatedAt: 42, deleted: false,
      data: { title: 'Attention', filename: 'a.pdf', pages: 15, size: 10, authors: 'Vaswani et al.', note: 'Start at section 3' },
    });
    assert.equal(paperPost(doc, '   ', 1).data.note, undefined);
    assert.deepEqual(partitionPosts([post]).rejected, []);
    assert.throws(() => paperPost({ ...doc, id: 'note-id' }));
  });

  test('pulled posts replace older copies and the shelf lists live papers newest first', () => {
    const posts = new Map();
    applyPosts(posts, [{ ...paper(DOC), seq: 1 }, { ...paper(DOC2), seq: 2 }]);
    assert.deepEqual(shelfOf(posts).map(p => p.id), [DOC2, DOC]);
    applyPosts(posts, [{ ...paper(DOC2), deleted: true, data: {}, seq: 3 }]);
    applyPosts(posts, [{ ...paper(DOC2), seq: 2 }]); // an older copy arriving late
    assert.deepEqual(shelfOf(posts).map(p => p.id), [DOC]);
  });

  test('initials and invite codes', () => {
    assert.equal(initials('Ada King Lovelace'), 'AL');
    assert.equal(initials('bob'), 'B');
    assert.equal(initials(''), '?');
    assert.equal(inviteCodeFrom('https://why-reader.openrnd.dev/#join=abcd-efgh'), 'ABCDEFGH');
    assert.equal(inviteCodeFrom('ABCD EFGH'), 'ABCDEFGH');
    assert.equal(inviteCodeFrom('#join=abc'), null);
    assert.equal(formatInviteCode('ABCDEFGH'), 'ABCD-EFGH');
  });
});
