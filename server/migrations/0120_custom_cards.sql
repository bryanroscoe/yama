-- Custom proxy cards: card definitions owned privately by an account, rendered in the browser at
-- print DPI (up to 1200 dpi with bleed). User artwork stays in the owner's browser (IndexedDB by
-- SHA-256) or loads from Scryfall art crops at runtime; this table holds only the card recipes.
CREATE TABLE custom_cards (
    id          TEXT NOT NULL,
    owner_id    TEXT NOT NULL REFERENCES users(id),
    name        TEXT NOT NULL,
    real_name   TEXT,
    oracle_id   TEXT,
    group_name  TEXT NOT NULL DEFAULT '',
    spec        TEXT NOT NULL,
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (owner_id, id)
);

CREATE INDEX custom_cards_owner ON custom_cards(owner_id, updated_at DESC, id);
CREATE INDEX custom_cards_owner_oracle ON custom_cards(owner_id, oracle_id) WHERE oracle_id IS NOT NULL;
