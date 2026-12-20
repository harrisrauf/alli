use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;

/// Every migration that has ever shipped, in order. Timestamp-prefixed files,
/// compiled in via `include_str!` so the binary stays self-contained.
/// Never renumber or edit an applied migration.
pub const MIGRATIONS: &[(&str, &str)] = &[
    (
        "20261004120000_initial",
        include_str!("migrations/20261004120000_initial.sql"),
    ),
    (
        "20261004150000_sessions",
        include_str!("migrations/20261004150000_sessions.sql"),
    ),
    (
        "20261004150001_profile_skills",
        include_str!("migrations/20261004150001_profile_skills.sql"),
    ),
    (
        "20261005120000_message_reasoning",
        include_str!("migrations/20261005120000_message_reasoning.sql"),
    ),
    (
        "20261006120000_message_interrupted",
        include_str!("migrations/20261006120000_message_interrupted.sql"),
    ),
    (
        "20261006150000_compactions",
        include_str!("migrations/20261006150000_compactions.sql"),
    ),
    (
        "20261121000000_message_sources",
        include_str!("migrations/20261121000000_message_sources.sql"),
    ),
    (
        "20261123000000_fts_explicit_update",
        include_str!("migrations/20261123000000_fts_explicit_update.sql"),
    ),
];

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_message_at: Option<i64>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub created_at: i64,
    pub kind: String,
    pub source: String,
    /// The model's streamed reasoning ("thinking"); empty for user messages.
    pub reasoning: String,
    /// True when the user stopped this assistant reply mid-stream.
    pub interrupted: bool,
    /// Search markers carry the pages the turn read (JSON in the DB column).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<crate::search::SourceView>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SearchHit {
    pub message_id: String,
    pub session_id: String,
    pub session_title: String,
    pub snippet: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Compaction {
    pub id: String,
    pub session_id: String,
    pub summary: String,
    pub from_message_id: Option<String>,
    pub to_message_id: Option<String>,
    pub created_at: i64,
}

/// An instructions-only skill row (R25). `source` is "builtin", "paste",
/// "folder", or "url"; built-ins can be disabled but never deleted.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub body: String,
    pub enabled: bool,
    pub source: String,
    pub installed_at: i64,
}

pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    pub fn open_in_memory() -> rusqlite::Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        // WAL + NORMAL is the standard durable-but-fast pairing; temp tables in
        // memory because nothing here needs them on disk.
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn migrate(&self) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version    TEXT PRIMARY KEY,
                applied_at INTEGER NOT NULL
             );",
        )?;

        for (version, sql) in MIGRATIONS {
            let applied: Option<String> = conn
                .query_row(
                    "SELECT version FROM schema_migrations WHERE version = ?1",
                    [version],
                    |row| row.get(0),
                )
                .optional()?;

            if applied.is_none() {
                let tx = conn.unchecked_transaction()?;
                tx.execute_batch(sql)?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
                    params![version, now_ms()],
                )?;
                tx.commit()?;
            }
        }

        Ok(())
    }

    // --- settings ---------------------------------------------------------

    pub fn get_setting(&self, key: &str) -> rusqlite::Result<Option<String>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()
    }

    /// The whole settings table in one read, for the startup batch. One IPC
    /// round trip instead of one per key.
    pub fn all_settings(&self) -> rusqlite::Result<std::collections::BTreeMap<String, String>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect()
    }

    pub fn set_setting(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn delete_setting(&self, key: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute("DELETE FROM settings WHERE key = ?1", [key])?;
        Ok(())
    }

    // --- sessions ---------------------------------------------------------

    fn session_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Session> {
        Ok(Session {
            id: row.get(0)?,
            title: row.get(1)?,
            created_at: row.get(2)?,
            updated_at: row.get(3)?,
            last_message_at: row.get(4)?,
            provider_id: row.get(5)?,
            model_id: row.get(6)?,
        })
    }

    pub fn create_session(
        &self,
        id: &str,
        title: &str,
        provider_id: Option<&str>,
        model_id: Option<&str>,
    ) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let now = now_ms();
        conn.execute(
            "INSERT INTO sessions (id, title, created_at, updated_at, provider_id, model_id)
             VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
            params![id, title, now, provider_id, model_id],
        )?;
        Ok(())
    }

    /// Sessions that have at least one message, plus the current session even
    /// while it is still empty (it is the chat on screen, not history yet).
    /// An abandoned empty chat drops out as soon as it stops being current.
    pub fn list_sessions(&self, keep: Option<&str>) -> rusqlite::Result<Vec<Session>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, title, created_at, updated_at, last_message_at, provider_id, model_id
             FROM sessions
             WHERE EXISTS (SELECT 1 FROM messages WHERE messages.session_id = sessions.id)
                OR sessions.id = ?1
             ORDER BY COALESCE(last_message_at, created_at) DESC, rowid DESC",
        )?;
        let rows = stmt.query_map([keep], Self::session_from_row)?;
        rows.collect()
    }

    pub fn get_session(&self, id: &str) -> rusqlite::Result<Option<Session>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.query_row(
            "SELECT id, title, created_at, updated_at, last_message_at, provider_id, model_id
             FROM sessions WHERE id = ?1",
            [id],
            Self::session_from_row,
        )
        .optional()
    }

    pub fn rename_session(&self, id: &str, title: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE sessions SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, title, now_ms()],
        )?;
        Ok(())
    }

    pub fn delete_session(&self, id: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute("DELETE FROM sessions WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn touch_session(&self, id: &str, at: i64) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE sessions SET last_message_at = ?2, updated_at = ?2 WHERE id = ?1",
            params![id, at],
        )?;
        Ok(())
    }

    pub fn set_session_model(
        &self,
        id: &str,
        provider_id: &str,
        model_id: &str,
    ) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE sessions SET provider_id = ?2, model_id = ?3, updated_at = ?4 WHERE id = ?1",
            params![id, provider_id, model_id, now_ms()],
        )?;
        Ok(())
    }

    // --- skills (R25) -----------------------------------------------------

    fn skill_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Skill> {
        Ok(Skill {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            body: row.get(3)?,
            enabled: row.get::<_, i64>(4)? != 0,
            source: row.get(5)?,
            installed_at: row.get(6)?,
        })
    }

    pub fn list_skills(&self) -> rusqlite::Result<Vec<Skill>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, name, description, body, enabled, source, installed_at
             FROM skills ORDER BY installed_at ASC, name ASC",
        )?;
        let rows = stmt.query_map([], Self::skill_from_row)?;
        rows.collect()
    }

    pub fn get_skill(&self, id: &str) -> rusqlite::Result<Option<Skill>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.query_row(
            "SELECT id, name, description, body, enabled, source, installed_at
             FROM skills WHERE id = ?1",
            [id],
            Self::skill_from_row,
        )
        .optional()
    }

    pub fn insert_skill(&self, skill: &Skill) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "INSERT INTO skills (id, name, description, body, enabled, source, installed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                skill.id,
                skill.name,
                skill.description,
                skill.body,
                skill.enabled as i64,
                skill.source,
                skill.installed_at
            ],
        )?;
        Ok(())
    }

    /// Seeds a built-in without touching an existing row (enable/disable state
    /// and any user edits survive restarts).
    pub fn seed_skill(&self, skill: &Skill) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "INSERT OR IGNORE INTO skills (id, name, description, body, enabled, source, installed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                skill.id,
                skill.name,
                skill.description,
                skill.body,
                skill.enabled as i64,
                skill.source,
                skill.installed_at
            ],
        )?;
        Ok(())
    }

    pub fn set_skill_enabled(&self, id: &str, enabled: bool) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE skills SET enabled = ?2 WHERE id = ?1",
            params![id, enabled as i64],
        )?;
        Ok(())
    }

    pub fn delete_skill(&self, id: &str) -> rusqlite::Result<bool> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let removed = conn.execute("DELETE FROM skills WHERE id = ?1", [id])?;
        Ok(removed > 0)
    }

    /// Enabled skills as (name, description) for the system-prompt catalog.
    pub fn enabled_skill_catalog(&self) -> rusqlite::Result<Vec<(String, String)>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare(
            "SELECT name, description FROM skills WHERE enabled = 1 ORDER BY installed_at ASC, name ASC",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect()
    }

    /// True when a skill with this name already exists (case-insensitive).
    pub fn skill_name_exists(&self, name: &str) -> rusqlite::Result<bool> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM skills WHERE name = ?1 COLLATE NOCASE",
            [name],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    /// Resolves an enabled skill by id or case-insensitive name (the model
    /// emits names; the `/` picker sends ids). Exact id matches win.
    pub fn find_enabled_skill(&self, needle: &str) -> rusqlite::Result<Option<Skill>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.query_row(
            "SELECT id, name, description, body, enabled, source, installed_at
             FROM skills WHERE enabled = 1 AND (id = ?1 OR name = ?1 COLLATE NOCASE)
             ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END, installed_at ASC, name ASC
             LIMIT 1",
            [needle],
            Self::skill_from_row,
        )
        .optional()
    }

    // --- messages ---------------------------------------------------------

    fn message_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
        let raw_sources: Option<String> = row.get(9)?;
        let sources = raw_sources
            .as_deref()
            .and_then(|json| serde_json::from_str(json).ok());
        Ok(Message {
            id: row.get(0)?,
            session_id: row.get(1)?,
            role: row.get(2)?,
            content: row.get(3)?,
            created_at: row.get(4)?,
            kind: row.get(5)?,
            source: row.get(6)?,
            reasoning: row.get(7)?,
            interrupted: row.get(8)?,
            sources,
        })
    }

    pub fn insert_message(&self, message: &Message) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let sources = message
            .sources
            .as_ref()
            .map(|sources| serde_json::to_string(sources).unwrap_or_default());
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, created_at, kind, source, reasoning, interrupted, sources)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                message.id,
                message.session_id,
                message.role,
                message.content,
                message.created_at,
                message.kind,
                message.source,
                message.reasoning,
                message.interrupted,
                sources
            ],
        )?;
        Ok(())
    }

    /// Marks a stopped assistant reply so the UI can note the interruption.
    pub fn mark_message_interrupted(&self, id: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE messages SET interrupted = 1 WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    /// Updates both the answer text and the reasoning text; callers that only
    /// have one of the two pass through the current value of the other.
    /// Final content update. FTS is reindexed explicitly here (the UPDATE
    /// trigger was dropped so streaming persists do not re-tokenize the whole
    /// growing reply on every tick).
    pub fn update_message(&self, id: &str, content: &str, reasoning: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let previous: Option<(i64, String)> = conn
            .query_row(
                "SELECT rowid, content FROM messages WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let transaction = conn.unchecked_transaction()?;
        transaction.execute(
            "UPDATE messages SET content = ?2, reasoning = ?3 WHERE id = ?1",
            params![id, content, reasoning],
        )?;
        if let Some((rowid, old_content)) = previous {
            transaction.execute(
                "INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', ?1, ?2)",
                params![rowid, old_content],
            )?;
            transaction.execute(
                "INSERT INTO messages_fts(rowid, content) VALUES (?1, ?2)",
                params![rowid, content],
            )?;
        }
        transaction.commit()
    }

    /// Streaming persist: update the row without touching FTS on every tick.
    /// The caller's final `update_message` reindexes once.
    pub fn update_message_streaming(
        &self,
        id: &str,
        content: &str,
        reasoning: &str,
    ) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE messages SET content = ?2, reasoning = ?3 WHERE id = ?1",
            params![id, content, reasoning],
        )?;
        Ok(())
    }

    /// Fills in favicons after the search answer has already started; the
    /// marker was inserted with the fast, icon-free source list.
    pub fn update_message_sources(
        &self,
        id: &str,
        sources: &[crate::search::SourceView],
    ) -> rusqlite::Result<()> {
        let json = serde_json::to_string(sources).unwrap_or_default();
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "UPDATE messages SET sources = ?1 WHERE id = ?2",
            params![json, id],
        )?;
        Ok(())
    }

    pub fn get_message(&self, id: &str) -> rusqlite::Result<Option<Message>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.query_row(
            "SELECT id, session_id, role, content, created_at, kind, source, reasoning, interrupted, sources
             FROM messages WHERE id = ?1",
            [id],
            Self::message_from_row,
        )
        .optional()
    }

    pub fn list_messages(&self, session_id: &str) -> rusqlite::Result<Vec<Message>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, session_id, role, content, created_at, kind, source, reasoning, interrupted, sources
             FROM messages
             WHERE session_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map([session_id], Self::message_from_row)?;
        rows.collect()
    }

    // --- compactions ------------------------------------------------------

    pub fn insert_compaction(&self, compaction: &Compaction) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "INSERT INTO compactions (id, session_id, summary, from_message_id, to_message_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                compaction.id,
                compaction.session_id,
                compaction.summary,
                compaction.from_message_id,
                compaction.to_message_id,
                compaction.created_at
            ],
        )?;
        Ok(())
    }

    pub fn latest_compaction(&self, session_id: &str) -> rusqlite::Result<Option<Compaction>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.query_row(
            "SELECT id, session_id, summary, from_message_id, to_message_id, created_at
             FROM compactions WHERE session_id = ?1
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [session_id],
            |row| {
                Ok(Compaction {
                    id: row.get(0)?,
                    session_id: row.get(1)?,
                    summary: row.get(2)?,
                    from_message_id: row.get(3)?,
                    to_message_id: row.get(4)?,
                    created_at: row.get(5)?,
                })
            },
        )
        .optional()
    }

    /// The newest `limit` messages (oldest-first in the result) plus whether
    /// older ones remain — the paginated chat view (R33). Full history stays in
    /// the DB; only the UI window is bounded.
    pub fn list_messages_page(
        &self,
        session_id: &str,
        limit: usize,
    ) -> rusqlite::Result<(Vec<Message>, bool)> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, session_id, role, content, created_at, kind, source, reasoning, interrupted, sources
             FROM messages
             WHERE session_id = ?1
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?2",
        )?;
        let mut rows = stmt
            .query_map(
                params![session_id, (limit + 1) as i64],
                Self::message_from_row,
            )?
            .collect::<rusqlite::Result<Vec<Message>>>()?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        rows.reverse();
        Ok((rows, has_more))
    }

    /// Deletes the given message and everything after it (edit-and-resubmit).
    pub fn delete_messages_from(&self, session_id: &str, message_id: &str) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "DELETE FROM messages
             WHERE session_id = ?1
               AND rowid >= (SELECT rowid FROM messages WHERE id = ?2 AND session_id = ?1)",
            params![session_id, message_id],
        )?;
        Ok(())
    }

    /// Deletes everything after the given message (edit-and-resubmit keeps the
    /// edited message itself and drops the old exchange).
    pub fn delete_messages_after(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> rusqlite::Result<()> {
        let conn = self.conn.lock().expect("database lock poisoned");
        conn.execute(
            "DELETE FROM messages
             WHERE session_id = ?1
               AND rowid > (SELECT rowid FROM messages WHERE id = ?2 AND session_id = ?1)",
            params![session_id, message_id],
        )?;
        Ok(())
    }

    /// All settings whose key starts with `prefix` (used by the provider index).
    pub fn list_settings_with_prefix(
        &self,
        prefix: &str,
    ) -> rusqlite::Result<Vec<(String, String)>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        let mut stmt = conn.prepare(
            "SELECT key, value FROM settings
             WHERE key LIKE ?1 || '%'
             ORDER BY key",
        )?;
        let rows = stmt.query_map([prefix], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect()
    }

    pub fn search_messages(&self, query: &str, limit: u32) -> rusqlite::Result<Vec<SearchHit>> {
        let conn = self.conn.lock().expect("database lock poisoned");
        // Wrap as an FTS5 phrase so user input can never inject query syntax.
        let phrase = format!("\"{}\"", query.replace('"', "\"\""));
        let mut stmt = conn.prepare(
            "SELECT m.id, m.session_id, s.title,
                    snippet(messages_fts, 0, '[', ']', '…', 12),
                    m.created_at
             FROM messages_fts
             JOIN messages m ON m.rowid = messages_fts.rowid
             JOIN sessions s ON s.id = m.session_id
             WHERE messages_fts MATCH ?1
             ORDER BY rank
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![phrase, limit], |row| {
            Ok(SearchHit {
                message_id: row.get(0)?,
                session_id: row.get(1)?,
                session_title: row.get(2)?,
                snippet: row.get(3)?,
                created_at: row.get(4)?,
            })
        })?;
        rows.collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, session: &str, role: &str, content: &str, at: i64) -> Message {
        Message {
            id: id.into(),
            session_id: session.into(),
            role: role.into(),
            content: content.into(),
            created_at: at,
            kind: "normal".into(),
            source: "text".into(),
            reasoning: String::new(),
            interrupted: false,
            sources: None,
        }
    }

    #[test]
    fn settings_round_trip() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();

        db.set_setting("window.pin", "true").unwrap();
        assert_eq!(db.get_setting("window.pin").unwrap(), Some("true".into()));
        assert_eq!(db.get_setting("missing").unwrap(), None);
    }

    #[test]
    fn streaming_updates_index_only_on_finalize() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Search", None, None).unwrap();
        db.insert_message(&message("m", "s", "assistant", "draft one", 1))
            .unwrap();
        assert_eq!(db.search_messages("draft", 10).unwrap().len(), 1);

        db.update_message_streaming("m", "draft two", "").unwrap();
        assert!(db.search_messages("two", 10).unwrap().is_empty());

        db.update_message("m", "final text", "").unwrap();
        assert_eq!(db.search_messages("final", 10).unwrap().len(), 1);
        assert!(db.search_messages("draft", 10).unwrap().is_empty());
    }

    #[test]
    fn search_marker_sources_can_be_filled_after_insert() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Search", None, None).unwrap();
        let mut marker = message("m", "s", "system", "lahore weather", 10);
        marker.kind = "search_marker".into();
        marker.source = "marker".into();
        db.insert_message(&marker).unwrap();

        let sources = vec![crate::search::SourceView {
            title: "Weather".into(),
            url: "https://weatherapi.com/".into(),
            host: "weatherapi.com".into(),
            favicon: Some("data:image/png;base64,AAAA".into()),
        }];
        db.update_message_sources("m", &sources).unwrap();
        assert_eq!(db.get_message("m").unwrap().unwrap().sources, Some(sources));
    }

    #[test]
    fn search_marker_sources_round_trip_as_json() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Search", None, None).unwrap();
        let sources = vec![crate::search::SourceView {
            title: "Example".into(),
            url: "https://example.com/a".into(),
            host: "example.com".into(),
            favicon: Some("data:image/png;base64,AAAA".into()),
        }];
        let mut marker = message("m", "s", "system", "rust async runtime", 10);
        marker.kind = "search_marker".into();
        marker.source = "marker".into();
        marker.sources = Some(sources.clone());
        db.insert_message(&marker).unwrap();

        let loaded = db.get_message("m").unwrap().expect("marker");
        assert_eq!(loaded.sources, Some(sources));
        let listed = db.list_messages("s").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].sources, marker.sources);
    }

    #[test]
    fn set_setting_upserts() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();

        db.set_setting("k", "1").unwrap();
        db.set_setting("k", "2").unwrap();

        assert_eq!(db.get_setting("k").unwrap(), Some("2".into()));

        db.delete_setting("k").unwrap();
        assert_eq!(db.get_setting("k").unwrap(), None);
    }

    #[test]
    fn message_lookup_by_id() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        db.insert_message(&message("m1", "s", "user", "hello", 100))
            .unwrap();

        assert_eq!(
            db.get_message("m1").unwrap().unwrap().content,
            "hello".to_string()
        );
        assert!(db.get_message("nope").unwrap().is_none());
    }

    #[test]
    fn migrate_is_idempotent() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.set_setting("k", "1").unwrap();
        db.migrate().unwrap();

        assert_eq!(db.get_setting("k").unwrap(), Some("1".into()));
    }

    #[test]
    fn sessions_list_shows_only_sessions_with_messages() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();

        db.create_session("a", "First", Some("cmd"), Some("m1"))
            .unwrap();
        db.create_session("b", "Second", None, None).unwrap();
        db.create_session("empty", "New chat", None, None).unwrap();
        let later = now_ms() + 60_000;
        db.touch_session("a", later).unwrap();

        // An eagerly created empty chat is not history...
        assert!(db.list_sessions(None).unwrap().is_empty());
        // ...unless it is the current one (the chat on screen).
        let with_current = db.list_sessions(Some("empty")).unwrap();
        assert_eq!(with_current.len(), 1);
        assert_eq!(with_current[0].id, "empty");

        db.insert_message(&message("m1", "a", "user", "hello", 100))
            .unwrap();
        let sessions = db.list_sessions(None).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "a");
        assert_eq!(sessions[0].last_message_at, Some(later));

        db.insert_message(&message("m2", "b", "user", "hi", 200))
            .unwrap();
        let sessions = db.list_sessions(None).unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].id, "a"); // the later touch still wins
        assert_eq!(sessions[1].id, "b");
    }

    #[test]
    fn session_rename_and_model_switch() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("a", "First", None, None).unwrap();

        db.rename_session("a", "Renamed").unwrap();
        db.set_session_model("a", "cmd", "deepseek-v4").unwrap();

        let session = db.get_session("a").unwrap().unwrap();
        assert_eq!(session.title, "Renamed");
        assert_eq!(session.provider_id.as_deref(), Some("cmd"));
        assert_eq!(session.model_id.as_deref(), Some("deepseek-v4"));
    }

    #[test]
    fn skills_round_trip_seed_and_delete() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();

        let skill = Skill {
            id: "s1".into(),
            name: "Summarize".into(),
            description: "Condense.".into(),
            body: "Do it.".into(),
            enabled: true,
            source: "paste".into(),
            installed_at: 100,
        };
        db.insert_skill(&skill).unwrap();

        let seeded = Skill {
            id: "builtin-x".into(),
            name: "Builtin".into(),
            description: "d".into(),
            body: "b".into(),
            enabled: true,
            source: "builtin".into(),
            installed_at: 0,
        };
        db.seed_skill(&seeded).unwrap();
        // Seeding is idempotent and never overwrites user state.
        db.set_skill_enabled("builtin-x", false).unwrap();
        db.seed_skill(&seeded).unwrap();

        let listed = db.list_skills().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, "builtin-x"); // installed_at 0 sorts first
        assert!(!listed[0].enabled);

        // The catalog carries only enabled skills.
        assert_eq!(
            db.enabled_skill_catalog().unwrap(),
            vec![("Summarize".to_string(), "Condense.".to_string())]
        );

        // Resolution is case-insensitive by name and skips disabled skills.
        assert_eq!(
            db.find_enabled_skill("summarize").unwrap().map(|s| s.id),
            Some("s1".to_string())
        );
        assert!(db.find_enabled_skill("builtin").unwrap().is_none());
        assert!(db.find_enabled_skill("missing").unwrap().is_none());

        // Names are guarded case-insensitively at the command layer.
        assert!(db.skill_name_exists("summarize").unwrap());
        assert!(db.skill_name_exists("BUILTIN").unwrap());
        assert!(!db.skill_name_exists("nope").unwrap());

        assert!(db.delete_skill("s1").unwrap());
        assert!(!db.delete_skill("s1").unwrap());
        assert!(db.get_skill("s1").unwrap().is_none());
    }

    #[test]
    fn messages_round_trip_in_chronological_order() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();

        db.insert_message(&message("m3", "s", "user", "third", 300))
            .unwrap();
        db.insert_message(&message("m1", "s", "user", "first", 100))
            .unwrap();
        db.insert_message(&message("m2", "s", "assistant", "second", 200))
            .unwrap();

        let messages = db.list_messages("s").unwrap();
        let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();

        assert_eq!(ids, vec!["m1", "m2", "m3"]);
    }

    #[test]
    fn message_update_keeps_search_index_fresh() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        db.insert_message(&message(
            "m1",
            "s",
            "assistant",
            "the pleasure principle",
            100,
        ))
        .unwrap();

        db.update_message("m1", "the reality principle", "")
            .unwrap();

        assert!(db.search_messages("pleasure", 10).unwrap().is_empty());
        assert_eq!(db.search_messages("reality", 10).unwrap().len(), 1);
    }

    #[test]
    fn message_reasoning_round_trips() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        db.insert_message(&message("m1", "s", "assistant", "", 100))
            .unwrap();

        db.update_message("m1", "the answer", "the thinking")
            .unwrap();

        let stored = db.get_message("m1").unwrap().unwrap();
        assert_eq!(stored.content, "the answer");
        assert_eq!(stored.reasoning, "the thinking");
        let listed = db.list_messages("s").unwrap();
        assert_eq!(listed[0].reasoning, "the thinking");
    }

    #[test]
    fn message_pages_are_newest_first_windows() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        for index in 0..5 {
            db.insert_message(&Message {
                id: format!("m{index}"),
                session_id: "s".into(),
                role: if index % 2 == 0 { "user" } else { "assistant" }.into(),
                content: format!("message {index}"),
                created_at: 1000 + index,
                kind: "normal".into(),
                source: "text".into(),
                reasoning: String::new(),
                interrupted: false,
                sources: None,
            })
            .unwrap();
        }

        let (page, has_more) = db.list_messages_page("s", 2).unwrap();
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].id, "m3");
        assert_eq!(page[1].id, "m4");
        assert!(has_more);

        let (all, has_more) = db.list_messages_page("s", 5).unwrap();
        assert_eq!(all.len(), 5);
        assert_eq!(all[0].id, "m0");
        assert!(!has_more);

        let (more, has_more) = db.list_messages_page("s", 9).unwrap();
        assert_eq!(more.len(), 5);
        assert!(!has_more);
    }

    #[test]
    fn file_databases_use_fast_durable_pragmas() {
        let dir = std::env::temp_dir().join(format!("alli-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("alli.db");
        let db = Database::open(&path).unwrap();
        db.migrate().unwrap();

        {
            let conn = db.conn.lock().expect("database lock poisoned");
            let journal: String = conn
                .query_row("PRAGMA journal_mode", [], |row| row.get(0))
                .unwrap();
            assert_eq!(journal, "wal");
            let synchronous: i64 = conn
                .query_row("PRAGMA synchronous", [], |row| row.get(0))
                .unwrap();
            assert_eq!(synchronous, 1); // NORMAL
            let temp_store: i64 = conn
                .query_row("PRAGMA temp_store", [], |row| row.get(0))
                .unwrap();
            assert_eq!(temp_store, 2); // MEMORY
        }

        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compactions_round_trip_and_latest_wins() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        db.insert_compaction(&Compaction {
            id: "c1".into(),
            session_id: "s".into(),
            summary: "first".into(),
            from_message_id: Some("m2".into()),
            to_message_id: Some("m5".into()),
            created_at: 100,
        })
        .unwrap();
        db.insert_compaction(&Compaction {
            id: "c2".into(),
            session_id: "s".into(),
            summary: "second".into(),
            from_message_id: None,
            to_message_id: None,
            created_at: 200,
        })
        .unwrap();

        let latest = db.latest_compaction("s").unwrap().unwrap();
        assert_eq!(latest.id, "c2");
        assert_eq!(latest.summary, "second");
        assert_eq!(db.latest_compaction("other").unwrap(), None);
    }

    #[test]
    fn interrupted_replies_round_trip() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        db.insert_message(&message("m1", "s", "assistant", "half an ans", 100))
            .unwrap();

        db.mark_message_interrupted("m1").unwrap();

        let stored = db.get_message("m1").unwrap().unwrap();
        assert!(stored.interrupted);
        let listed = db.list_messages("s").unwrap();
        assert!(listed[0].interrupted);
    }

    #[test]
    fn delete_messages_from_removes_the_tail() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        for (id, at) in [("m1", 100), ("m2", 200), ("m3", 300), ("m4", 400)] {
            db.insert_message(&message(id, "s", "user", id, at))
                .unwrap();
        }

        db.delete_messages_from("s", "m2").unwrap();

        let remaining: Vec<String> = db
            .list_messages("s")
            .unwrap()
            .into_iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(remaining, vec!["m1"]);
    }

    #[test]
    fn deleting_a_session_cascades_its_messages() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        db.insert_message(&message("m1", "s", "user", "hello", 100))
            .unwrap();

        db.delete_session("s").unwrap();

        assert!(db.list_messages("s").unwrap().is_empty());
        assert!(db.list_sessions(None).unwrap().is_empty());
    }

    #[test]
    fn settings_list_with_prefix() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.set_setting("provider.a.label", "Alpha").unwrap();
        db.set_setting("provider.b.label", "Beta").unwrap();
        db.set_setting("other.key", "x").unwrap();

        let found = db.list_settings_with_prefix("provider.").unwrap();

        assert_eq!(
            found,
            vec![
                ("provider.a.label".to_string(), "Alpha".to_string()),
                ("provider.b.label".to_string(), "Beta".to_string())
            ]
        );
    }

    #[test]
    fn delete_messages_after_keeps_the_edited_message() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Chat", None, None).unwrap();
        for (id, at) in [("m1", 100), ("m2", 200), ("m3", 300), ("m4", 400)] {
            db.insert_message(&message(id, "s", "user", id, at))
                .unwrap();
        }

        db.delete_messages_after("s", "m2").unwrap();

        let remaining: Vec<String> = db
            .list_messages("s")
            .unwrap()
            .into_iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(remaining, vec!["m1", "m2"]);
    }

    #[test]
    fn search_reports_session_title_and_snippet() {
        let db = Database::open_in_memory().unwrap();
        db.migrate().unwrap();
        db.create_session("s", "Psychology reading", None, None)
            .unwrap();
        db.insert_message(&message(
            "m1",
            "s",
            "user",
            "what is the pleasure principle exactly?",
            100,
        ))
        .unwrap();

        let hits = db.search_messages("pleasure", 10).unwrap();

        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_title, "Psychology reading");
        assert!(hits[0].snippet.contains("pleasure"));
    }
}
