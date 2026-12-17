//! Card snapshots, deck/precon loading, and click-to-scan resolution for Tabletop rooms.

use crate::cards::Ruling;
use crate::decks::{Board, DeckCard};
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::{HashMap, HashSet};

pub const MAX_DECK_CARDS: usize = 250;
pub const MAX_CANDIDATES: usize = 10;
const MAX_RAW_LIST_BYTES: usize = 64 * 1024;
const DECK_PRIOR_MIN_SCORE: f32 = 0.50;
const DECK_PRIOR_MAX_GAP: f32 = 0.14;

const CARD_SNAP_SELECT: &str = "SELECT oracle_id, name, mana_cost, cmc, type_line, oracle_text, \
    colors, color_identity, power, toughness, loyalty, layout, image_normal, image_small, \
    image_art_crop, back_image_normal, artist FROM cards";

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, PartialEq)]
pub struct CardSnap {
    pub oracle_id: String,
    pub name: String,
    pub mana_cost: Option<String>,
    pub cmc: f64,
    pub type_line: String,
    pub oracle_text: String,
    pub colors: String,
    pub color_identity: String,
    pub power: Option<String>,
    pub toughness: Option<String>,
    pub loyalty: Option<String>,
    pub layout: Option<String>,
    pub image_normal: Option<String>,
    pub image_small: Option<String>,
    pub image_art_crop: Option<String>,
    pub back_image_normal: Option<String>,
    pub artist: Option<String>,
}

impl CardSnap {
    pub fn face_down_redacted() -> Self {
        Self {
            oracle_id: String::new(),
            name: "Face-down card".into(),
            mana_cost: None,
            cmc: 0.0,
            type_line: "Creature".into(),
            oracle_text: String::new(),
            colors: String::new(),
            color_identity: String::new(),
            power: Some("2".into()),
            toughness: Some("2".into()),
            loyalty: None,
            layout: None,
            image_normal: None,
            image_small: None,
            image_art_crop: None,
            back_image_normal: None,
            artist: None,
        }
    }

    pub fn custom_token(name: String, pt: Option<&str>) -> Self {
        let (power, toughness) = match pt.and_then(|s| s.trim().split_once('/')) {
            Some((p, t)) if !p.trim().is_empty() && !t.trim().is_empty() => (
                Some(p.trim().chars().take(12).collect()),
                Some(t.trim().chars().take(12).collect()),
            ),
            _ => (None, None),
        };
        Self {
            oracle_id: String::new(),
            name,
            mana_cost: None,
            cmc: 0.0,
            type_line: "Token".into(),
            oracle_text: String::new(),
            colors: String::new(),
            color_identity: String::new(),
            power,
            toughness,
            loyalty: None,
            layout: Some("token".into()),
            image_normal: None,
            image_small: None,
            image_art_crop: None,
            back_image_normal: None,
            artist: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct DeckSource {
    pub deck_id: Option<String>,
    pub version_id: Option<String>,
    pub precon_id: Option<String>,
    pub raw_list: Option<String>,
    pub deck_name: Option<String>,
}

impl DeckSource {
    pub fn has_any(&self) -> bool {
        self.deck_id.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self.precon_id.as_deref().is_some_and(|s| !s.trim().is_empty())
            || self.raw_list.as_deref().is_some_and(|s| !s.trim().is_empty())
    }
}

#[derive(Debug, Clone)]
pub struct LoadedSeatDeck {
    pub deck_owner_id: Option<String>,
    pub deck_is_private: bool,
    pub deck_id: Option<String>,
    pub deck_version_id: Option<String>,
    pub deck_name: String,
    pub commander_names: Vec<String>,
    pub commander_art: Option<String>,
    pub commander_artist: Option<String>,
    pub color_identity: String,
    pub private_oracles: HashSet<String>,
    pub commanders: Vec<CardSnap>,
    pub main: Vec<CardSnap>,
    pub unknown: Vec<String>,
}

pub fn clean_short_text(raw: &str, max_chars: usize) -> String {
    raw.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(max_chars).collect()
}

fn wubrg_identity(cards: &[CardSnap]) -> String {
    let mut has = [false; 5];
    for c in cards {
        for ch in c.color_identity.chars() {
            match ch {
                'W' => has[0] = true,
                'U' => has[1] = true,
                'B' => has[2] = true,
                'R' => has[3] = true,
                'G' => has[4] = true,
                _ => {}
            }
        }
    }
    ['W', 'U', 'B', 'R', 'G']
        .into_iter()
        .zip(has)
        .filter_map(|(ch, on)| on.then_some(ch))
        .collect()
}

async fn load_snaps_by_oracle(pool: &SqlitePool, oracle_ids: &[&str]) -> AppResult<HashMap<String, CardSnap>> {
    if oracle_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let json_ids = serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?;
    let rows: Vec<CardSnap> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{CARD_SNAP_SELECT} WHERE oracle_id IN (SELECT value FROM json_each(?))"
    )))
    .bind(json_ids)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|c| (c.oracle_id.clone(), c)).collect())
}

pub async fn lookup_card_snap(pool: &SqlitePool, oracle_id: &str) -> AppResult<CardSnap> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!("{CARD_SNAP_SELECT} WHERE oracle_id = ?")))
        .bind(oracle_id)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("card"))
}

pub async fn load_deck_for_seat(
    pool: &SqlitePool,
    caller_user_id: Option<&str>,
    src: &DeckSource,
    is_commander_format: bool,
) -> AppResult<LoadedSeatDeck> {
    let (deck_owner_id, deck_is_private, deck_id, deck_version_id, mut deck_name, deck_cards, precon_identity, unknown) =
        if let Some(did) = src.deck_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            #[derive(sqlx::FromRow)]
            struct DeckMeta {
                owner_id: String,
                name: String,
                current_version_id: Option<String>,
                visibility: String,
                archived: i64,
                taken_down_at: Option<String>,
                owner_disabled: bool,
            }
            let meta: DeckMeta = sqlx::query_as(
                "SELECT d.owner_id, d.name, d.current_version_id, d.visibility, d.archived, d.taken_down_at,
                        u.disabled_at IS NOT NULL AS owner_disabled
                   FROM decks d
                   JOIN users u ON u.id = d.owner_id
                  WHERE d.id = ?",
            )
            .bind(did)
            .fetch_optional(pool)
            .await?
            .ok_or(AppError::NotFound("deck"))?;
            let is_owner = caller_user_id == Some(meta.owner_id.as_str());
            let deck_not_public = meta.visibility != "public"
                || meta.archived != 0
                || meta.taken_down_at.is_some()
                || meta.owner_disabled;
            if !is_owner && deck_not_public {
                return Err(AppError::NotFound("deck"));
            }
            let vid = match src.version_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(v) => {
                    if !is_owner && meta.current_version_id.as_deref() != Some(v) {
                        return Err(AppError::NotFound("deck version"));
                    }
                    let owns_v: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM deck_versions WHERE id = ? AND deck_id = ?)")
                        .bind(v)
                        .bind(did)
                        .fetch_one(pool)
                        .await?;
                    if !owns_v {
                        return Err(AppError::NotFound("deck version"));
                    }
                    v.to_string()
                }
                None => meta
                    .current_version_id
                    .clone()
                    .ok_or_else(|| AppError::bad("That deck doesn't have a saved card list yet."))?,
            };
            let is_private = deck_not_public || meta.current_version_id.as_deref() != Some(vid.as_str());
            let cards = crate::decks::load_version_cards(pool, &vid).await?;
            (Some(meta.owner_id), is_private, Some(did.to_string()), Some(vid), meta.name, cards, None, Vec::new())
        } else if let Some(pid) = src.precon_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let (name, identity, raw_cards): (String, String, String) =
                sqlx::query_as("SELECT name, color_identity, cards FROM precons WHERE id = ?")
                    .bind(pid)
                    .fetch_optional(pool)
                    .await?
                    .ok_or(AppError::NotFound("precon"))?;
            let mut parsed: Vec<crate::lab::PreconCard> = serde_json::from_str(&raw_cards).map_err(anyhow::Error::from)?;
            let missing: Vec<String> = parsed.iter().filter(|c| c.oracle_id.is_none()).map(|c| c.name.clone()).collect();
            if !missing.is_empty() {
                let resolved = crate::cards::resolve_names(pool, &missing).await?;
                for c in &mut parsed {
                    if c.oracle_id.is_none() {
                        c.oracle_id = resolved.get(&c.name).cloned();
                    }
                }
            }
            let cards: Vec<DeckCard> = parsed
                .into_iter()
                .filter_map(|c| {
                    c.oracle_id.map(|oid| DeckCard {
                        oracle_id: oid,
                        name: c.name,
                        qty: i64::from(c.qty),
                        board: c.board,
                    })
                })
                .collect();
            (caller_user_id.map(str::to_string), false, Some(format!("precon:{pid}")), None, name, cards, Some(identity), Vec::new())
        } else if let Some(raw) = src.raw_list.as_deref().filter(|s| !s.trim().is_empty()) {
            if raw.len() > MAX_RAW_LIST_BYTES {
                return Err(AppError::bad("That deck list is too large."));
            }
            let lines = crate::decks::capped_lines(crate::decks::parse_list(raw, is_commander_format))?;
            let parsed = crate::decks::resolve(pool, lines).await?;
            let label = src
                .deck_name
                .as_deref()
                .map(|s| clean_short_text(s, 80))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Pasted deck".into());
            (caller_user_id.map(str::to_string), caller_user_id.is_some(), None, None, label, parsed.cards, None, parsed.unknown)
        } else {
            return Err(AppError::bad("Choose a deck, precon, or paste a list."));
        };

    let active_cards: Vec<&DeckCard> = deck_cards.iter().filter(|c| c.board != Board::Side && c.qty > 0).collect();
    let total_qty: i64 = active_cards.iter().map(|c| c.qty).sum();
    if total_qty <= 0 {
        return Err(AppError::bad("No recognized cards were found in that deck."));
    }
    if total_qty as usize > MAX_DECK_CARDS {
        return Err(AppError::bad(format!("Tabletop seats hold up to {MAX_DECK_CARDS} cards.")));
    }

    let oracle_ids: Vec<&str> = active_cards.iter().map(|c| c.oracle_id.as_str()).collect();
    let snaps = load_snaps_by_oracle(pool, &oracle_ids).await?;

    let mut private_oracles = HashSet::new();
    let mut commanders = Vec::new();
    let mut main = Vec::new();
    for entry in active_cards {
        let Some(snap) = snaps.get(&entry.oracle_id) else {
            continue;
        };
        private_oracles.insert(snap.oracle_id.clone());
        let target = match entry.board {
            Board::Commander => &mut commanders,
            Board::Main => &mut main,
            Board::Side => continue,
        };
        for _ in 0..entry.qty {
            target.push(snap.clone());
        }
    }
    if commanders.is_empty() && main.is_empty() {
        return Err(AppError::bad("No recognized cards were found in that deck."));
    }
    if let Some(custom_name) = src.deck_name.as_deref().map(|s| clean_short_text(s, 80)).filter(|s| !s.is_empty())
        && deck_id.is_none()
    {
        deck_name = custom_name;
    }

    let commander_names: Vec<String> = commanders.iter().map(|c| c.name.clone()).collect();
    let lead = commanders.first();
    let commander_art = lead.and_then(|c| c.image_art_crop.clone().or_else(|| c.image_normal.clone()));
    let commander_artist = lead.and_then(|c| c.artist.clone());
    let color_identity = precon_identity.unwrap_or_else(|| {
        if !commanders.is_empty() {
            wubrg_identity(&commanders)
        } else {
            wubrg_identity(&main)
        }
    });

    Ok(LoadedSeatDeck {
        deck_owner_id,
        deck_is_private,
        deck_id,
        deck_version_id,
        deck_name,
        commander_names,
        commander_art,
        commander_artist,
        color_identity,
        private_oracles,
        commanders,
        main,
        unknown,
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScanCandidate {
    pub scryfall_id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub score: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedCard {
    pub card: CardSnap,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scryfall_id: Option<String>,
    pub score: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rulings: Option<Vec<Ruling>>,
}

#[derive(Debug, sqlx::FromRow)]
struct PrintingArtRow {
    oracle_id: String,
    image_normal: Option<String>,
    image_small: Option<String>,
    back_image_normal: Option<String>,
    artist: Option<String>,
}

fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

pub async fn resolve_scan(
    pool: &SqlitePool,
    seat_oracles: Option<&HashSet<String>>,
    candidates: &[ScanCandidate],
    query: Option<&str>,
) -> AppResult<(Option<ResolvedCard>, Vec<ResolvedCard>)> {
    let rulings_loaded = crate::cards::import::current_import_date(pool, "rulings").await?.is_some();

    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        let q = clean_short_text(q, 120);
        if q.is_empty() {
            return Ok((None, Vec::new()));
        }
        let esc = escape_like(&q);
        let prefix = format!("{esc}%");
        let contains = format!("%{esc}%");
        let rows: Vec<CardSnap> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{CARD_SNAP_SELECT}
             WHERE name LIKE ?1 ESCAPE '\\'
             ORDER BY
               CASE WHEN LOWER(name) = LOWER(?2) THEN 0
                    WHEN LOWER(name) LIKE LOWER(?3) ESCAPE '\\' THEN 1
                    ELSE 2 END,
               CASE WHEN IFNULL(layout,'') IN ('token','double_faced_token','emblem','art_series') THEN 1 ELSE 0 END,
               IFNULL(edhrec_rank, 1000000000),
               name
             LIMIT 12"
        )))
        .bind(&contains)
        .bind(&q)
        .bind(&prefix)
        .fetch_all(pool)
        .await?;

        let mut matches: Vec<ResolvedCard> = rows
            .into_iter()
            .enumerate()
            .map(|(i, card)| ResolvedCard {
                card,
                scryfall_id: None,
                score: if i == 0 { 1.0 } else { 0.9 },
                rulings: None,
            })
            .collect();
        if let Some(first) = matches.first_mut() && rulings_loaded {
            first.rulings = Some(crate::cards::rulings_for(pool, &first.card.oracle_id).await?);
        }
        let best = matches.first().cloned();
        return Ok((best, matches));
    }

    let mut entries: Vec<(String, Option<String>, Option<PrintingArtRow>, f32)> = Vec::new();
    let mut name_fallbacks: Vec<String> = Vec::new();

    for c in candidates.iter().take(MAX_CANDIDATES) {
        let score = if c.score.is_finite() { c.score.clamp(0.0, 2.0) } else { 0.0 };
        let mut printing_art: Option<PrintingArtRow> = None;
        let mut sid_clean: Option<String> = None;
        if let Some(raw_sid) = c.scryfall_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let base = raw_sid.strip_suffix("-1").unwrap_or(raw_sid);
            sid_clean = Some(raw_sid.to_string());
            printing_art = sqlx::query_as::<_, PrintingArtRow>(
                "SELECT oracle_id, image_normal, image_small, back_image_normal, artist FROM printings WHERE scryfall_id = ?",
            )
            .bind(base)
            .fetch_optional(pool)
            .await?;
        }
        if let Some(pa) = printing_art {
            entries.push((pa.oracle_id.clone(), sid_clean, Some(pa), score));
        } else if let Some(name) = c.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            name_fallbacks.push(name.to_string());
            entries.push((format!("__name__:{name}"), sid_clean, None, score));
        }
    }

    if !name_fallbacks.is_empty() {
        let resolved_names = crate::cards::resolve_names(pool, &name_fallbacks).await?;
        for entry in &mut entries {
            if let Some(name) = entry.0.strip_prefix("__name__:") {
                if let Some(oid) = resolved_names.get(name) {
                    entry.0 = oid.clone();
                } else {
                    entry.0.clear();
                }
            }
        }
    }

    entries.retain(|(oid, ..)| !oid.is_empty());
    let oracle_ids: Vec<&str> = entries.iter().map(|(oid, ..)| oid.as_str()).collect();
    let snaps = load_snaps_by_oracle(pool, &oracle_ids).await?;

    let mut scored: Vec<(ResolvedCard, bool)> = Vec::new();
    let mut seen = HashSet::new();
    for (oid, sid, pa, score) in entries {
        if !seen.insert(oid.clone()) {
            continue;
        }
        let Some(mut card) = snaps.get(&oid).cloned() else {
            continue;
        };
        if let Some(pa) = pa {
            if let Some(img) = pa.image_normal {
                card.image_normal = Some(img);
            }
            if let Some(img) = pa.image_small {
                card.image_small = Some(img);
            }
            if let Some(img) = pa.back_image_normal {
                card.back_image_normal = Some(img);
            }
            if let Some(artist) = pa.artist {
                card.artist = Some(artist);
            }
        }
        let in_seat_deck = seat_oracles.is_some_and(|set| set.contains(&card.oracle_id));
        scored.push((
            ResolvedCard {
                card,
                scryfall_id: sid,
                score,
                rulings: None,
            },
            in_seat_deck,
        ));
    }

    scored.sort_by(|a, b| b.0.score.total_cmp(&a.0.score));

    // Private deck-prior tie-breaker kept server-side: promote a close-scoring match in that
    // seat's deck without ever exposing deck membership fields in responses.
    if let Some(top_score) = scored.first().map(|(r, _)| r.score) {
        if let Some(prior_idx) = scored
            .iter()
            .enumerate()
            .filter(|(_, (r, in_deck))| *in_deck && r.score >= DECK_PRIOR_MIN_SCORE && (top_score - r.score) <= DECK_PRIOR_MAX_GAP)
            .max_by(|(_, (a, _)), (_, (b, _))| a.score.total_cmp(&b.score))
            .map(|(idx, _)| idx)
        {
            if prior_idx != 0 {
                let promoted = scored.remove(prior_idx);
                scored.insert(0, promoted);
            }
        }
    }

    let mut resolved: Vec<ResolvedCard> = scored.into_iter().map(|(r, _)| r).collect();

    if let Some(first) = resolved.first_mut() && rulings_loaded {
        first.rulings = Some(crate::cards::rulings_for(pool, &first.card.oracle_id).await?);
    }

    let best = resolved.first().cloned();
    Ok((best, resolved))
}
