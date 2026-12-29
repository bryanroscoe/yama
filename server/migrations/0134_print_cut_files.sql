-- Each cut file made from a print project, with the Cut offset it has: a file already on their
-- computer can't change, so the print log says when that offset is no longer the cutter's.
CREATE TABLE print_cut_files (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL REFERENCES users(id),
    project_id    TEXT NOT NULL,
    project_name  TEXT NOT NULL,
    profile_id    TEXT NOT NULL,
    cutter_id     TEXT NOT NULL DEFAULT '',
    mat           TEXT NOT NULL,
    shift_x       REAL NOT NULL,
    shift_y       REAL NOT NULL,
    format        TEXT NOT NULL,
    made_at       TEXT NOT NULL
);
CREATE INDEX print_cut_files_owner ON print_cut_files (owner_id, made_at);
