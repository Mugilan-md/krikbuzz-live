-- Additive column to persist actual runs conceded in the predicted over once scored
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS actual_runs INTEGER NULL;
