-- Archidekt links (server/src/archidekt.rs): a deck sent to its owner's own Archidekt account, so
-- the deck page can hand over an archidekt.com/decks/<id> link to paste into other sites.
--
-- archidekt_accounts holds one account's Archidekt sign-in: the refresh token Archidekt gave when
-- they signed in, encrypted like advisor keys (YAMA_ADVISOR_KEY_SECRET, the Yama user id as
-- associated data). The password itself is never stored. Removed with the account, when they
-- disconnect, or when Archidekt refuses the token. archidekt_uid is Archidekt's id for the account
-- (its username when the sign-in answer gave no id).
CREATE TABLE archidekt_accounts (
    user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    archidekt_user   TEXT NOT NULL,
    archidekt_uid    TEXT NOT NULL,
    ciphertext       BLOB NOT NULL,
    nonce            BLOB NOT NULL,
    created_at       TEXT NOT NULL
);

-- The Archidekt deck each Yama deck was last sent to, so sending again updates that deck and the
-- link stays the same. list_hash is the list as last sent: an unchanged deck returns its link
-- without asking Archidekt. archidekt_uid is the Archidekt account that holds it: an expired
-- sign-in or a disconnect keeps these, so signing in to the same account again keeps every link;
-- signing in to another account drops them. Goes with the deck and with the Yama account.
CREATE TABLE archidekt_decks (
    deck_id          TEXT PRIMARY KEY REFERENCES decks(id) ON DELETE CASCADE,
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    archidekt_uid    TEXT NOT NULL,
    archidekt_id     INTEGER NOT NULL,
    list_hash        TEXT NOT NULL,
    -- The lines Archidekt had no card for at the last send (JSON array of names), said again when
    -- the unchanged link is handed back.
    missing          TEXT NOT NULL DEFAULT '[]',
    sent_at          TEXT NOT NULL
);
