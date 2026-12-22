//! The one writer of price history, used by the import and the replay of the old table alike.
//!
//! A file's printings are staged as they're read ([`stage`]), then published with its
//! observation in one transaction ([`publish`]), its changes worked out before the write lock. A reader sees a file whole or not at all, and a
//! file that stops part way, a second one for a day already read included, changes nothing.

use super::{SCRYFALL, Writer};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool};

/// One printing's Scryfall prices in a file, in [`super::SCRYFALL_SERIES`] order; `None` is no
/// price.
#[derive(Clone, Debug)]
pub struct ScryfallRow {
    pub scryfall_id: String,
    pub cents: [Option<i64>; 7],
}

/// What a published day records about its file.
pub struct Observation {
    /// Which file this is (its import run, or the replayed day): its staged rows, and how
    /// `price_latest` tells the printings it left out from those it listed.
    pub file: String,
    pub file_updated_at: Option<String>,
    pub import_run: Option<String>,
    /// Printings in the file.
    pub printings: i64,
}

/// Stage one batch of a file's printings, inside the caller's transaction. Every printing in the
/// file is staged, priced or not, so the publish knows which it listed.
pub async fn stage(conn: &mut SqliteConnection, file: &str, rows: &[ScryfallRow]) -> sqlx::Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let rows: Vec<Value> = rows
        .iter()
        .map(|r| {
            let mut v = vec![json!(r.scryfall_id)];
            v.extend(r.cents.iter().map(|c| json!(c)));
            Value::Array(v)
        })
        .collect();
    sqlx::query(
        "INSERT OR REPLACE INTO price_stage (file, scryfall_id, usd, usd_foil, usd_etched, eur, eur_foil, eur_etched, tix)
         SELECT ?1, j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3, j.value ->> 4, j.value ->> 5, j.value ->> 6, j.value ->> 7
           FROM json_each(?2) j",
    )
    .bind(file)
    .bind(Value::Array(rows).to_string())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// A staged printing with any price.
pub const PRICED: &str = "(st.usd IS NOT NULL OR st.usd_foil IS NOT NULL OR st.usd_etched IS NOT NULL OR st.eur IS NOT NULL
     OR st.eur_foil IS NOT NULL OR st.eur_etched IS NOT NULL OR st.tix IS NOT NULL)";

/// Each staged printing's value for each Scryfall series. ?1 is the file.
const STAGED: &str = "SELECT st.scryfall_id, s.id AS series,
              CASE s.id WHEN 1 THEN st.usd WHEN 2 THEN st.usd_foil WHEN 3 THEN st.usd_etched WHEN 4 THEN st.eur
                        WHEN 5 THEN st.eur_foil WHEN 6 THEN st.eur_etched ELSE st.tix END AS cents
         FROM price_stage st JOIN price_series s ON s.feed = 'scryfall' WHERE st.file = ?1";

/// Printings the file left out, with no price: `price_latest` has them and the file doesn't. ?1
/// is the file.
const LEFT_OUT: &str = "SELECT l.scryfall_id, s.id AS series, NULL AS cents FROM price_latest l JOIN price_series s ON s.feed = 'scryfall'
        WHERE NOT EXISTS (SELECT 1 FROM price_stage st WHERE st.file = ?1 AND st.scryfall_id = l.scryfall_id)";

/// Every value a staged file sets, and none for each printing it left out.
pub(super) fn scryfall_values() -> String {
    format!("{STAGED} UNION ALL {LEFT_OUT}")
}

/// Work out what a file changes: a row for each value (`values`: scryfall_id, series, cents) that
/// isn't the one before day ?2. The history is 11 million rows, so this runs before the write lock
/// is taken: only the holder of the price writer's lease writes prices, and `publish` checks the
/// lease again under the lock.
///
/// With `same_day`, also the rows a file for the day already wrote that are now redundant: the
/// value is back at the one before the day.
pub(super) async fn find_changes(conn: &mut SqliteConnection, values: &str, same_day: bool, file: &str, day: i64) -> sqlx::Result<()> {
    for sql in [
        "CREATE TEMP TABLE IF NOT EXISTS price_change (scryfall_id TEXT NOT NULL, series INTEGER NOT NULL, cents INTEGER, redundant INTEGER NOT NULL)",
        // Left by a publish that failed on this connection.
        "DELETE FROM temp.price_change",
    ] {
        sqlx::query(sql).execute(&mut *conn).await?;
    }
    let wanted = if same_day {
        "NOT redundant OR EXISTS (SELECT 1 FROM price_point pp WHERE pp.printing = c.printing AND pp.series = c.series AND pp.day = ?2)"
    } else {
        "NOT redundant"
    };
    // A printing with no key yet has no value before the day.
    let sql = format!(
        "INSERT INTO temp.price_change (scryfall_id, series, cents, redundant)
         SELECT scryfall_id, series, cents, redundant FROM (
           SELECT v.scryfall_id, v.series, v.cents, k.id AS printing,
                  v.cents IS (SELECT pp.cents FROM price_point pp WHERE pp.printing = k.id AND pp.series = v.series AND pp.day < ?2
                               ORDER BY pp.day DESC LIMIT 1) AS redundant
             FROM ({values}) v LEFT JOIN price_printing k ON k.scryfall_id = v.scryfall_id) c
          WHERE {wanted}"
    );
    sqlx::query(sqlx::AssertSqlSafe(sql)).bind(file).bind(day).execute(&mut *conn).await?;
    Ok(())
}

/// Write what [`find_changes`] found, inside the caller's transaction: a key for each printing
/// with its first price, a row per change, and none where it is redundant.
pub(super) async fn write_changes(conn: &mut SqliteConnection, day: i64) -> sqlx::Result<()> {
    sqlx::query("INSERT OR IGNORE INTO price_printing (scryfall_id) SELECT DISTINCT scryfall_id FROM temp.price_change WHERE cents IS NOT NULL")
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "INSERT INTO price_point (printing, series, day, cents)
         SELECT k.id, c.series, ?1, c.cents FROM temp.price_change c JOIN price_printing k ON k.scryfall_id = c.scryfall_id WHERE NOT c.redundant
         ON CONFLICT (printing, series, day) DO UPDATE SET cents = excluded.cents WHERE price_point.cents IS NOT excluded.cents",
    )
    .bind(day)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "DELETE FROM price_point WHERE (printing, series, day) IN (
           SELECT k.id, c.series, ?1 FROM temp.price_change c JOIN price_printing k ON k.scryfall_id = c.scryfall_id WHERE c.redundant)",
    )
    .bind(day)
    .execute(&mut *conn)
    .await?;
    sqlx::query("DELETE FROM temp.price_change").execute(&mut *conn).await?;
    Ok(())
}

/// Publish a staged file for `day` (`date` the same day as text) in one transaction, after
/// checking `writer` still holds the lease: a key for each printing with a price, a row for each
/// value that differs from the one before the day and none for a value back where it was, the
/// latest prices, no price from this day for every printing the file left out, then the
/// observation; the stage is cleared.
pub async fn publish(pool: &SqlitePool, writer: &Writer, day: i64, date: &str, observation: &Observation) -> anyhow::Result<()> {
    let file = observation.file.as_str();
    let mut conn = pool.acquire().await?;
    // Only a second file for the day can find rows for it to correct.
    let same_day: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM price_observation WHERE feed = ? AND day = ?)")
        .bind(SCRYFALL)
        .bind(day)
        .fetch_one(&mut *conn)
        .await?;
    find_changes(&mut conn, &scryfall_values(), same_day, file, day).await?;

    let mut tx = writer.begin_on(&mut conn).await?;
    write_changes(&mut tx, day).await?;
    // The latest prices of each listed printing with a price now, or a row already.
    let latest = format!(
        "INSERT INTO price_latest (scryfall_id, date, file, usd, usd_foil, usd_etched, eur, eur_foil, eur_etched, tix)
         SELECT st.scryfall_id, ?2, ?1, st.usd / 100.0, st.usd_foil / 100.0, st.usd_etched / 100.0, st.eur / 100.0,
                st.eur_foil / 100.0, st.eur_etched / 100.0, st.tix / 100.0
           FROM price_stage st
          WHERE st.file = ?1 AND ({PRICED} OR EXISTS (SELECT 1 FROM price_latest l WHERE l.scryfall_id = st.scryfall_id))
         ON CONFLICT (scryfall_id) DO UPDATE SET date = excluded.date, file = excluded.file, usd = excluded.usd, usd_foil = excluded.usd_foil,
             usd_etched = excluded.usd_etched, eur = excluded.eur, eur_foil = excluded.eur_foil, eur_etched = excluded.eur_etched, tix = excluded.tix"
    );
    sqlx::query(sqlx::AssertSqlSafe(latest)).bind(file).bind(date).execute(&mut *tx).await?;
    // Every printing the file left out has no latest price, dated with this file, the newest to
    // find it missing.
    sqlx::query(
        "UPDATE price_latest AS l SET date = ?2, file = ?1, usd = NULL, usd_foil = NULL, usd_etched = NULL, eur = NULL, eur_foil = NULL,
             eur_etched = NULL, tix = NULL
          WHERE l.date < ?2 OR (l.date = ?2 AND l.file IS NOT ?1)",
    )
    .bind(file)
    .bind(date)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO price_observation (feed, day, file_updated_at, observed_at, import_run, printings) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (feed, day) DO UPDATE SET file_updated_at = excluded.file_updated_at, observed_at = excluded.observed_at,
             import_run = excluded.import_run, printings = excluded.printings",
    )
    .bind(SCRYFALL)
    .bind(day)
    .bind(&observation.file_updated_at)
    .bind(crate::util::now())
    .bind(&observation.import_run)
    .bind(observation.printings)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM price_stage WHERE file = ?").bind(file).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}
