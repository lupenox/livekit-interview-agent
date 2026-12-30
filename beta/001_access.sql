-- This registry is separate from each user's interview database.
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT UNIQUE NOT NULL,
  invite_until INTEGER NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK(is_admin IN (0, 1)),
  issuer TEXT,
  subject TEXT,
  claimed_at INTEGER,
  revoked_at INTEGER,
  UNIQUE (issuer, subject),
  CHECK ((issuer IS NULL AND subject IS NULL AND claimed_at IS NULL)
      OR (issuer IS NOT NULL AND subject IS NOT NULL AND claimed_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS rooms (
  room TEXT PRIMARY KEY NOT NULL,
  participant TEXT UNIQUE NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  plan_id TEXT,
  run_id TEXT,
  join_until INTEGER NOT NULL,
  claimed_at INTEGER,
  CHECK ((plan_id IS NULL) = (run_id IS NULL))
);

CREATE INDEX IF NOT EXISTS rooms_expiry ON rooms(join_until);

CREATE TABLE IF NOT EXISTS usage (
  member_id TEXT NOT NULL REFERENCES members(id),
  operation TEXT NOT NULL,
  hour INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY(member_id, operation)
);
