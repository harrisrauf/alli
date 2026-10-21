-- Marks assistant messages the user stopped mid-stream so the UI can show
-- "User interrupted" (below the thinking block when one exists).
ALTER TABLE messages ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0;
