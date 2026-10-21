-- Automatic compaction (SPEC R18): each row records one condensation of a
-- message range. Raw messages are never touched; the recap is also written to
-- a `compaction_marker` message so the UI can surface it inline.
CREATE TABLE IF NOT EXISTS compactions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    from_message_id TEXT,
    to_message_id TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_compactions_session
    ON compactions (session_id, created_at DESC);
