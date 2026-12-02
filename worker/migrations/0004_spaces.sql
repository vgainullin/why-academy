-- Shared spaces: small private groups of accounts with a shared paper library.
-- Nothing in a member's vault is shared unless they publish it here.

CREATE TABLE spaces (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

-- role: 'owner' | 'member'. The owner is also a member row.
CREATE TABLE space_members (
  space_id   TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (space_id, account_id)
);
CREATE INDEX space_members_account ON space_members(account_id);

-- At most one live invite per space; making a new one replaces it.
CREATE TABLE space_invites (
  code       TEXT PRIMARY KEY,
  space_id   TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX space_invites_space ON space_invites(space_id);

-- What members post. kind: 'paper' (id = the PDF's SHA-256). Later kinds
-- (published marks, comments) go in the same table.
-- Same sync model as vault_items: last write wins per post by the author's
-- edit time, and every accepted write gets the next per-space seq.
CREATE TABLE space_posts (
  space_id   TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  author_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  doc_id     TEXT,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted    INTEGER NOT NULL DEFAULT 0,
  seq        INTEGER NOT NULL,
  PRIMARY KEY (space_id, id)
);
CREATE INDEX space_posts_seq ON space_posts(space_id, seq);
CREATE INDEX space_posts_author ON space_posts(space_id, author_id);
