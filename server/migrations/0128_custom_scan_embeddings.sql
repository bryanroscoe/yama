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

-- Aligning MODERN_ART / OLD_ART / EXTENDED_ART in scan_mpc.rs with CardWarp.java changes the crop
-- boxes slightly; clear existing server-computed MPC vectors once so the background worker re-embeds
-- them cleanly under the matching geometry instead of mixing old and new crop spaces.
UPDATE mpc_embeddings
   SET vec = NULL, tries = 0, error = NULL, failed_at = NULL
 WHERE vec IS NOT NULL;
