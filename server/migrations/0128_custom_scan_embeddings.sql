-- Browser-computed scan embeddings for an account's own custom proxy cards and uploaded artwork.
-- Zero images leave the device: only the L2-normalised 128-d float16 vector and card metadata
-- are synced so `/api/scan/mpc-supplement` recognizes custom cards across devices.
CREATE TABLE custom_scan_embeddings (
    owner_id TEXT NOT NULL REFERENCES users(id),
    card_key TEXT NOT NULL,
    model_version TEXT NOT NULL,
    frame TEXT NOT NULL,
    card_name TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    oracle_id TEXT,
    vec BLOB NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, card_key, model_version, frame)
);

CREATE INDEX idx_custom_scan_embeddings_owner_model
    ON custom_scan_embeddings (owner_id, model_version);
