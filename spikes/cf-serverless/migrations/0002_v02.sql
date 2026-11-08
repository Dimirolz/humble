-- humble v0.2: LSM manifest. One state row (version CAS + log position + pending work) and one row per
-- (site, day) with that day's segment list. Segment objects live in R2 (or `obj` below without R2).
-- The v0.1 `manifest` and `blobs` tables stay until the one-shot migration has moved their days.
CREATE TABLE IF NOT EXISTS m_state (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, cid TEXT NOT NULL, body TEXT NOT NULL);
-- ver: the state version that wrote the row, so a client can fetch only rows newer than its copy
CREATE TABLE IF NOT EXISTS m_days (site TEXT NOT NULL, day INTEGER NOT NULL, ver INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (site, day)) WITHOUT ROWID;
-- segment objects when R2 is off: 1 MB chunks (D1 rows are at most 2 MB); t = upload ms (GC)
CREATE TABLE IF NOT EXISTS obj (key TEXT NOT NULL, idx INTEGER NOT NULL, t INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, idx)) WITHOUT ROWID;
