//! Compact computed power readings for deck lists, shared by deck summaries (`/api/decks`),
//! public profiles (`/api/people/{handle}/decks`), stock precons (`/api/precons`), and
//! single-game detail (`/api/games/{id}`).
//!
//! Uses the exact same scoring engine as `GET /api/decks/{id}/analysis` (`analysis::analyze`)
//! with `skip_themes = true` (themes do not affect power, margin, bracket, or label).

use super::{Cache, DeckAnalysis, Entry, Facts, analyze};
use crate::deck_checks::{self, CheckResult};
use crate::decks::{Board, DeckCard};
use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::{BTreeSet, HashMap};
use std::sync::{LazyLock, Mutex};

/// Compact computed power reading for one exact list (a saved version, configuration, or stock precon).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PowerSummary {
    /// 1–10, one decimal.
    pub power: f64,
    /// The score's ± range, one decimal.
    pub margin: f64,
    /// The bracket band the score falls in (2, 3, or 4).
    pub power_bracket: i64,
    /// Lowest and highest bracket that power ± margin reaches ([low, high]).
    pub plays_like: [i64; 2],
    /// Short scale label ("Precon", "Upgraded precon", "Focused casual", "Tuned", ...).
    pub label: String,
}

impl From<&DeckAnalysis> for PowerSummary {
    fn from(a: &DeckAnalysis) -> Self {
        Self {
            power: a.power,
            margin: a.margin,
            power_bracket: a.power_bracket,
            plays_like: a.bracket.plays_like,
            label: a.label.to_string(),
        }
    }
}

#[derive(sqlx::FromRow)]
struct FactRow {
    oracle_id: String,
    name: String,
    cmc: f64,
    mana_cost: Option<String>,
    type_line: String,
    oracle_text: String,
    power: Option<String>,
    color_identity: String,
    produced_mana: Option<String>,
    game_changer: Option<bool>,
    edhrec_rank: Option<i64>,
}

/// Load only the columns `analysis::analyze` reads, in one primary-key lookup query.
async fn load_facts(pool: &SqlitePool, oracle_ids: &[&str]) -> AppResult<HashMap<String, Facts>> {
    if oracle_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<FactRow> = sqlx::query_as(
        "SELECT oracle_id, name, cmc, mana_cost, type_line, oracle_text, power, color_identity,
                produced_mana, game_changer, edhrec_rank
         FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            (
                r.oracle_id,
                Facts {
                    name: r.name,
                    cmc: r.cmc,
                    mana_cost: r.mana_cost.unwrap_or_default(),
                    type_line: r.type_line,
                    oracle_text: r.oracle_text,
                    power: r.power,
                    color_identity: r.color_identity,
                    produced_mana: r.produced_mana,
                    game_changer: r.game_changer,
                    edhrec_rank: r.edhrec_rank,
                },
            )
        })
        .collect())
}

fn score_one(cards: &[DeckCard], facts: &HashMap<String, Facts>, check: Option<&CheckResult>, cache: &mut Cache) -> Option<PowerSummary> {
    let entries: Vec<Entry> = cards.iter().map(|c| Entry { card: c, facts: facts.get(&c.oracle_id) }).collect();
    if !entries.iter().any(|e| e.card.board != Board::Side && e.card.qty > 0 && e.facts.is_some()) {
        return None;
    }
    Some(PowerSummary::from(&analyze(&entries, check, cache)))
}

async fn score_batch(pool: &SqlitePool, lists: Vec<(String, Vec<DeckCard>)>, checks: HashMap<String, CheckResult>, by_hash: bool) -> AppResult<HashMap<String, Option<PowerSummary>>> {
    if lists.is_empty() {
        return Ok(HashMap::new());
    }
    let unique: BTreeSet<&str> = lists
        .iter()
        .flat_map(|(_, cards)| cards.iter())
        .filter(|c| c.board != Board::Side && c.qty > 0 && !c.oracle_id.is_empty())
        .map(|c| c.oracle_id.as_str())
        .collect();
    let ids: Vec<&str> = unique.into_iter().collect();
    let facts = load_facts(pool, &ids).await?;
    let out = tokio::task::spawn_blocking(move || {
        let mut cache = Cache { skip_themes: true, ..Default::default() };
        let mut out = HashMap::with_capacity(lists.len());
        for (key, cards) in &lists {
            let check = if by_hash {
                checks.get(&deck_checks::list_hash(cards))
            } else {
                checks.get(key)
            };
            out.insert(key.clone(), score_one(cards, &facts, check, &mut cache));
        }
        out
    })
    .await
    .map_err(anyhow::Error::from)?;
    Ok(out)
}

/// Bounded in-process cache for saved deck versions so repeated `/api/decks` calls do not
/// reclassify every card in SQLite. Invalidated automatically whenever card data imports finish,
/// a version's Spellbook check changes, or its list hash differs.
const CACHE_CAP: usize = 4096;

#[derive(Default)]
struct SummaryCache {
    epoch: String,
    /// `(version_id, list_hash, check_stamp) -> Option<PowerSummary>`
    entries: HashMap<(String, String, String), Option<PowerSummary>>,
}

impl SummaryCache {
    fn sync_epoch(&mut self, epoch: &str) {
        if self.epoch != epoch {
            self.entries.clear();
            self.epoch = epoch.to_string();
        }
    }

    fn get(&self, key: &(String, String, String)) -> Option<&Option<PowerSummary>> {
        self.entries.get(key)
    }

    fn insert_all(&mut self, epoch: &str, items: Vec<((String, String, String), Option<PowerSummary>)>) {
        // Never roll a newer epoch back when a slower in-flight request finishes after an import.
        if self.epoch != epoch {
            return;
        }
        if self.entries.len() + items.len() > CACHE_CAP {
            self.entries.clear();
        }
        for (k, v) in items {
            if self.entries.len() < CACHE_CAP {
                self.entries.insert(k, v);
            }
        }
    }
}

static VERSION_CACHE: LazyLock<Mutex<SummaryCache>> = LazyLock::new(Default::default);

async fn cache_epoch(pool: &SqlitePool) -> AppResult<String> {
    let cards_import: String = sqlx::query_scalar(
        "SELECT IFNULL(max(finished_at), '') FROM import_runs WHERE kind IN ('oracle_cards', 'default_cards') AND finished_at IS NOT NULL",
    )
    .fetch_one(pool)
    .await?;
    Ok(format!("{}#{}#{cards_import}", super::METHOD, pool.connect_options().get_filename().display()))
}

async fn check_stamps(pool: &SqlitePool, version_ids: &[String]) -> AppResult<HashMap<String, (String, String)>> {
    if version_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT version_id,
                checked_at,
                checked_at || '|' || IFNULL(bracket_tag, '') || '|' || IFNULL(length(combos), 0)
                  || '|' || IFNULL(length(unrecognized), 0) || '|' || IFNULL(length(game_changers), 0)
         FROM deck_version_checks
         WHERE source = ? AND checked_at IS NOT NULL AND version_id IN (SELECT value FROM json_each(?))",
    )
    .bind(deck_checks::SPELLBOOK)
    .bind(serde_json::to_string(version_ids).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|(v, checked_at, stamp)| (v, (checked_at, stamp))).collect())
}

/// Compute `PowerSummary` for a batch of saved deck versions (already authorized by the caller).
/// Uses each version's own cards and its stored Commander Spellbook check.
pub async fn for_versions(pool: &SqlitePool, lists: &HashMap<String, Vec<DeckCard>>) -> AppResult<HashMap<String, PowerSummary>> {
    if cfg!(test) {
        return for_versions_uncached(pool, lists).await;
    }
    for_versions_with_cache(pool, lists, &VERSION_CACHE).await
}

async fn for_versions_uncached(pool: &SqlitePool, lists: &HashMap<String, Vec<DeckCard>>) -> AppResult<HashMap<String, PowerSummary>> {
    if lists.is_empty() {
        return Ok(HashMap::new());
    }
    let version_ids: Vec<String> = lists.keys().cloned().collect();
    let checks = deck_checks::results(pool, &version_ids).await?;
    let batch: Vec<(String, Vec<DeckCard>)> = lists.iter().map(|(v, cards)| (v.clone(), cards.clone())).collect();
    let scored = score_batch(pool, batch, checks, false).await?;
    Ok(scored.into_iter().filter_map(|(k, v)| Some((k, v?))).collect())
}

async fn for_versions_with_cache(
    pool: &SqlitePool,
    lists: &HashMap<String, Vec<DeckCard>>,
    cache: &Mutex<SummaryCache>,
) -> AppResult<HashMap<String, PowerSummary>> {
    if lists.is_empty() {
        return Ok(HashMap::new());
    }
    let epoch = cache_epoch(pool).await?;
    let version_ids: Vec<String> = lists.keys().cloned().collect();
    let stamps = check_stamps(pool, &version_ids).await?;

    // Hash lists outside the global cache mutex so we never hold the lock while hashing.
    let keyed: Vec<((String, String, String), String, Vec<DeckCard>)> = lists
        .iter()
        .map(|(version_id, cards)| {
            let (checked_at, stamp) = stamps.get(version_id).cloned().unwrap_or_default();
            ((version_id.clone(), deck_checks::list_hash(cards), stamp), checked_at, cards.clone())
        })
        .collect();

    let mut out = HashMap::new();
    let mut missed: Vec<((String, String, String), String, Vec<DeckCard>)> = Vec::new();
    {
        let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        guard.sync_epoch(&epoch);
        for (key, checked_at, cards) in keyed {
            match guard.get(&key) {
                Some(Some(summary)) => {
                    out.insert(key.0, summary.clone());
                }
                Some(None) => {}
                None => missed.push((key, checked_at, cards)),
            }
        }
    }

    if missed.is_empty() {
        return Ok(out);
    }

    let missed_ids: Vec<String> = missed.iter().map(|((v, _, _), _, _)| v.clone()).collect();
    let checks = deck_checks::results(pool, &missed_ids).await?;
    let loaded_checked_at: HashMap<String, String> = checks.iter().map(|(v, c)| (v.clone(), c.checked_at.clone())).collect();
    let batch: Vec<(String, Vec<DeckCard>)> = missed.iter().map(|((v, _, _), _, cards)| (v.clone(), cards.clone())).collect();
    let mut scored = score_batch(pool, batch, checks, false).await?;

    let mut to_store = Vec::with_capacity(missed.len());
    for (key, stamp_checked_at, _) in missed {
        let value = scored.remove(&key.0).flatten();
        if let Some(summary) = &value {
            out.insert(key.0.clone(), summary.clone());
        }
        // Only cache when the Spellbook check did not change between check_stamps and deck_checks::results.
        let actual_checked_at = loaded_checked_at.get(&key.0).map(String::as_str).unwrap_or("");
        if actual_checked_at == stamp_checked_at {
            to_store.push((key, value));
        }
    }
    if !to_store.is_empty() {
        cache.lock().unwrap_or_else(|e| e.into_inner()).insert_all(&epoch, to_store);
    }
    Ok(out)
}

/// Compute `PowerSummary` for stock precon lists. Strictly reads public `precon_checks` by list
/// hash, never private `deck_version_checks`.
pub async fn for_stock_lists(pool: &SqlitePool, lists: Vec<(String, Vec<DeckCard>)>) -> AppResult<HashMap<String, PowerSummary>> {
    if lists.is_empty() {
        return Ok(HashMap::new());
    }
    let checks = deck_checks::precons::results(pool).await?;
    let scored = score_batch(pool, lists, checks, true).await?;
    Ok(scored.into_iter().filter_map(|(k, v)| Some((k, v?))).collect())
}

/// Compute `PowerSummary` for one stock precon list, reading only its public `precon_checks` row.
pub async fn for_stock_list(pool: &SqlitePool, cards: &[DeckCard]) -> AppResult<Option<PowerSummary>> {
    let check = deck_checks::precons::result(pool, &deck_checks::list_hash(cards)).await?;
    let mut checks = HashMap::new();
    if let Some(c) = check {
        checks.insert(deck_checks::list_hash(cards), c);
    }
    let mut scored = score_batch(pool, vec![("stock".into(), cards.to_vec())], checks, true).await?;
    Ok(scored.remove("stock").flatten())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_pool;

    async fn seed_card(pool: &SqlitePool, oracle_id: &str, name: &str, cmc: f64, mana_cost: &str, type_line: &str, oracle_text: &str, color_identity: &str) {
        sqlx::query(
            "INSERT INTO cards (oracle_id, name, cmc, mana_cost, type_line, oracle_text, colors, color_identity, legalities, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '2026-12-01T00:00:00Z')",
        )
        .bind(oracle_id)
        .bind(name)
        .bind(cmc)
        .bind(mana_cost)
        .bind(type_line)
        .bind(oracle_text)
        .bind(color_identity)
        .bind(color_identity)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn summary_matches_full_analysis_and_skips_unassessed_lists() {
        let pool = test_pool().await;
        seed_card(&pool, "o-cmd", "Test Legend", 3.0, "{1}{W}{U}", "Legendary Creature — Human", "Flying", "WU").await;
        seed_card(&pool, "o-sol", "Sol Ring", 1.0, "{1}", "Artifact", "{T}: Add {C}{C}.", "").await;
        seed_card(&pool, "o-island", "Island", 0.0, "", "Basic Land — Island", "({T}: Add {U}.)", "U").await;

        let deck = vec![
            DeckCard { oracle_id: "o-cmd".into(), name: "Test Legend".into(), qty: 1, board: Board::Commander },
            DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 1, board: Board::Main },
            DeckCard { oracle_id: "o-island".into(), name: "Island".into(), qty: 35, board: Board::Main },
        ];
        let unknown_only = vec![DeckCard { oracle_id: "o-missing".into(), name: "Missing".into(), qty: 1, board: Board::Commander }];
        let mut lists = HashMap::new();
        lists.insert("v1".into(), deck.clone());
        lists.insert("v-empty".into(), vec![]);
        lists.insert("v-unknown".into(), unknown_only);

        let scored = for_versions(&pool, &lists).await.unwrap();
        assert!(!scored.contains_key("v-empty"));
        assert!(!scored.contains_key("v-unknown"));
        let summary = scored.get("v1").expect("v1 scored");

        let info = crate::decks::card_info(&pool, &deck).await.unwrap();
        let produced = crate::decks::produced_mana(&pool, &["o-cmd", "o-sol", "o-island"]).await.unwrap();
        let facts = super::super::facts_for(&deck, &info, &produced);
        let entries: Vec<Entry> = deck.iter().map(|c| Entry { card: c, facts: facts.get(&c.oracle_id) }).collect();
        let full = analyze(&entries, None, &mut Cache::default());
        assert_eq!(*summary, PowerSummary::from(&full));
    }

    #[tokio::test]
    async fn cache_reuses_entries_and_invalidates_on_import_or_check_change() {
        let pool = test_pool().await;
        seed_card(&pool, "o-cmd", "Test Legend", 3.0, "{1}{W}{U}", "Legendary Creature — Human", "Flying", "WU").await;
        seed_card(&pool, "o-sol", "Sol Ring", 1.0, "{1}", "Artifact", "{T}: Add {C}{C}.", "").await;

        let deck = vec![
            DeckCard { oracle_id: "o-cmd".into(), name: "Test Legend".into(), qty: 1, board: Board::Commander },
            DeckCard { oracle_id: "o-sol".into(), name: "Sol Ring".into(), qty: 1, board: Board::Main },
        ];
        let mut lists = HashMap::new();
        lists.insert("v1".into(), deck);

        let cache = Mutex::new(SummaryCache::default());
        let first = for_versions_with_cache(&pool, &lists, &cache).await.unwrap();
        assert!(first.contains_key("v1"));
        assert_eq!(cache.lock().unwrap().entries.len(), 1);

        // Warm hit returns the same reading.
        let second = for_versions_with_cache(&pool, &lists, &cache).await.unwrap();
        assert_eq!(first, second);

        // A finished card import advances the epoch and clears old entries.
        sqlx::query("INSERT INTO import_runs (id, kind, started_at, finished_at) VALUES ('r1', 'oracle_cards', '2026-12-14T00:00:00Z', '2026-12-14T00:01:00Z')")
            .execute(&pool)
            .await
            .unwrap();
        let third = for_versions_with_cache(&pool, &lists, &cache).await.unwrap();
        assert_eq!(first, third);
        let newer_epoch = cache.lock().unwrap().epoch.clone();
        assert!(newer_epoch.ends_with("2026-12-14T00:01:00Z"));

        // A stale insert from an older epoch must never clear entries or roll the epoch back.
        cache.lock().unwrap().insert_all("stale-epoch", vec![(("v-old".into(), "h".into(), "".into()), None)]);
        assert_eq!(cache.lock().unwrap().epoch, newer_epoch);
        assert_eq!(cache.lock().unwrap().entries.len(), 1);
    }

    #[tokio::test]
    async fn api_decks_people_precons_and_games_expose_exact_current_form_power_with_isolation() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;

        let (app, pool) = app().await;
        let (alice, alice_token) = user(&pool, "alice@example.com").await;
        let (bob, bob_token) = user(&pool, "bob@example.com").await;
        sqlx::query("UPDATE users SET handle = 'alice' WHERE id = ?").bind(&alice).execute(&pool).await.unwrap();
        sqlx::query("UPDATE users SET handle = 'bob' WHERE id = ?").bind(&bob).execute(&pool).await.unwrap();

        // Seed realistic cards so stronger lists score measurably higher than weaker ones.
        seed_card(&pool, "o-cmd", "Test Legend", 3.0, "{1}{W}{U}", "Legendary Creature — Human", "Flying", "WU").await;
        seed_card(&pool, "o-island", "Island", 0.0, "", "Basic Land — Island", "({T}: Add {U}.)", "U").await;
        seed_card(&pool, "o-plains", "Plains", 0.0, "", "Basic Land — Plains", "({T}: Add {W}.)", "W").await;
        seed_card(&pool, "o-sol", "Sol Ring", 1.0, "{1}", "Artifact", "{T}: Add {C}{C}.", "").await;
        seed_card(&pool, "o-crypt", "Mana Vault", 1.0, "{1}", "Artifact", "{T}: Add {C}{C}{C}.", "").await;
        seed_card(&pool, "o-tutor", "Enlightened Tutor", 1.0, "{W}", "Instant", "Search your library for an artifact or enchantment card, reveal it, then shuffle and put that card on top.", "W").await;
        seed_card(&pool, "o-rhystic", "Rhystic Study", 3.0, "{2}{U}", "Enchantment", "Whenever an opponent casts a spell, you may draw a card unless that player pays {1}.", "U").await;
        seed_card(&pool, "o-force", "Force of Will", 5.0, "{3}{U}{U}", "Instant", "You may pay 1 life and exile a blue card from your hand rather than pay this spell's mana cost.\nCounter target spell.", "U").await;
        seed_card(&pool, "o-swords", "Swords to Plowshares", 1.0, "{W}", "Instant", "Exile target creature. Its controller gains life equal to its power.", "W").await;
        seed_card(&pool, "o-bear", "Grizzly Bears", 2.0, "{1}{W}", "Creature — Bear", "", "W").await;

        let weak_cards = json!([
            { "oracle_id": "o-cmd", "name": "Test Legend", "qty": 1, "board": "commander" },
            { "oracle_id": "o-bear", "name": "Grizzly Bears", "qty": 1, "board": "main" },
            { "oracle_id": "o-island", "name": "Island", "qty": 18, "board": "main" },
            { "oracle_id": "o-plains", "name": "Plains", "qty": 18, "board": "main" }
        ]);
        let strong_cards = json!([
            { "oracle_id": "o-cmd", "name": "Test Legend", "qty": 1, "board": "commander" },
            { "oracle_id": "o-sol", "name": "Sol Ring", "qty": 1, "board": "main" },
            { "oracle_id": "o-crypt", "name": "Mana Vault", "qty": 1, "board": "main" },
            { "oracle_id": "o-tutor", "name": "Enlightened Tutor", "qty": 1, "board": "main" },
            { "oracle_id": "o-rhystic", "name": "Rhystic Study", "qty": 1, "board": "main" },
            { "oracle_id": "o-force", "name": "Force of Will", "qty": 1, "board": "main" },
            { "oracle_id": "o-swords", "name": "Swords to Plowshares", "qty": 1, "board": "main" },
            { "oracle_id": "o-island", "name": "Island", "qty": 18, "board": "main" },
            { "oracle_id": "o-plains", "name": "Plains", "qty": 18, "board": "main" }
        ]);

        // Alice creates a deck (weak list) and a stronger configuration of it, plus a private deck.
        let (s, main_made) = send(&app, Method::POST, "/api/decks", Some(&alice_token), Some(json!({ "name": "Legend Deck", "cards": weak_cards, "visibility": "public" }))).await;
        assert_eq!(s, StatusCode::OK, "{main_made}");
        let main_id = main_made["id"].as_str().unwrap().to_string();
        let main_v1: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&main_id).fetch_one(&pool).await.unwrap();

        let (s, cfg_made) = send(&app, Method::POST, &format!("/api/decks/{main_id}/configurations"), Some(&alice_token), Some(json!({ "configuration": "bracket 4", "op_id": "cfg1" }))).await;
        assert_eq!(s, StatusCode::OK, "{cfg_made}");
        let cfg_id = cfg_made["id"].as_str().unwrap().to_string();
        let (s, _) = send(&app, Method::PUT, &format!("/api/decks/{cfg_id}"), Some(&alice_token), Some(json!({ "cards": strong_cards }))).await;
        assert_eq!(s, StatusCode::OK);
        let (s, _) = send(&app, Method::PATCH, &format!("/api/decks/{cfg_id}"), Some(&alice_token), Some(json!({ "visibility": "public" }))).await;
        assert_eq!(s, StatusCode::OK);

        let (s, priv_made) = send(&app, Method::POST, "/api/decks", Some(&alice_token), Some(json!({ "name": "Secret Brew", "cards": strong_cards, "visibility": "private" }))).await;
        assert_eq!(s, StatusCode::OK, "{priv_made}");
        let priv_id = priv_made["id"].as_str().unwrap().to_string();
        let priv_version: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&priv_id).fetch_one(&pool).await.unwrap();

        // 1. GET /api/decks: main and configuration each carry their own exact power, matching /analysis.
        let (s, list) = send(&app, Method::GET, "/api/decks", Some(&alice_token), None).await;
        assert_eq!(s, StatusCode::OK, "{list}");
        let arr = list.as_array().unwrap();
        let main_row = arr.iter().find(|d| d["id"] == main_id).unwrap();
        let cfg_row = arr.iter().find(|d| d["id"] == cfg_id).unwrap();
        let main_p = main_row["power"]["power"].as_f64().unwrap();
        let cfg_p = cfg_row["power"]["power"].as_f64().unwrap();
        assert!(cfg_p > main_p, "upgraded config ({cfg_p}) should read stronger than weak main ({main_p})");

        let (s, analysis_body) = send(&app, Method::GET, &format!("/api/decks/{cfg_id}/analysis"), Some(&alice_token), None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(cfg_row["power"]["power"], analysis_body["current"]["power"]);
        assert_eq!(cfg_row["power"]["margin"], analysis_body["current"]["margin"]);
        assert_eq!(cfg_row["power"]["plays_like"], analysis_body["current"]["bracket"]["plays_like"]);

        // 2. GET /api/people/alice/decks: Bob sees public decks + configs with power, never Alice's private deck.
        let (s, profile) = send(&app, Method::GET, "/api/people/alice/decks", Some(&bob_token), None).await;
        assert_eq!(s, StatusCode::OK, "{profile}");
        let p_arr = profile.as_array().unwrap();
        assert_eq!(p_arr.len(), 2, "only public main + public config: {p_arr:?}");
        assert!(p_arr.iter().all(|d| d["name"] != "Secret Brew"));
        let p_main = p_arr.iter().find(|d| d["name"] == "Legend Deck").unwrap();
        let p_cfg = p_arr.iter().find(|d| d["name"] == "Legend Deck (bracket 4)").unwrap();
        assert_eq!(p_main["power"]["power"], main_row["power"]["power"]);
        assert_eq!(p_cfg["power"]["power"], cfg_row["power"]["power"]);

        // 3. GET /api/precons: stock precon exposes power computed from stock list alone.
        sqlx::query(
            "INSERT INTO precons (id, lab_id, name, set_code, commanders, color_identity, cards, notes, source, content_sha256, imported_at)
             VALUES ('test-precon', 'test-precon', 'Test Precon', 'TST', '[\"Test Legend\"]', 'WU', ?, '[]', 'test', 'sha-test', '2026-12-01T00:00:00Z')",
        )
        .bind(weak_cards.to_string())
        .execute(&pool)
        .await
        .unwrap();
        let (s, precons) = send(&app, Method::GET, "/api/precons", Some(&bob_token), None).await;
        assert_eq!(s, StatusCode::OK, "{precons}");
        let precon_row = precons["precons"].as_array().unwrap().iter().find(|p| p["id"] == "test-precon").unwrap();
        assert_eq!(precon_row["power"]["power"], main_row["power"]["power"]);

        // 4. GET /api/games/{id}: strict owner isolation on seat deck_power.
        // Upgrade Alice's public main deck so main_v1 is now a superseded historical version.
        let (s, _) = send(&app, Method::PUT, &format!("/api/decks/{main_id}"), Some(&alice_token), Some(json!({ "cards": strong_cards }))).await;
        assert_eq!(s, StatusCode::OK);
        let main_v2: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&main_id).fetch_one(&pool).await.unwrap();
        assert_ne!(main_v1, main_v2);

        // Playgroup with Alice and Bob.
        sqlx::query("INSERT INTO playgroups (id, name, owner_id, join_code, created_at) VALUES ('pg1', 'Pod', ?, 'POD123', '2026-12-01T00:00:00Z')")
            .bind(&alice)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO playgroup_members (id, playgroup_id, user_id, created_at) VALUES ('m-alice', 'pg1', ?, '2026-12-01T00:00:00Z'), ('m-bob', 'pg1', ?, '2026-12-01T00:00:00Z')")
            .bind(&alice)
            .bind(&bob)
            .execute(&pool)
            .await
            .unwrap();

        // Game 1: Alice plays her private deck (seat 0) and lends her superseded historical version (seat 1) and current public version (seat 2).
        let game_id = "11111111-1111-4111-8111-111111111111";
        let (s, created) = send(&app, Method::POST, "/api/games", Some(&alice_token), Some(json!({
            "id": game_id,
            "playgroup_id": "pg1",
            "seats": [
                { "seat": 0, "member_id": "m-alice", "deck_version_id": priv_version, "commander_name": "Test Legend" },
                { "seat": 1, "guest_name": "Guest Old", "deck_version_id": main_v1, "commander_name": "Test Legend" },
                { "seat": 2, "guest_name": "Guest Public", "deck_version_id": main_v2, "commander_name": "Test Legend" },
                { "seat": 3, "member_id": "m-bob", "commander_name": "Test Legend" }
            ]
        }))).await;
        assert_eq!(s, StatusCode::OK, "{created}");

        // Alice (owner of all three versions) gets exact version power for every seat she owns (historical v1 < upgraded v2!).
        let (s, alice_view) = send(&app, Method::GET, &format!("/api/games/{game_id}"), Some(&alice_token), None).await;
        assert_eq!(s, StatusCode::OK, "{alice_view}");
        let a_seats = alice_view["seats"].as_array().unwrap();
        assert_eq!(a_seats[0]["deck_power"]["power"], cfg_row["power"]["power"]);
        assert_eq!(a_seats[1]["deck_power"]["power"], main_row["power"]["power"], "historical v1 keeps v1 power, not upgraded v2");
        assert_eq!(a_seats[2]["deck_power"]["power"], cfg_row["power"]["power"]);
        assert!(a_seats[3].get("deck_power").is_none());

        // Bob (playgroup member, not deck owner) sees ONLY current public version (seat 2); private deck (seat 0) and historical superseded version (seat 1) are withheld.
        let (s, bob_view) = send(&app, Method::GET, &format!("/api/games/{game_id}"), Some(&bob_token), None).await;
        assert_eq!(s, StatusCode::OK, "{bob_view}");
        let b_seats = bob_view["seats"].as_array().unwrap();
        assert!(b_seats[0].get("deck_power").is_none(), "private deck power must never leak to another player: {b_seats:?}");
        assert!(b_seats[1].get("deck_power").is_none(), "superseded historical version must not leak to another player: {b_seats:?}");
        assert_eq!(b_seats[2]["deck_power"]["power"], cfg_row["power"]["power"], "current public version is readable");
        assert!(b_seats[3].get("deck_power").is_none());

        // List endpoint /api/games omits deck_power to keep game lists lean.
        let (s, games_list) = send(&app, Method::GET, "/api/games", Some(&alice_token), None).await;
        assert_eq!(s, StatusCode::OK);
        assert!(games_list[0]["seats"][0].get("deck_power").is_none());

        // Mid-game "seat" events carrying deckPower for a private deck are visible to its owner
        // and stripped for another playgroup member who cannot read that deck version.
        let (s, ev_res) = send(&app, Method::POST, &format!("/api/games/{game_id}/events"), Some(&alice_token), Some(json!([
            {
                "seq": 1,
                "actor_seat": 0,
                "kind": "seat",
                "payload": {
                    "type": "seat",
                    "seat": 0,
                    "commanderName": "Test Legend",
                    "deckVersionId": priv_version,
                    "deckPower": { "power": 7.5, "margin": 0.7, "powerBracket": 3, "playsLike": [3, 3], "label": "Upgraded" }
                }
            }
        ]))).await;
        assert_eq!(s, StatusCode::OK, "{ev_res}");
        let (_, alice_after) = send(&app, Method::GET, &format!("/api/games/{game_id}"), Some(&alice_token), None).await;
        assert!(alice_after["events"][0]["payload"].get("deckPower").is_some(), "owner keeps seat event deckPower");
        let (_, bob_after) = send(&app, Method::GET, &format!("/api/games/{game_id}"), Some(&bob_token), None).await;
        assert!(bob_after["events"][0]["payload"].get("deckPower").is_none(), "private seat event deckPower must be stripped for non-owner");

        // An account with no handle treats visibility='public' decks as link-only: never leak deck_power on /api/games/{id}.
        sqlx::query("UPDATE users SET handle = NULL WHERE id = ?").bind(&alice).execute(&pool).await.unwrap();
        let (_, bob_no_handle) = send(&app, Method::GET, &format!("/api/games/{game_id}"), Some(&bob_token), None).await;
        assert!(bob_no_handle["seats"][2].get("deck_power").is_none(), "handle-less user's public deck is link-only and must not expose deck_power");

        // 5. Stock precon persistence on games: seat with precon_id restores exact stock precon power on /api/games/{id},
        // and a seat with a saved deck_version_id never falls back to precon_id.
        let precon_game = "22222222-2222-4222-8222-222222222222";
        let (s, p_created) = send(&app, Method::POST, "/api/games", Some(&alice_token), Some(json!({
            "id": precon_game,
            "playgroup_id": "pg1",
            "seats": [
                { "seat": 0, "member_id": "m-alice", "deck_version_id": main_v2, "precon_id": "test-precon", "commander_name": "Test Legend" },
                { "seat": 1, "member_id": "m-bob", "precon_id": "test-precon", "deck_label": "Test Precon", "commander_name": "Test Legend" },
                { "seat": 2, "guest_name": "Unknown Precon", "precon_id": "no-such-precon", "commander_name": "Test Legend" }
            ]
        }))).await;
        assert_eq!(s, StatusCode::OK, "{p_created}");
        let (s, p_view) = send(&app, Method::GET, &format!("/api/games/{precon_game}"), Some(&bob_token), None).await;
        assert_eq!(s, StatusCode::OK, "{p_view}");
        let p_seats = p_view["seats"].as_array().unwrap();
        assert!(p_seats[0].get("precon_id").is_none(), "saved deck_version_id drops precon_id");
        assert_eq!(p_seats[1]["precon_id"], "test-precon");
        assert_eq!(p_seats[1]["deck_power"]["power"], precon_row["power"]["power"], "stock precon restores its exact power on resume");
        assert!(p_seats[2].get("precon_id").is_none(), "unknown precon_id is dropped");
        assert!(p_seats[2].get("deck_power").is_none());

        // 6. Retry equivalence after account deletion scrubs a "seat" event:
        // Bob hosts a game in the playgroup where Alice switched to her private deck; Alice's
        // account is then deleted (scrubbing deckVersionId & deckPower from the retained event).
        // Bob's phone retrying the original upload must succeed (not 409), while a genuinely
        // different event at the same seq still fails with 409, and a late upload referencing
        // the deleted version is stored scrubbed.
        let retry_game = "33333333-3333-4333-8333-333333333333";
        let seat_ev = json!({
            "seq": 1,
            "actor_seat": 1,
            "kind": "seat",
            "created_at": "2026-12-14T19:00:00Z",
            "payload": {
                "type": "seat",
                "seat": 1,
                "commanderName": "Test Legend",
                "deckVersionId": priv_version,
                "deckPower": { "power": 7.5, "margin": 0.7, "powerBracket": 3, "playsLike": [3, 3], "label": "Upgraded" }
            }
        });
        let (s, r_created) = send(&app, Method::POST, "/api/games", Some(&bob_token), Some(json!({
            "id": retry_game,
            "playgroup_id": "pg1",
            "seats": [
                { "seat": 0, "member_id": "m-bob", "commander_name": "Test Legend" },
                { "seat": 1, "member_id": "m-alice", "commander_name": "Test Legend" }
            ],
            "events": [seat_ev]
        }))).await;
        assert_eq!(s, StatusCode::OK, "{r_created}");

        let mut tx = pool.begin().await.unwrap();
        crate::admin::delete::delete_rows(&mut tx, &alice).await.unwrap();
        tx.commit().await.unwrap();

        // Exact retry of the original seat event succeeds after scrubbing.
        let (s, retry_ok) = send(&app, Method::POST, &format!("/api/games/{retry_game}/events"), Some(&bob_token), Some(json!([seat_ev]))).await;
        assert_eq!(s, StatusCode::OK, "retrying scrubbed seat event must succeed: {retry_ok}");

        // A genuinely different seat event at seq 1 is still rejected with 409.
        let mut altered = seat_ev.clone();
        altered["payload"]["commanderName"] = json!("Different Commander");
        let (s, _) = send(&app, Method::POST, &format!("/api/games/{retry_game}/events"), Some(&bob_token), Some(json!([altered]))).await;
        assert_eq!(s, StatusCode::CONFLICT);

        // A late-arriving seat event at seq 2 referencing the deleted version is stored scrubbed.
        let mut late_ev = seat_ev.clone();
        late_ev["seq"] = json!(2);
        let (s, late_ok) = send(&app, Method::POST, &format!("/api/games/{retry_game}/events"), Some(&bob_token), Some(json!([late_ev]))).await;
        assert_eq!(s, StatusCode::OK, "{late_ok}");
        let stored_payloads: Vec<String> = sqlx::query_scalar("SELECT payload FROM game_events WHERE game_id = ? ORDER BY seq")
            .bind(retry_game)
            .fetch_all(&pool)
            .await
            .unwrap();
        for raw in stored_payloads {
            let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert!(v.get("deckVersionId").is_none(), "deleted deckVersionId must be scrubbed: {v}");
            assert!(v.get("deckPower").is_none(), "deleted deckPower must be scrubbed: {v}");
        }
    }
}
