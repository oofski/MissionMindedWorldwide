-- Mission Minded Worldwide — sync server schema (server 1.10.0)
--
-- OPTIONAL. The Worker (cloud/worker.js) makes exactly these tables itself on
-- its first request, and brings a database made by an older version up to date
-- (SCHEMA_STATEMENTS and MIGRATION_STATEMENTS there). This file only puts them
-- in place beforehand:
--   npx wrangler d1 migrations apply mmw --remote
-- Safe on a new, empty database and on one a server 1.5.0 or later has made
-- (it changes nothing there). Do not apply it to a database from an older
-- server (no `seq` column): it stops with an error there and changes nothing,
-- and the Worker brings such a database up to date itself.
--
-- One generic table keyed by the cloud `uid`, so new entity fields never need
-- a migration (they ride inside the JSON `data` column). Last-write-wins is by
-- `updated_at`, and delivery order is the server's own counter, `seq`.

CREATE TABLE IF NOT EXISTS sync_rows (
  uid         TEXT PRIMARY KEY,
  entity      TEXT NOT NULL,
  event_uid   TEXT,
  patient_uid TEXT,
  deleted     INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,         -- device stamp, decides last-write-wins
  data        TEXT NOT NULL,         -- JSON string of the envelope.data
  seq         INTEGER                -- server delivery counter, decides pull order
);

CREATE INDEX IF NOT EXISTS idx_sync_updated ON sync_rows(updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_event   ON sync_rows(event_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_entity  ON sync_rows(entity);
CREATE INDEX IF NOT EXISTS idx_sync_seq     ON sync_rows(seq);

-- The counter. A push moves it on by its n rows and writes them, numbered
-- counter - n + 1 … counter, in one transaction.
CREATE TABLE IF NOT EXISTS sync_seq (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);
INSERT INTO sync_seq (id, v) SELECT 1, IFNULL((SELECT MAX(seq) FROM sync_rows), 0)
  WHERE NOT EXISTS (SELECT 1 FROM sync_seq WHERE id = 1);
