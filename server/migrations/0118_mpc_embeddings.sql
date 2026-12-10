-- The scanner's MPC proxy vectors (server/src/scan_mpc.rs; docs/plans/proxy-scanning.md, "MPC
-- proxies"). One art vector per MPC Autofill image (a Google Drive id) and embedding model: never
-- the image itself, which is fetched, embedded in memory and dropped.
--
-- kind 'card': a face some account's print project uses (served only to the accounts whose own
-- projects name it, GET /api/scan/mpc-supplement). kind 'back': a card back, from MPC Autofill's
-- catalog or a project's own (see in_catalog). card_name, source and tags are MPC Autofill's
-- words for the image (a card face's own name comes from the asking account's project).
--
-- in_catalog is 1 only for an image MPC Autofill's own card back catalog lists (set by its sync,
-- never by a print project). Only those rows are served on the public GET /api/scan/mpc-backs; a
-- card back that only some account's project names stays in that account's own supplement.
--
-- A row is one image embedded in one frame: two accounts whose projects name the same Drive id with
-- different tags (an extended-art cut and a modern one) keep a row each, and a project row and the
-- catalog's row of an image never share a vector made in the other's frame. A row that isn't in
-- the catalog lives only while some print project still names its image in its frame.
--
-- A row waiting to be embedded has vec NULL. A failed fetch or decode counts in tries and is tried
-- again only after a backoff that doubles with each failure (failed_at), up to a few tries, so a
-- deleted or refused Drive file isn't asked for again and again.
CREATE TABLE mpc_embeddings (
    drive_id      TEXT NOT NULL,
    model_version TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('card', 'back')),
    card_name     TEXT NOT NULL DEFAULT '',
    source        TEXT NOT NULL DEFAULT '',
    tags          TEXT NOT NULL DEFAULT '[]',
    frame         TEXT NOT NULL DEFAULT 'modern',
    in_catalog    INTEGER NOT NULL DEFAULT 0 CHECK (in_catalog IN (0, 1)),
    vec           BLOB,
    tries         INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    failed_at     TEXT,
    embedded_at   TEXT,
    created_at    TEXT NOT NULL,
    PRIMARY KEY (drive_id, model_version, frame)
);

CREATE INDEX mpc_embeddings_pending ON mpc_embeddings (model_version, kind) WHERE vec IS NULL;
CREATE INDEX mpc_embeddings_backs ON mpc_embeddings (model_version, drive_id) WHERE kind = 'back' AND in_catalog = 1;
