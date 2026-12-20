-- Streaming persists used to re-tokenize the whole growing reply through the
-- UPDATE trigger every 20 chunks/500 ms. FTS is now updated explicitly when a
-- message reaches its final content (see Database::update_message); the insert
-- and delete triggers stay.
DROP TRIGGER IF EXISTS messages_au;
