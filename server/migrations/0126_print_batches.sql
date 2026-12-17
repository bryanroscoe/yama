-- Finished proxy batches recorded in the collection (print/batch.rs): one row per batch, keyed by
-- a hash of its owner and the caller's batch id, so a retried or repeated request adds its proxies
-- once. `lines` keeps what was added (printing, copies, whether it is the printing pictured) and
-- the lines that couldn't be. A deleted project's batches stay, with its name as it was.
CREATE TABLE print_batches (
    id              TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL REFERENCES users(id),
    project_id      TEXT NOT NULL,
    project_name    TEXT NOT NULL,
    project_version INTEGER NOT NULL,
    sets            INTEGER NOT NULL,
    container_id    TEXT,
    copies          INTEGER NOT NULL,
    lines           TEXT NOT NULL,
    created_at      TEXT NOT NULL
);
CREATE INDEX print_batches_project ON print_batches (owner_id, project_id, created_at);
