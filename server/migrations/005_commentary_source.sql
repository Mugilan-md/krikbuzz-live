-- Additive nullable column tracking whether commentary came from deterministic template or AI upgrade
ALTER TABLE balls ADD COLUMN IF NOT EXISTS commentary_source TEXT NULL;
