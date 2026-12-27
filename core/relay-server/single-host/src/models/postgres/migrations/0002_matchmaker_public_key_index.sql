-- Post-quantum machine keys (ed25519-mldsa44:..., 2704 characters) are too
-- big for a btree index on the key itself - Postgres caps an index row at
-- 2704 bytes and hex doesn't compress. Uniqueness moves to the key's SHA-256,
-- and lookups by key use a hash index, which only stores the key's hash.
ALTER TABLE matchmakers DROP CONSTRAINT IF EXISTS matchmakers_public_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS matchmakers_public_key_sha256
  ON matchmakers (sha256(public_key::bytea));
CREATE INDEX IF NOT EXISTS matchmakers_public_key_lookup
  ON matchmakers USING hash (public_key);
