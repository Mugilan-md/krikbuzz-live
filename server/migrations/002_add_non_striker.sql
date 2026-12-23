-- Additive, metadata-only column add (safe on existing databases with thousands of rows)
ALTER TABLE balls ADD COLUMN IF NOT EXISTS non_striker TEXT NULL;
