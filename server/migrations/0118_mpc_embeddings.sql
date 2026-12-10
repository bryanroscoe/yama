-- The scanner's MPC proxy vectors (server/src/scan_mpc.rs; docs/plans/proxy-scanning.md, "MPC
-- proxies"). One art vector per MPC Autofill image (a Google Drive id) and embedding model: never
-- the image itself, which is fetched, embedded in memory and dropped.
--
-- kind 'card': a face some account's print project uses (served only to the accounts whose own
-- projects name it, GET /api/scan/mpc-supplement). kind 'back': one of MPC Autofill's card backs
-- (its public catalog, GET /api/scan/mpc-backs). card_name, source and tags are MPC Autofill's
-- words for the image (a card face's own name comes from the asking account's project).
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
    vec           BLOB,
    tries         INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    failed_at     TEXT,
    embedded_at   TEXT,
    created_at    TEXT NOT NULL,
    PRIMARY KEY (drive_id, model_version)
);

CREATE INDEX mpc_embeddings_pending ON mpc_embeddings (model_version, kind) WHERE vec IS NULL;
CREATE INDEX mpc_embeddings_backs ON mpc_embeddings (model_version, kind, drive_id) WHERE kind = 'back';
