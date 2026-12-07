-- Print projects: proxy sheets printed at home (Bryan, 6 Dec 2026: "a tool that's like Proxxied
-- but uses the high-quality cards from MPC ... The data will be attached to your user account
-- but it can be publicly available too").
--
-- A project is a list of cards, the picture chosen for each face, a card back and the sheet's
-- layout (`doc`, JSON as packages/core/src/print/types.ts writes it, checked by print.rs). It
-- names its pictures (an MPC Autofill image's Google Drive id, a Scryfall printing's id, or the
-- SHA-256 of an upload that stays in its owner's browser); Yama stores no image. The browser
-- builds the PDF.
--
-- Same three levels as decks and plans: private (only the owner), link (anyone with
-- /print/s/<share_token>), public (that, and listed on the owner's profile). A token is made the
-- first time a project is shared; a new one (reset link) ends every old link. `version` goes up
-- by one with each save, so a save from a stale copy (another tab, another device) is refused
-- instead of overwriting newer work.
CREATE TABLE print_projects (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL REFERENCES users(id),
    name         TEXT NOT NULL,
    doc          TEXT NOT NULL,
    copies       INTEGER NOT NULL DEFAULT 0,      -- cards it prints, for the list
    version      INTEGER NOT NULL DEFAULT 1,
    visibility   TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'link', 'public')),
    share_token  TEXT,
    deck_id      TEXT,                            -- the deck it was made from, if any (a deck may go; no key)
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE INDEX print_projects_owner ON print_projects (owner_id, updated_at);
CREATE UNIQUE INDEX print_projects_share_token ON print_projects (share_token) WHERE share_token IS NOT NULL;

-- The layout a new project starts with ("Save as my defaults"): settings JSON, or NULL for Yama's.
ALTER TABLE users ADD COLUMN print_defaults TEXT;
