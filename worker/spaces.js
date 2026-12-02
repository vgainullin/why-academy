// Shared spaces: small private groups of accounts with a shared paper
// library. Members put papers on the space's shelf and add each other's
// papers to their own libraries. Nothing from a vault is shared unless its
// owner posts it, and everything a member posted goes when they leave.
//
// Posts sync like vault items (worker/vault.js): the author picks the id and
// the edit time, a write wins only if it is newer and by the same author, and
// every accepted write gets the next per-space seq, so a member pulls with
// "seq > cursor". Only current members' posts are served.

import { z } from 'zod';
import { ITEM_ID, FILE_ID } from './vault.js';

export const MAX_SPACES_PER_ACCOUNT = 20;
export const MAX_MEMBERS = 20;
export const MAX_POSTS_PER_PUSH = 200;
export const MAX_PUSH_BYTES = 2 * 1024 * 1024;
export const MAX_PULL_POSTS = 500;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_POST_BYTES = 128 * 1024;

export const SPACE_ID = /^[A-Za-z0-9_-]{6,64}$/;
// Invite codes: 8 characters from 31 (no 0/O, 1/I/L), shown as XXXX-XXXX.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class SpaceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function normalizeInviteCode(raw) {
  const code = typeof raw === 'string' ? raw.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  return code.length === 8 ? code : null;
}

export function cleanSpaceName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  if (!name) throw new SpaceError(400, 'A space needs a name');
  return name;
}

function newSpaceId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'sp' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function newInviteCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
}

// ── Spaces and members ──

async function membershipCount(db, accountId) {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM space_members WHERE account_id = ?').bind(accountId).first();
  return row.n;
}

// The caller's role in a space, or a 404 (a non-member cannot tell whether it exists).
export async function requireMember(db, spaceId, accountId) {
  if (!SPACE_ID.test(spaceId)) throw new SpaceError(404, 'Space not found');
  const row = await db
    .prepare('SELECT role FROM space_members WHERE space_id = ? AND account_id = ?')
    .bind(spaceId, accountId)
    .first();
  if (!row) throw new SpaceError(404, 'Space not found');
  return row.role;
}

export async function requireOwner(db, spaceId, accountId) {
  const role = await requireMember(db, spaceId, accountId);
  if (role !== 'owner') throw new SpaceError(403, 'Only the space owner can do that');
}

export async function createSpace(db, accountId, rawName) {
  const name = cleanSpaceName(rawName);
  if ((await membershipCount(db, accountId)) >= MAX_SPACES_PER_ACCOUNT) {
    throw new SpaceError(409, `You can be in at most ${MAX_SPACES_PER_ACCOUNT} spaces`);
  }
  const id = newSpaceId();
  const now = Date.now();
  await db.batch([
    db.prepare('INSERT INTO spaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)').bind(id, name, accountId, now),
    db.prepare("INSERT INTO space_members (space_id, account_id, role, joined_at) VALUES (?, ?, 'owner', ?)").bind(id, accountId, now),
  ]);
  return { id, name, role: 'owner', memberCount: 1, createdAt: now };
}

export async function listSpaces(db, accountId) {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.name, s.created_at, m.role,
              (SELECT COUNT(*) FROM space_members x WHERE x.space_id = s.id) AS member_count
       FROM space_members m JOIN spaces s ON s.id = m.space_id
       WHERE m.account_id = ? ORDER BY s.created_at`,
    )
    .bind(accountId)
    .all();
  return results.map(r => ({ id: r.id, name: r.name, role: r.role, memberCount: r.member_count, createdAt: r.created_at }));
}

export async function getSpace(db, spaceId, accountId) {
  const role = await requireMember(db, spaceId, accountId);
  const space = await db.prepare('SELECT id, name, owner_id, created_at FROM spaces WHERE id = ?').bind(spaceId).first();
  const { results } = await db
    .prepare(
      `SELECT m.account_id, m.role, m.joined_at, a.display_name
       FROM space_members m JOIN accounts a ON a.id = m.account_id
       WHERE m.space_id = ? ORDER BY m.joined_at`,
    )
    .bind(spaceId)
    .all();
  let invite = null;
  if (role === 'owner') {
    const row = await db
      .prepare('SELECT code, expires_at FROM space_invites WHERE space_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1')
      .bind(spaceId, Date.now())
      .first();
    if (row) invite = { code: row.code, expiresAt: row.expires_at };
  }
  return {
    space: { id: space.id, name: space.name, ownerId: space.owner_id, createdAt: space.created_at },
    role,
    members: results.map(r => ({ id: r.account_id, displayName: r.display_name, role: r.role, joinedAt: r.joined_at })),
    invite,
  };
}

export async function renameSpace(db, spaceId, accountId, rawName) {
  await requireOwner(db, spaceId, accountId);
  const name = cleanSpaceName(rawName);
  await db.prepare('UPDATE spaces SET name = ? WHERE id = ?').bind(name, spaceId).run();
  return { name };
}

// Members, invites and posts go with it (ON DELETE CASCADE); copies of papers
// members added to their own libraries stay theirs.
export async function deleteSpace(db, spaceId, accountId) {
  await requireOwner(db, spaceId, accountId);
  await db.batch([
    db.prepare('DELETE FROM space_posts WHERE space_id = ?').bind(spaceId),
    db.prepare('DELETE FROM space_invites WHERE space_id = ?').bind(spaceId),
    db.prepare('DELETE FROM space_members WHERE space_id = ?').bind(spaceId),
    db.prepare('DELETE FROM spaces WHERE id = ?').bind(spaceId),
  ]);
}

// Leaving, or being removed by the owner. What the member published goes too.
export async function removeMember(db, spaceId, actorId, memberId) {
  const role = await requireMember(db, spaceId, actorId);
  if (actorId !== memberId && role !== 'owner') throw new SpaceError(403, 'Only the space owner can remove members');
  const target = await db
    .prepare('SELECT role FROM space_members WHERE space_id = ? AND account_id = ?')
    .bind(spaceId, memberId)
    .first();
  if (!target) throw new SpaceError(404, 'Not a member');
  if (target.role === 'owner') throw new SpaceError(409, 'The owner cannot leave; delete the space instead');
  await db.batch([
    db.prepare('DELETE FROM space_posts WHERE space_id = ? AND author_id = ?').bind(spaceId, memberId),
    db.prepare('DELETE FROM space_members WHERE space_id = ? AND account_id = ?').bind(spaceId, memberId),
  ]);
}

// ── Invites ──

export async function createInvite(db, spaceId, accountId) {
  await requireOwner(db, spaceId, accountId);
  const code = newInviteCode();
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM space_invites WHERE space_id = ?').bind(spaceId),
    db.prepare('INSERT INTO space_invites (code, space_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(code, spaceId, now, now + INVITE_TTL_MS),
  ]);
  return { code, expiresAt: now + INVITE_TTL_MS };
}

export async function revokeInvite(db, spaceId, accountId) {
  await requireOwner(db, spaceId, accountId);
  await db.prepare('DELETE FROM space_invites WHERE space_id = ?').bind(spaceId).run();
}

async function liveInvite(db, rawCode) {
  const code = normalizeInviteCode(rawCode);
  if (!code) return null;
  return db
    .prepare(
      `SELECT i.space_id, s.name, a.display_name AS owner_name,
              (SELECT COUNT(*) FROM space_members x WHERE x.space_id = s.id) AS member_count
       FROM space_invites i JOIN spaces s ON s.id = i.space_id JOIN accounts a ON a.id = s.owner_id
       WHERE i.code = ? AND i.expires_at > ?`,
    )
    .bind(code, Date.now())
    .first();
}

// What a signed-in invitee sees before joining.
export async function previewInvite(db, rawCode, accountId) {
  const row = await liveInvite(db, rawCode);
  if (!row) throw new SpaceError(404, 'This invite link is not valid or has expired');
  const member = await db
    .prepare('SELECT 1 FROM space_members WHERE space_id = ? AND account_id = ?')
    .bind(row.space_id, accountId)
    .first();
  return { spaceId: row.space_id, name: row.name, ownerName: row.owner_name, memberCount: row.member_count, isMember: !!member };
}

export async function joinByInvite(db, rawCode, accountId) {
  const row = await liveInvite(db, rawCode);
  if (!row) throw new SpaceError(404, 'This invite link is not valid or has expired');
  const already = await db
    .prepare('SELECT 1 FROM space_members WHERE space_id = ? AND account_id = ?')
    .bind(row.space_id, accountId)
    .first();
  if (already) return { spaceId: row.space_id, joined: false };
  if (row.member_count >= MAX_MEMBERS) throw new SpaceError(409, `This space is full (${MAX_MEMBERS} members)`);
  if ((await membershipCount(db, accountId)) >= MAX_SPACES_PER_ACCOUNT) {
    throw new SpaceError(409, `You can be in at most ${MAX_SPACES_PER_ACCOUNT} spaces`);
  }
  await db
    .prepare("INSERT INTO space_members (space_id, account_id, role, joined_at) VALUES (?, ?, 'member', ?) ON CONFLICT DO NOTHING")
    .bind(row.space_id, accountId, Date.now())
    .run();
  return { spaceId: row.space_id, joined: true };
}

// ── Posts ──

// Kinds of post. The first version is a shared paper library; published
// marks and comments on them are meant to come as further kinds.
export const POST_SCHEMAS = {
  // id = the PDF's SHA-256. Enough to show the paper and add it to a library.
  paper: z.looseObject({
    title: z.string().max(500),
    authors: z.string().max(2_000).optional(),
    filename: z.string().max(300),
    pages: z.number().int().min(0).max(100_000),
    size: z.number().int().min(0),
    note: z.string().max(1_000).optional(), // why the sharer thinks it is worth reading
  }),
};
export const POST_KINDS = Object.keys(POST_SCHEMAS);

const Id = z.string().regex(ITEM_ID);

const PostEnvelope = z.strictObject({
  id: Id,
  kind: z.enum(POST_KINDS),
  updatedAt: z.number().int().nonnegative(),
  deleted: z.boolean(),
  data: z.unknown(),
});

export function validatePost(raw) {
  const env = PostEnvelope.safeParse(raw);
  if (!env.success) return { error: env.error.issues[0] };
  const post = env.data;
  if (post.kind === 'paper' && !FILE_ID.test(post.id)) return { error: { message: 'paper id must be the file SHA-256' } };
  if (post.deleted) return { post: { ...post, data: {} } };
  const data = POST_SCHEMAS[post.kind].safeParse(post.data);
  if (!data.success) return { error: data.error.issues[0] };
  if (new TextEncoder().encode(JSON.stringify(data.data)).length > MAX_POST_BYTES) return { error: { message: 'post too large' } };
  return { post: { ...post, data: data.data } };
}

export function partitionPosts(raw) {
  const posts = [];
  const rejected = [];
  const seen = new Set();
  for (const r of raw) {
    const id = r && typeof r.id === 'string' ? r.id : null;
    const { post, error } = validatePost(r);
    if (error) rejected.push({ id, issue: error.message || 'invalid post' });
    else if (seen.has(post.id)) rejected.push({ id: post.id, issue: 'duplicate id in batch' });
    else {
      seen.add(post.id);
      posts.push(post);
    }
  }
  return { posts, rejected };
}

function postDocId(post) {
  return post.kind === 'paper' ? post.id : (post.data && post.data.docId) || null;
}

function rowToPost(row) {
  return {
    id: row.id,
    kind: row.kind,
    authorId: row.author_id,
    authorName: row.display_name,
    docId: row.doc_id,
    updatedAt: row.updated_at,
    deleted: row.deleted === 1,
    data: JSON.parse(row.data),
    seq: row.seq,
  };
}

const POST_COLUMNS = `p.id, p.kind, p.author_id, p.doc_id, p.data, p.updated_at, p.deleted, p.seq, a.display_name`;

// Applies a member's posts. A post is written only when it is new, the
// stored copy is the same author's, of the same kind and older, or the stored
// copy was taken down (anyone may put a removed paper back on the shelf). Returns
// { stale: [stored posts the client should adopt instead] }: someone else's
// post under that id (a paper another member shared first) or a newer copy.
export async function pushPosts(db, spaceId, authorId, posts) {
  if (!posts.length) return { stale: [] };
  const upsert = db.prepare(
    `INSERT INTO space_posts (space_id, id, author_id, kind, doc_id, data, updated_at, deleted, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM space_posts WHERE space_id = ?))
     ON CONFLICT(space_id, id) DO UPDATE SET
       author_id = excluded.author_id, data = excluded.data, updated_at = excluded.updated_at,
       deleted = excluded.deleted, seq = excluded.seq
     WHERE excluded.kind = space_posts.kind AND (
       (excluded.author_id = space_posts.author_id AND excluded.updated_at > space_posts.updated_at)
       OR (space_posts.deleted = 1 AND excluded.deleted = 0))`,
  );
  await db.batch(posts.map(p => upsert.bind(
    spaceId, p.id, authorId, p.kind, postDocId(p), JSON.stringify(p.data), p.updatedAt, p.deleted ? 1 : 0, spaceId,
  )));
  const stale = [];
  for (let i = 0; i < posts.length; i += 90) {
    const chunk = posts.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT ${POST_COLUMNS} FROM space_posts p JOIN accounts a ON a.id = p.author_id
         WHERE p.space_id = ? AND p.id IN (${chunk.map(() => '?').join(',')})`,
      )
      .bind(spaceId, ...chunk.map(p => p.id))
      .all();
    const byId = new Map(results.map(r => [r.id, r]));
    for (const p of chunk) {
      const row = byId.get(p.id);
      if (row && (row.author_id !== authorId || row.kind !== p.kind || row.updated_at !== p.updatedAt)) stale.push(rowToPost(row));
    }
  }
  return { stale };
}

// Posts with seq > since by current members, oldest first.
export async function pullPosts(db, spaceId, since) {
  const { results } = await db
    .prepare(
      `SELECT ${POST_COLUMNS} FROM space_posts p
       JOIN space_members m ON m.space_id = p.space_id AND m.account_id = p.author_id
       JOIN accounts a ON a.id = p.author_id
       WHERE p.space_id = ? AND p.seq > ? ORDER BY p.seq LIMIT ?`,
    )
    .bind(spaceId, since, MAX_PULL_POSTS + 1)
    .all();
  const posts = results.slice(0, MAX_PULL_POSTS).map(rowToPost);
  return { posts, cursor: posts.length ? posts[posts.length - 1].seq : since, more: results.length > MAX_PULL_POSTS };
}

// The owner takes down someone else's post (authors delete their own by pushing a tombstone).
export async function removePost(db, spaceId, actorId, postId) {
  const role = await requireMember(db, spaceId, actorId);
  const row = await db.prepare('SELECT author_id FROM space_posts WHERE space_id = ? AND id = ?').bind(spaceId, postId).first();
  if (!row) throw new SpaceError(404, 'Post not found');
  if (row.author_id !== actorId && role !== 'owner') throw new SpaceError(403, 'Only the author or the space owner can remove this');
  await db
    .prepare(
      `UPDATE space_posts SET deleted = 1, data = '{}', updated_at = MAX(updated_at + 1, ?),
         seq = (SELECT MAX(seq) + 1 FROM space_posts WHERE space_id = ?)
       WHERE space_id = ? AND id = ?`,
    )
    .bind(Date.now(), spaceId, spaceId, postId)
    .run();
}

// Whose stored copy of a shelf paper to serve: the sharer's, else any other
// member who added it to their library (so the shelf keeps working after the
// sharer removes it from theirs). null when it is not on the shelf.
export async function shelfFileHolders(db, spaceId, fileId) {
  const post = await db
    .prepare(
      `SELECT p.author_id FROM space_posts p
       JOIN space_members m ON m.space_id = p.space_id AND m.account_id = p.author_id
       WHERE p.space_id = ? AND p.id = ? AND p.kind = 'paper' AND p.deleted = 0`,
    )
    .bind(spaceId, fileId)
    .first();
  if (!post) return null;
  const { results } = await db
    .prepare(
      `SELECT f.account_id FROM vault_files f
       JOIN space_members m ON m.account_id = f.account_id AND m.space_id = ?
       WHERE f.id = ?`,
    )
    .bind(spaceId, fileId)
    .all();
  const others = results.map(r => r.account_id).filter(a => a !== post.author_id);
  return [post.author_id, ...others];
}
