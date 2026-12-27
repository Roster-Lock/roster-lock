CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS matchmakers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at TEXT NOT NULL
);

-- Post-quantum machine keys (ed25519-mldsa44:..., 2704 characters) are too
-- big for a btree index on the key itself - Postgres caps an index row at
-- 2704 bytes and hex doesn't compress. Uniqueness is on the key's SHA-256,
-- and lookups by key use a hash index, which only stores the key's hash.
CREATE UNIQUE INDEX IF NOT EXISTS matchmakers_public_key_sha256
  ON matchmakers (sha256(public_key::bytea));
CREATE INDEX IF NOT EXISTS matchmakers_public_key_lookup
  ON matchmakers USING hash (public_key);

CREATE TABLE IF NOT EXISTS room_stats (
  room_id TEXT PRIMARY KEY,
  matchmaker_id TEXT NOT NULL REFERENCES matchmakers(id),
  full_config_hash TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  roster_hash TEXT NOT NULL,
  machine_ids TEXT[] NOT NULL,
  machine_count INTEGER NOT NULL,
  -- The delegated game coordinator's webhook URLs - coordinators aren't
  -- registered with the relay, the room's matchmaker names one in its
  -- create-room call. Stats only; never the webhook secret.
  coordinator_success_url TEXT,
  coordinator_failure_url TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  failed_reason TEXT,
  failed_machine TEXT,
  message_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS room_stats_matchmaker_id_idx ON room_stats (matchmaker_id);
