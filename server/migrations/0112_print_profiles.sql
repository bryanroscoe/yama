-- Print proxies, second pass (Bryan, 7 Dec 2026: "I also want to be able to store and save
-- printing profiles ... guides and settings that I can save for prints, and maybe a log for prints
-- as well as printer settings ... make proxies for this deck and record that they're in progress
-- versus done"; "prioritize popular if possible").

-- Where a project stands: still being put together and printed, or done.
ALTER TABLE print_projects ADD COLUMN status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'done'));
ALTER TABLE print_projects ADD COLUMN done_at TEXT;
CREATE INDEX print_projects_deck ON print_projects (owner_id, deck_id) WHERE deck_id IS NOT NULL;

-- A print profile: a name, the sheet settings it applies (PrintSettings JSON, as print.rs
-- checks it) and the printer it is for, in the owner's words. One may be the account's default:
-- what a new project starts with.
CREATE TABLE print_profiles (
    id          TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES users(id),
    name        TEXT NOT NULL,
    settings    TEXT NOT NULL,
    printer     TEXT NOT NULL DEFAULT '',
    paper       TEXT NOT NULL DEFAULT '',
    notes       TEXT NOT NULL DEFAULT '',
    is_default  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX print_profiles_owner ON print_profiles (owner_id, updated_at);
CREATE UNIQUE INDEX print_profiles_default ON print_profiles (owner_id) WHERE is_default = 1;

-- The account's saved defaults become its first profile.
INSERT INTO print_profiles (id, owner_id, name, settings, is_default, created_at, updated_at)
SELECT lower(hex(randomblob(16))), id, 'My defaults', print_defaults, 1, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
FROM users WHERE print_defaults IS NOT NULL;

-- The print log: each PDF made for printing, written by the browser that made it (its id is the
-- browser's, so a retried write lands once), with what it printed and how, and the owner's note
-- and verdict afterwards. A deleted project's entries stay, with its name as it was.
CREATE TABLE print_log (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL REFERENCES users(id),
    project_id    TEXT,
    project_name  TEXT NOT NULL,
    profile_name  TEXT,
    mode          TEXT NOT NULL CHECK (mode IN ('fronts', 'duplex', 'backs', 'alignment')),
    sheets        INTEGER NOT NULL DEFAULT 0,
    cards         INTEGER NOT NULL DEFAULT 0,
    pages         TEXT,
    dpi           INTEGER,
    printer       TEXT NOT NULL DEFAULT '',
    outcome       TEXT CHECK (outcome IN ('good', 'reprint')),
    note          TEXT NOT NULL DEFAULT '',
    printed_at    TEXT NOT NULL
);
CREATE INDEX print_log_owner ON print_log (owner_id, printed_at);
CREATE INDEX print_log_project ON print_log (project_id, printed_at);

-- Which MPC Autofill images each project uses, rewritten on every save: "most picked" counts the
-- accounts using an image, nothing more.
CREATE TABLE print_image_uses (
    project_id  TEXT NOT NULL REFERENCES print_projects(id) ON DELETE CASCADE,
    image_id    TEXT NOT NULL,
    PRIMARY KEY (project_id, image_id)
) WITHOUT ROWID;
CREATE INDEX print_image_uses_image ON print_image_uses (image_id);

-- Which shared print project a report is about (moderation.rs): its open reports are capped apart
-- from the owner's profile's and their other projects'.
ALTER TABLE content_reports ADD COLUMN print_project TEXT;

INSERT OR IGNORE INTO print_image_uses (project_id, image_id)
SELECT p.id, json_extract(c.value, '$.front.id') FROM print_projects p, json_each(p.doc, '$.cards') c
WHERE json_extract(c.value, '$.front.src') = 'mpc' AND json_extract(c.value, '$.front.id') IS NOT NULL
UNION
SELECT p.id, json_extract(c.value, '$.back.id') FROM print_projects p, json_each(p.doc, '$.cards') c
WHERE json_extract(c.value, '$.back.src') = 'mpc' AND json_extract(c.value, '$.back.id') IS NOT NULL
UNION
SELECT id, json_extract(doc, '$.back.id') FROM print_projects
WHERE json_extract(doc, '$.back.src') = 'mpc' AND json_extract(doc, '$.back.id') IS NOT NULL;
