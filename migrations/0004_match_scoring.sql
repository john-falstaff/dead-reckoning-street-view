-- Which scoring rules a match uses (see scoreFor in src/shared/game.ts). A match keeps the rules it was
-- created with, so everyone who plays it is scored the same way. Matches from before this column use rules 1.
ALTER TABLE matches ADD COLUMN scoring INTEGER NOT NULL DEFAULT 1;
