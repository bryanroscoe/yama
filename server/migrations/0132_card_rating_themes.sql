-- The broader tags above each of Scryfall's role tags ("tutor-equipment" is under
-- "tutor-artifact", which is under "tutor"), from the same `oracle_tags` bulk file as `card_tags`
-- (28 Dec 2026; docs/card-rating.md, "How alike two cards are"). Replaced whole by each import;
-- public card data, no account.
CREATE TABLE card_tag_parents (
    slug TEXT NOT NULL,
    parent TEXT NOT NULL,
    PRIMARY KEY (slug, parent)
) WITHOUT ROWID;

-- What a card rates in the decks its theme is for (docs/card-rating.md, "In its theme"): the
-- theme as its role tag ("typal-elf", "synergy-equipment"), and the rating read against how often
-- those decks are played. NULL for a card with no theme, or whose theme doesn't raise it.
ALTER TABLE card_ratings ADD COLUMN theme TEXT;
ALTER TABLE card_ratings ADD COLUMN theme_rating REAL;
