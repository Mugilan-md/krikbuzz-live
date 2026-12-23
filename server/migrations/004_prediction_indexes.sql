-- Additive indexes to keep over-scoring, sweeper, and leaderboard queries fast on 40,000+ rows
CREATE INDEX IF NOT EXISTS balls_match_innings_over_idx ON balls (match_id, innings, over);
CREATE INDEX IF NOT EXISTS predictions_match_innings_over_scored_idx ON predictions (match_id, innings, over, scored);
CREATE INDEX IF NOT EXISTS predictions_match_user_idx ON predictions (match_id, user_id);
