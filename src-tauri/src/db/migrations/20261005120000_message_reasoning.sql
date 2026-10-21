-- Persist the model's reasoning ("thinking") per assistant message.
-- Empty for user messages and models that do not emit reasoning.
ALTER TABLE messages ADD COLUMN reasoning TEXT NOT NULL DEFAULT '';
