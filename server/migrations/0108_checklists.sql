-- Swap and sort checklists (Bryan, 2026-12-04: "we need a way of handling the swaps of cards
-- natively in Yama so I can have my laptop out and be doing it ... some way of showing, say, all
-- the cards that need to come out and maybe where they go ... show them quickly and easily and
-- mark them off as they're done. Mark things you don't want to do. Mark things that are missing").
--
-- A checklist is one sheet of physical card work (a sort, a pull, a swap), written by an
-- assistant (`make_checklist`), the swap sheet or the app. Its steps are the rows the person
-- ticks: one card moving, or a swap (one card out, one in). A mark (done, skipped, missing, and
-- a short note) never moves a card in Yama: an assistant reads the marks (`get_checklist`) and
-- stages `move_cards` for the done ones. Private to the owner; it goes with the account.
CREATE TABLE checklists (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL REFERENCES users(id),
    title        TEXT NOT NULL,
    intro        TEXT NOT NULL DEFAULT '',
    source       TEXT NOT NULL CHECK (source IN ('assistant', 'swap_sheet', 'app')),
    work         TEXT,                           -- where the sheet came from: a file, a commit
    version      INTEGER NOT NULL DEFAULT 1,     -- up by one each time its steps are replaced (printed in the footer)
    op_id        TEXT,                           -- the creating call's id: a retry makes it once
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    archived_at  TEXT,
    UNIQUE (owner_id, op_id),
    UNIQUE (id, owner_id)
);
CREATE INDEX checklists_owner ON checklists (owner_id, updated_at);

CREATE TABLE checklist_steps (
    checklist_id TEXT NOT NULL,
    owner_id     TEXT NOT NULL,
    id           TEXT NOT NULL,                  -- the step's id, unique in its checklist
    uid          TEXT NOT NULL,                  -- this action's own id: new when a replace changes what the step does, so a tick made before can't land on it
    pos          INTEGER NOT NULL,
    section      TEXT NOT NULL DEFAULT '',
    why          TEXT NOT NULL DEFAULT '',
    cards        TEXT NOT NULL,                  -- JSON [card]: one moving card, or an out and an in
    status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'skipped', 'missing')),
    note         TEXT NOT NULL DEFAULT '',       -- the person's own note
    marked_at    TEXT,                           -- the winning mark's time (last writer wins)
    marked_op    TEXT,                           -- and its op id: the same op again is a duplicate
    recent_ops   TEXT NOT NULL DEFAULT '[]',     -- JSON [op id]: the last few ops on this step, so a late retry is a duplicate (bounded, not one row per op)
    PRIMARY KEY (checklist_id, id),
    FOREIGN KEY (checklist_id, owner_id) REFERENCES checklists (id, owner_id) ON DELETE CASCADE
);
CREATE INDEX checklist_steps_owner ON checklist_steps (owner_id);
