-- Scryfall's community role tags (its `oracle_tags` bulk file: "tutor-artifact-equipment",
-- "removal", "ramp"…), read daily with the oracle file (8 Dec 2026; docs/card-rating.md, "The
-- estimate"). The card rating's look-alike estimate reads them: which established cards play
-- most like a card not out yet, or not ranked yet. Replaced whole by each import; public card
-- data, no account.
CREATE TABLE card_tags (
    slug TEXT NOT NULL,
    oracle_id TEXT NOT NULL,
    PRIMARY KEY (slug, oracle_id)
) WITHOUT ROWID;
CREATE INDEX card_tags_oracle ON card_tags (oracle_id);

-- The look-alike estimate on each rating row: what the card's look-alikes and kind rate, on the
-- rating's 0–100 scale, and its closest established cards as JSON
-- ([{"oracle_id", "name", "closeness", "rating"}], closest first, up to three).
ALTER TABLE card_ratings ADD COLUMN estimate REAL;
ALTER TABLE card_ratings ADD COLUMN looks_like TEXT;
