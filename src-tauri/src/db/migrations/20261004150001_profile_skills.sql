CREATE TABLE IF NOT EXISTS profile (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    free_text  TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO profile (id, free_text, updated_at) VALUES (1, '', 0);

CREATE TABLE IF NOT EXISTS facts (
    id                TEXT PRIMARY KEY,
    text              TEXT NOT NULL,
    source_session_id TEXT,
    created_at        INTEGER NOT NULL,
    pinned            INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS skills (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL,
    body         TEXT NOT NULL,
    enabled      INTEGER NOT NULL DEFAULT 1,
    source       TEXT NOT NULL,
    installed_at INTEGER NOT NULL
);
