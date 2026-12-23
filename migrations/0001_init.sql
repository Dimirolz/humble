-- humble serverless: raw log, blobs (chunked), manifest, daily salts.
-- The raw log keeps INTEGER PRIMARY KEY (rowid) only: one row written per event, no index writes.
CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY, site TEXT NOT NULL, day INTEGER NOT NULL, data BLOB NOT NULL);
-- Immutable blobs in chunks (D1 rows are at most 2 MB); WITHOUT ROWID so the key is the only index.
CREATE TABLE IF NOT EXISTS blobs (key TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, idx)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS manifest (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, salt BLOB NOT NULL);
