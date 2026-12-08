//! A card's printing history (Bryan, 8 Dec 2026: "make sure it's really clear when cards are not
//! going to be printed anymore ... make it really easy to find that sort of information about
//! cards"): how many paper printings it has had, the first and the last, and one already announced.
//!
//! Only what the printings say. Scryfall doesn't publish whether a card is "in print", so nothing
//! here claims it is or isn't; the Reserve List flag (`Card::reserved`) is the one promise about
//! reprints there is. Counted: paper printings made for play. Arena and MTGO printings, tokens and
//! Scryfall's "memorabilia" sets (gold-bordered World Championship decks, Collectors' Edition, 30th
//! Anniversary Edition, art series) are left out. A printing with no release date counts as out.

use crate::error::AppResult;
use serde::Serialize;
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};

/// One printing's set and the day it came out (YYYY-MM-DD).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Release {
    pub set_code: String,
    pub set_name: String,
    pub released_at: String,
}

/// What a card's printings say about it. Shared by the card page, the scanner's card sheet and
/// Claude's card tools, so every place says the same.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PrintingHistory {
    /// Paper printings out on or before today (the undated ones too), and the sets they're in.
    pub printings: i64,
    pub sets: i64,
    /// The earliest and the latest of those that have a date.
    pub first: Option<Release>,
    pub last: Option<Release>,
    /// The soonest paper printing dated after today: a set already announced. Not counted above.
    pub next: Option<Release>,
}

/// Set kinds that aren't printings for play.
const NOT_FOR_PLAY: &str = "('memorabilia', 'token')";

/// The sets a card is really "printed in" when several printings share a day: the set itself
/// before its promos and boxed extras.
fn minor(set_type: &str) -> bool {
    !matches!(set_type, "core" | "expansion" | "masters" | "draft_innovation" | "commander" | "funny" | "starter" | "duel_deck" | "eternal" | "alchemy" | "planechase" | "archenemy")
}

/// Each card's printing history, by oracle id, as of `today` (YYYY-MM-DD, UTC: `derived::today`).
/// A card with no paper printing for play has an empty one.
pub async fn printing_history_on(pool: &SqlitePool, oracle_ids: &[&str], today: &str) -> AppResult<HashMap<String, PrintingHistory>> {
    let mut out: HashMap<String, PrintingHistory> = oracle_ids.iter().map(|id| ((*id).to_string(), PrintingHistory::default())).collect();
    if oracle_ids.is_empty() {
        return Ok(out);
    }
    let rows: Vec<(String, String, String, String, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT oracle_id, set_code, set_name, IFNULL(set_type, ''), released_at FROM printings
         WHERE oracle_id IN (SELECT value FROM json_each(?)) AND IFNULL(digital, 0) = 0
           AND IFNULL(set_type, '') NOT IN {NOT_FOR_PLAY}"
    )))
    .bind(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?;
    let mut sets: HashMap<String, HashSet<String>> = HashMap::new();
    // The kind of set behind each first, last and next, to break a tie on the same day.
    let mut kinds: HashMap<(String, u8), bool> = HashMap::new();
    for (oracle_id, set_code, set_name, set_type, released_at) in rows {
        let h = out.entry(oracle_id.clone()).or_default();
        let minor = minor(&set_type);
        let release = |day: &str| Release { set_code: set_code.clone(), set_name: set_name.clone(), released_at: day.to_string() };
        match released_at.as_deref() {
            Some(day) if day > today => {
                if better(h.next.as_ref(), kinds.get(&(oracle_id.clone(), 2)), day, &set_code, minor, true) {
                    h.next = Some(release(day));
                    kinds.insert((oracle_id.clone(), 2), minor);
                }
                continue;
            }
            Some(day) => {
                if better(h.first.as_ref(), kinds.get(&(oracle_id.clone(), 0)), day, &set_code, minor, true) {
                    h.first = Some(release(day));
                    kinds.insert((oracle_id.clone(), 0), minor);
                }
                if better(h.last.as_ref(), kinds.get(&(oracle_id.clone(), 1)), day, &set_code, minor, false) {
                    h.last = Some(release(day));
                    kinds.insert((oracle_id.clone(), 1), minor);
                }
            }
            None => {}
        }
        h.printings += 1;
        sets.entry(oracle_id).or_default().insert(set_code);
    }
    for (id, s) in sets {
        if let Some(h) = out.get_mut(&id) {
            h.sets = s.len() as i64;
        }
    }
    Ok(out)
}

/// Whether a printing out on `day` should replace `held` (earliest when `early`, else latest): a
/// day further out wins; on the same day the set itself beats a promo, then the set code decides,
/// so the answer doesn't change from one read to the next.
fn better(held: Option<&Release>, held_minor: Option<&bool>, day: &str, set_code: &str, minor: bool, early: bool) -> bool {
    let Some(held) = held else { return true };
    if day != held.released_at {
        return if early { day < held.released_at.as_str() } else { day > held.released_at.as_str() };
    }
    let held_minor = held_minor.copied().unwrap_or(true);
    if held_minor != minor {
        return held_minor;
    }
    set_code < held.set_code.as_str()
}

/// [`printing_history_on`] as of today (UTC).
pub async fn printing_history(pool: &SqlitePool, oracle_ids: &[&str]) -> AppResult<HashMap<String, PrintingHistory>> {
    printing_history_on(pool, oracle_ids, &crate::derived::today()).await
}

/// The history in a sentence, for Claude's tools: "14 paper printings in 9 sets; first Limited
/// Edition Alpha (1993-08-05); last Masters 25 (2018-03-16); announced: Foundations (2027-02-05)."
pub fn history_text(h: &PrintingHistory) -> String {
    // "Yet" only when one is announced: a card printed only for Arena, or only in collectors'
    // sets, has none coming that Yama knows of.
    let mut parts = vec![if h.printings == 0 && h.next.is_some() {
        "no paper printing out yet".to_string()
    } else if h.printings == 0 {
        "no paper printing for play".to_string()
    } else {
        format!("{} paper printing{} in {} set{}", h.printings, if h.printings == 1 { "" } else { "s" }, h.sets, if h.sets == 1 { "" } else { "s" })
    }];
    if let Some(f) = &h.first {
        parts.push(format!("first {} ({})", f.set_name, f.released_at));
    }
    if let Some(l) = &h.last.as_ref().filter(|l| h.first.as_ref() != Some(*l)) {
        parts.push(format!("last {} ({})", l.set_name, l.released_at));
    }
    if let Some(n) = &h.next {
        parts.push(format!("announced: {} ({})", n.set_name, n.released_at));
    }
    format!("{}.", parts.join("; "))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn printing(pool: &SqlitePool, id: &str, oracle: &str, set: &str, set_type: Option<&str>, released: Option<&str>, digital: Option<bool>) {
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, released_at, set_type, digital, updated_at)
             VALUES (?, ?, 'Card', ?, ?, '1', 'en', ?, ?, ?, 'now')",
        )
        .bind(id)
        .bind(oracle)
        .bind(set)
        .bind(format!("Set {}", set.to_uppercase()))
        .bind(released)
        .bind(set_type)
        .bind(digital)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn counts_paper_printings_for_play_and_names_the_first_last_and_announced_ones() {
        let pool = crate::db::test_pool().await;
        printing(&pool, "a", "o", "lea", Some("core"), Some("1993-08-05"), Some(false)).await;
        printing(&pool, "b", "o", "2ed", Some("core"), Some("1993-12-01"), None).await;
        // The same day as a promo: the set itself is the last printing.
        printing(&pool, "c", "o", "pm25", Some("promo"), Some("2018-03-16"), Some(false)).await;
        printing(&pool, "d", "o", "a25", Some("masters"), Some("2018-03-16"), Some(false)).await;
        // Two printings in one set count once among the sets.
        printing(&pool, "e", "o", "a25", Some("masters"), Some("2018-03-16"), Some(false)).await;
        // Undated: counted, but neither first nor last.
        printing(&pool, "f", "o", "plst", Some("promo"), None, Some(false)).await;
        // Not counted: Arena, gold-bordered, a token.
        printing(&pool, "g", "o", "ha1", Some("alchemy"), Some("2025-01-01"), Some(true)).await;
        printing(&pool, "h", "o", "wc97", Some("memorabilia"), Some("2026-01-01"), Some(false)).await;
        printing(&pool, "i", "o", "tok", Some("token"), Some("2026-01-01"), Some(false)).await;
        // Announced: the soonest after today, not counted among the printings.
        printing(&pool, "j", "o", "zzz", Some("expansion"), Some("2027-06-01"), Some(false)).await;
        printing(&pool, "k", "o", "fdn", Some("expansion"), Some("2027-02-05"), Some(false)).await;
        let all = printing_history_on(&pool, &["o", "none"], "2026-12-08").await.unwrap();
        let h = &all["o"];
        // Six printings out (the undated one too) in five sets: lea, 2ed, pm25, a25 and plst.
        assert_eq!((h.printings, h.sets), (6, 5));
        assert_eq!(h.first.as_ref().map(|r| (r.set_code.as_str(), r.released_at.as_str())), Some(("lea", "1993-08-05")));
        assert_eq!(h.last.as_ref().map(|r| (r.set_code.as_str(), r.set_name.as_str())), Some(("a25", "Set A25")));
        assert_eq!(h.next.as_ref().map(|r| r.set_code.as_str()), Some("fdn"));
        assert_eq!(history_text(h), "6 paper printings in 5 sets; first Set LEA (1993-08-05); last Set A25 (2018-03-16); announced: Set FDN (2027-02-05).");
        // A card with nothing printed for play is empty, not missing.
        assert_eq!(all["none"], PrintingHistory::default());
        assert_eq!(history_text(&all["none"]), "no paper printing for play.");
        // On the day it comes out, the announced set is the last printing.
        let later = printing_history_on(&pool, &["o"], "2027-02-05").await.unwrap();
        assert_eq!(later["o"].last.as_ref().map(|r| r.set_code.as_str()), Some("fdn"));
        assert_eq!(later["o"].next.as_ref().map(|r| r.set_code.as_str()), Some("zzz"));
        assert_eq!(later["o"].printings, 7);
    }

    #[tokio::test]
    async fn a_card_printed_once_names_that_printing_once() {
        let pool = crate::db::test_pool().await;
        printing(&pool, "a", "o", "usg", Some("expansion"), Some("1998-10-12"), Some(false)).await;
        let h = &printing_history_on(&pool, &["o"], "2026-12-08").await.unwrap()["o"];
        assert_eq!((h.printings, h.sets), (1, 1));
        assert_eq!(history_text(h), "1 paper printing in 1 set; first Set USG (1998-10-12).");
        // Nothing asked, nothing read.
        assert!(printing_history_on(&pool, &[], "2026-12-08").await.unwrap().is_empty());
        // Printed only for a later day: nothing out yet, and that one announced.
        printing(&pool, "b", "new", "zzz", Some("expansion"), Some("2027-02-05"), Some(false)).await;
        let h = &printing_history_on(&pool, &["new"], "2026-12-08").await.unwrap()["new"];
        assert_eq!(history_text(h), "no paper printing out yet; announced: Set ZZZ (2027-02-05).");
    }
}
