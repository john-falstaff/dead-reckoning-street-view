-- Which pool a match draws from: 'anywhere' (the generated pool) or 'cities' (towns and cities).
ALTER TABLE matches ADD COLUMN pool TEXT NOT NULL DEFAULT 'anywhere';
