-- Archidekt links (server/src/archidekt.rs): a deck sent to its owner's own Archidekt account, so
-- the deck page can hand over an archidekt.com/decks/<id> link to paste into other sites.
--
-- archidekt_accounts holds one account's Archidekt sign-in: the refresh token Archidekt gave when
-- they signed in, encrypted like advisor keys (YAMA_ADVISOR_KEY_SECRET, the Yama user id as
-- associated data). The password itself is never stored. Removed with the account, or when they
-- disconnect.
CREATE TABLE archidekt_accounts (
    user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    archidekt_user   TEXT NOT NULL,
    ciphertext       BLOB NOT NULL,
    nonce            BLOB NOT NULL,
    created_at       TEXT NOT NULL
);

-- The Archidekt deck each Yama deck was last sent to, so sending again updates that deck and the
-- link stays the same. list_hash is the list as last sent: an unchanged deck returns its link
-- without asking Archidekt. Owned through the deck (decks.owner_id); goes with it.
CREATE TABLE archidekt_decks (
    deck_id          TEXT PRIMARY KEY REFERENCES decks(id) ON DELETE CASCADE,
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    archidekt_id     INTEGER NOT NULL,
    list_hash        TEXT NOT NULL,
    sent_at          TEXT NOT NULL
);
