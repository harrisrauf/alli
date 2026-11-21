-- Search activity rows carry their sources (JSON array: title, url, host,
-- favicon data URL) so a reload renders the same expandable card. NULL for
-- every other message kind.
ALTER TABLE messages ADD COLUMN sources TEXT;
