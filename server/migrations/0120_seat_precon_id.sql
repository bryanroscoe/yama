-- Stock precon id played in an in-person game seat, when a player picked a catalog precon
-- (mutually exclusive with deck_version_id). Lets cross-device game resumes show the stock
-- precon's exact power reading without guessing by name.
ALTER TABLE game_seats ADD COLUMN precon_id TEXT;
