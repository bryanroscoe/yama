-- Retire the legacy daily price tables (replaced by price_point/price_latest in migration 0060;
-- 52 days verified with zero mismatches or stale prices through 2026-12-08) and add covering
-- metadata indexes so queries on tables with large JSON/gzip blobs avoid walking overflow chains.

-- Refuse to drop legacy price tables if any completed legacy Scryfall day was never replayed into
-- price_observation (e.g., an old pre-0060 backup upgraded directly without running a pre-0116
-- build's startup replay first). Matches the retired backfill rule: only a day whose latest
-- default_cards import finished cleanly counts as replayable. A failing CHECK aborts and rolls
-- back the entire migration.
CREATE TABLE IF NOT EXISTS price_dates (date TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TEMP TABLE _m0116_legacy_price_check (
    unreplayed INTEGER NOT NULL CHECK (unreplayed = 0)
);
INSERT INTO _m0116_legacy_price_check (unreplayed)
SELECT COUNT(*)
  FROM price_dates pd
 WHERE NOT EXISTS (
       SELECT 1 FROM price_observation po
        WHERE po.feed = 'scryfall'
          AND date(po.day * 86400, 'unixepoch') = pd.date
   )
   AND (
       SELECT r.error IS NULL AND r.finished_at IS NOT NULL
         FROM import_runs r
        WHERE r.kind = 'default_cards'
          AND substr(COALESCE(r.source_updated_at, r.started_at), 1, 10) = pd.date
        ORDER BY r.started_at DESC
        LIMIT 1
   ) = 1;
DROP TABLE _m0116_legacy_price_check;

DROP TABLE IF EXISTS price_snapshots;
DROP TABLE IF EXISTS price_dates;
DELETE FROM price_meta WHERE key = 'backfill' OR key LIKE 'verify:%';

-- Covering metadata indexes for tables where metadata columns follow large blobs (document_gz,
-- document, spec/summary, combos/estimate, cards): SQLite otherwise walks the entire 4 KiB
-- overflow-page linked list just to read small scalar columns.
CREATE INDEX IF NOT EXISTS evidence_dataset_revisions_meta
    ON evidence_dataset_revisions (id, dataset_id, revision, content_hash, imported_at, metadata);
CREATE INDEX IF NOT EXISTS evidence_dataset_revisions_dataset_meta
    ON evidence_dataset_revisions (dataset_id, revision, id, content_hash, imported_at, metadata);

CREATE INDEX IF NOT EXISTS research_reports_meta
    ON research_reports (owner_id, updated_at DESC, id, title, content_hash, revision, visibility, share_token);

CREATE INDEX IF NOT EXISTS lab_experiments_meta
    ON lab_experiments (id, owner_id, status, games_total, games_done, created_at, updated_at);
CREATE INDEX IF NOT EXISTS lab_experiments_status_meta
    ON lab_experiments (status, created_at, id, owner_id, games_total, games_done, updated_at);
CREATE INDEX IF NOT EXISTS lab_experiments_updated_meta
    ON lab_experiments (updated_at, id);

CREATE INDEX IF NOT EXISTS deck_version_checks_estimates
    ON deck_version_checks (source, version_id, bracket_tag, checked_at)
    WHERE bracket_tag IS NOT NULL;

CREATE INDEX IF NOT EXISTS precons_imported_at
    ON precons (imported_at);

-- Refresh query-planner statistics once after dropping legacy rows and adding indexes
-- (bounded to 2,000 rows per index, matching db::optimize).
PRAGMA analysis_limit = 2000;
ANALYZE;
PRAGMA analysis_limit = 0;
