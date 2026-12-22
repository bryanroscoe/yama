use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{ConnectOptions, SqlitePool};
use std::str::FromStr;
use std::time::Duration;

/// Each connection's page cache, in KiB (2026-11-02): 32 MB, against SQLite's 2 MB default. Eight
/// connections can hold 256 MB together; the container may use 7 GiB and the server uses ~750 MB.
const CACHE_KIB: u32 = 32 * 1024;
/// Read the file through a memory map, so hot pages come from the OS page cache without a system
/// call or a copy into each connection's cache. Bundled SQLite caps `PRAGMA mmap_size` at
/// `SQLITE_MAX_MMAP_SIZE` (`0x7fff0000` = 2,147,418,112 bytes, ~2 GiB) by default, which leaves
/// ~2.5× headroom above the compacted ~850 MiB database after dropping `price_snapshots`. At
/// 1 GiB, the database outgrew the cap on 2026-11-14 and active tables past 1 GiB missed mmap
/// entirely. The map uses only page cache the reads would fill anyway.
const MMAP_BYTES: u64 = 0x7fff_0000;
/// The write-ahead log is cut back to this size each time it starts over, so one big import
/// doesn't leave a file that size behind.
const WAL_LIMIT_BYTES: u64 = 64 * 1024 * 1024;
/// Keep idle pool connections open for an hour (against sqlx's 10-minute default) and keep two
/// warm, avoiding repeated slow `PRAGMA` reconnects on bursts. Raise `max_lifetime` to 6 hours
/// (against sqlx's 30-minute default) so connections stay warm without churning every half hour,
/// while still periodically picking up refreshed `sqlite_stat1` after daily imports.
const IDLE_TIMEOUT: Duration = Duration::from_secs(3600);
const MAX_LIFETIME: Duration = Duration::from_secs(6 * 3600);

pub async fn connect(url: &str, slow_query: Duration) -> anyhow::Result<SqlitePool> {
    let opts = SqliteConnectOptions::from_str(url)?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(10))
        .pragma("cache_size", format!("-{CACHE_KIB}"))
        .pragma("mmap_size", MMAP_BYTES.to_string())
        .pragma("journal_size_limit", WAL_LIMIT_BYTES.to_string())
        .pragma("temp_store", "MEMORY")
        // Statements slower than this are a warning with their SQL text (never their bound
        // values), shortened in the log and kept for Admin, Server (`perf.rs`).
        .log_slow_statements(log::LevelFilter::Warn, slow_query);
    let pool = SqlitePoolOptions::new()
        .min_connections(2)
        .max_connections(8)
        .idle_timeout(IDLE_TIMEOUT)
        .max_lifetime(MAX_LIFETIME)
        .connect_with(opts)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    Ok(pool)
}

/// Give SQLite's query planner current table statistics. The database had none at all until
/// 2026-11-02 (no `sqlite_stat1`), so the planner guessed at every table's size. `0x10012` checks
/// every table (0x10000) and analyses (0x2) the ones never analysed, or ten times bigger or smaller
/// than when they were, reading at most about 2,000 rows of each index (0x10). Without that limit
/// (the plain 0x10002 form) an analysis reads whole indexes while it holds the database's one
/// writer, which on the price table's 1.6 million rows, and more later, would stall every write.
/// When nothing changed it's a quick look. Run at startup, daily and after card imports.
pub async fn optimize(pool: &SqlitePool) {
    let job = crate::perf::Job::start("SQLite optimize", Duration::from_secs(10));
    // Run the dry-run and the actual optimize on the same connection (`PRAGMA optimize` tracks
    // per-connection stat1 cache).
    let result: sqlx::Result<usize> = async {
        let mut conn = pool.acquire().await?;
        let due: Vec<String> = sqlx::query_scalar("PRAGMA optimize=0x10013").fetch_all(&mut *conn).await?;
        if !due.is_empty() {
            sqlx::query("PRAGMA optimize=0x10012").execute(&mut *conn).await?;
        }
        Ok(due.len())
    }
    .await;
    match &result {
        Ok(n) => job.done(true, format!("{n} tables analysed")),
        Err(e) => {
            tracing::warn!(error = %e, "couldn't update SQLite's table statistics");
            job.done(false, "")
        }
    };
}

/// Fold the write-ahead log back into the database after a big import. A passive checkpoint
/// copies what no reader still needs and never blocks a writer (a truncating one holds the writer
/// for the whole copy); `journal_size_limit` cuts the file back when the log starts over.
pub async fn checkpoint(pool: &SqlitePool) {
    let job = crate::perf::Job::start("SQLite checkpoint", Duration::from_secs(5));
    let result: sqlx::Result<(i64, i64, i64)> = sqlx::query_as("PRAGMA wal_checkpoint(PASSIVE)").fetch_one(pool).await;
    match result {
        Ok((busy, frames, done)) => job.done(true, format!("{done} of {frames} pages copied{}", if busy != 0 { ", busy" } else { "" })),
        Err(e) => {
            tracing::warn!(error = %e, "write-ahead log checkpoint failed");
            job.done(false, "")
        }
    };
}

/// After a big import: checkpoint, then statistics.
pub async fn after_import(pool: &SqlitePool) {
    checkpoint(pool).await;
    optimize(pool).await;
}

#[cfg(test)]
pub async fn test_pool() -> SqlitePool {
    let opts = SqliteConnectOptions::from_str("sqlite::memory:").unwrap().foreign_keys(true);
    // One connection: each in-memory connection is its own database.
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(opts).await.unwrap();
    sqlx::migrate!("./migrations").run(&pool).await.unwrap();
    pool
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn connections_are_tuned_and_optimize_writes_statistics() {
        let dir = tempfile::tempdir().unwrap();
        let pool = connect(&format!("sqlite://{}", dir.path().join("t.db").display()), Duration::from_millis(200)).await.unwrap();
        let cache: i64 = sqlx::query_scalar("PRAGMA cache_size").fetch_one(&pool).await.unwrap();
        assert_eq!(cache, -(CACHE_KIB as i64));
        let limit: i64 = sqlx::query_scalar("PRAGMA journal_size_limit").fetch_one(&pool).await.unwrap();
        assert_eq!(limit, WAL_LIMIT_BYTES as i64);
        let temp_store: i64 = sqlx::query_scalar("PRAGMA temp_store").fetch_one(&pool).await.unwrap();
        assert_eq!(temp_store, 2, "temp_store = MEMORY");
        let mmap: i64 = sqlx::query_scalar("PRAGMA mmap_size").fetch_one(&pool).await.unwrap();
        assert_eq!(mmap, MMAP_BYTES as i64, "mmap_size pragma matches unclamped ceiling");
        sqlx::query("INSERT INTO users (id, email, display_name, created_at) VALUES ('u', 'a@example.com', 'A', '2026-11-02')")
            .execute(&pool)
            .await
            .unwrap();
        after_import(&pool).await;
        let stats: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl = 'users'").fetch_one(&pool).await.unwrap();
        assert!(stats > 0);
        // A second check on a connection that loaded the updated `sqlite_stat1` leaves an analysed
        // table alone. (SQLite doesn't bump `schema_version` on ANALYZE when `sqlite_stat1`
        // already exists, so an already-open sibling connection in a multi-connection pool keeps
        // its pre-ANALYZE stat1 cache; open a fresh connection to verify the persisted stats.)
        let url = format!("sqlite://{}", dir.path().join("t.db").display());
        let fresh = SqlitePoolOptions::new().max_connections(1).connect(&url).await.unwrap();
        let due: Vec<String> = sqlx::query_scalar("PRAGMA optimize=0x10003").fetch_all(&fresh).await.unwrap();
        assert!(!due.iter().any(|d| d.contains("\"users\"")), "{due:?}");
    }

    #[tokio::test]
    async fn migration_0129_rechecks_live_decks_answered_before_the_december_rules() {
        let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        let migrator = sqlx::migrate!("./migrations");
        let before = sqlx::migrate::Migrator {
            migrations: std::borrow::Cow::Owned(migrator.migrations.iter().filter(|m| m.version < 129).cloned().collect()),
            ..migrator
        };
        before.run(&pool).await.unwrap();
        sqlx::query("PRAGMA foreign_keys = OFF").execute(&pool).await.unwrap();
        let old = "2026-11-10T00:00:00.000Z";
        for (deck, archived, checked) in [("old", 0, old), ("archived", 1, old), ("new", 0, "2026-12-20T00:00:00.000Z")] {
            sqlx::query("INSERT INTO decks (id, owner_id, name, archived, current_version_id, created_at, updated_at) VALUES (?1, 'u', ?1, ?2, ?1 || '-v2', '', '')")
                .bind(deck)
                .bind(archived)
                .execute(&pool)
                .await
                .unwrap();
            for version in ["v1", "v2"] {
                sqlx::query("INSERT INTO deck_version_checks (version_id, source, requested_at, checked_at, attempts) VALUES (?, 'commander_spellbook', ?, ?, 2)")
                    .bind(format!("{deck}-{version}"))
                    .bind(old)
                    .bind(checked)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        }
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let queued: Vec<(String, i64)> =
            sqlx::query_as("SELECT version_id, attempts FROM deck_version_checks WHERE requested_at > checked_at AND requested_at > '2026-12-15'").fetch_all(&pool).await.unwrap();
        assert_eq!(queued, [("old-v2".to_string(), 0)]);
    }

    #[tokio::test]
    async fn migration_0116_refuses_to_drop_unreplayed_legacy_price_days() {
        let dir = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", dir.path().join("legacy.db").display());
        let opts = SqliteConnectOptions::from_str(&url).unwrap().create_if_missing(true).foreign_keys(true);
        let pool = SqlitePoolOptions::new().max_connections(1).connect_with(opts).await.unwrap();
        let migrator = sqlx::migrate!("./migrations");
        // Apply every migration up to 0115.
        let before_0116 = sqlx::migrate::Migrator {
            migrations: std::borrow::Cow::Owned(migrator.migrations.iter().filter(|m| m.version < 116).cloned().collect()),
            ..migrator
        };
        before_0116.run(&pool).await.unwrap();
        // Seed a completed Scryfall legacy day that has no price_observation yet, plus a day whose
        // latest run stopped part way (left as a gap by the retired replay rule) and old meta rows.
        sqlx::query("INSERT INTO price_snapshots (scryfall_id, date, usd) VALUES ('p1', '2026-10-25', 1.5), ('p1', '2026-10-26', 1.5)").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO price_dates (date) VALUES ('2026-10-25'), ('2026-10-26')").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO import_runs (id, kind, source_updated_at, started_at, finished_at) VALUES ('r1', 'default_cards', '2026-10-25T09:00:00Z', '2026-10-25T10:00:00Z', '2026-10-25T10:05:00Z'), ('r2', 'default_cards', '2026-10-26T09:00:00Z', '2026-10-26T10:00:00Z', '2026-10-26T10:05:00Z'), ('r3', 'default_cards', '2026-10-26T12:00:00Z', '2026-10-26T12:00:00Z', NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO price_meta (key, value) VALUES ('backfill', '{}'), ('verify:2026-10-25', '{}')").execute(&pool).await.unwrap();
        // Full migrator (including 0116) must refuse and roll back, keeping price_snapshots intact.
        let err = sqlx::migrate!("./migrations").run(&pool).await.unwrap_err();
        assert!(err.to_string().contains("unreplayed"), "{err}");
        let kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM price_snapshots").fetch_one(&pool).await.unwrap();
        assert_eq!(kept, 2);
        // Once the completed day is observed (the interrupted 10-26 day stays an allowed gap),
        // migration 0116 succeeds, drops the legacy tables, and clears obsolete verify meta rows.
        let day = crate::prices::day_of("2026-10-25").unwrap();
        sqlx::query("INSERT INTO price_observation (feed, day, observed_at, printings) VALUES ('scryfall', ?, '2026-10-25T10:05:00Z', 1)")
            .bind(day)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let legacy: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('price_snapshots', 'price_dates')")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(legacy, 0);
        let stale_meta: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM price_meta WHERE key = 'backfill' OR key LIKE 'verify:%'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stale_meta, 0);
    }
}
