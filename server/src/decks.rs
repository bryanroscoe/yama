//! Decks: text import, immutable versions, Commander validation, and owned/needed against the collection.

use crate::auth::CurrentUser;
use crate::cards::{CARD_COLUMNS, Card, RELEASES_ON};
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::{new_id, now, sha256_hex};
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, SqliteConnection, SqlitePool};
use std::collections::{BTreeMap, HashMap};

pub mod cli;
pub mod spares;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/decks", get(list_decks).post(create_deck))
        .route("/api/decks/parse", post(parse_preview))
        .route("/api/decks/{id}", get(get_deck).put(save_version).patch(update_deck).delete(archive_deck))
        .route("/api/decks/{id}/versions", get(list_versions))
        .route("/api/decks/{id}/versions/{version}", get(get_version))
        .route("/api/decks/{id}/check", get(get_check).post(recheck))
        .route("/api/decks/{id}/results", get(results))
        .route("/api/decks/{id}/share-link", post(reset_share_link))
        .route("/api/decks/{id}/configurations", post(new_configuration))
        .route("/api/decks/{id}/use", post(use_list))
        .merge(spares::router())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Board {
    Commander,
    Main,
    Side,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeckCard {
    pub oracle_id: String,
    pub name: String,
    pub qty: i64,
    pub board: Board,
}

/// A card on a deck's Considering list (its maybeboard): thought about, not in the deck. The list
/// is kept with each saved version in `deck_versions.maybe`, apart from the version's cards, so
/// whatever reads a deck's cards (legality, stats, prices, exports, games, the lab) never sees it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MaybeCard {
    pub oracle_id: String,
    pub name: String,
    pub qty: i64,
}

/// A Considering list a client sent, made safe to store the way a deck's cards are
/// ([`checked_cards`]: known cards only, under their canonical names, merged, within the caps).
async fn checked_maybe(pool: &SqlitePool, maybe: Vec<MaybeCard>) -> AppResult<Vec<MaybeCard>> {
    let cards = maybe.into_iter().map(|m| DeckCard { oracle_id: m.oracle_id, name: m.name, qty: m.qty, board: Board::Side }).collect();
    Ok(checked_cards(pool, cards).await?.into_iter().map(|c| MaybeCard { oracle_id: c.oracle_id, name: c.name, qty: c.qty }).collect())
}

/// A pasted list's Considering (or Maybeboard) section apart from the rest of it, each as text
/// [`parse_list`] reads. `parse_list` itself files those lines in the sideboard, which is what
/// the callers that have nowhere else to keep them want; a new deck has the Considering list.
fn split_considering(text: &str) -> (String, String) {
    let (mut list, mut apart) = (String::new(), String::new());
    let mut considering = false;
    for raw in text.lines() {
        // A heading, read as `parse_list` reads one.
        let header = raw.trim().trim_start_matches("//").trim_start_matches('#').trim().trim_end_matches(':').to_lowercase();
        match header.split(['(', ' ']).next().unwrap_or("") {
            "maybeboard" | "considering" => {
                considering = true;
                continue;
            }
            "commander" | "commanders" | "deck" | "main" | "mainboard" | "maindeck" | "creatures" | "lands" | "spells" | "sideboard" | "side" => considering = false,
            _ => {}
        }
        let out = if considering { &mut apart } else { &mut list };
        out.push_str(raw);
        out.push('\n');
    }
    (list, apart)
}

/// Replace a saved version's Considering list; an empty one clears it.
async fn set_maybe<'e, E: sqlx::SqliteExecutor<'e>>(db: E, version_id: &str, maybe: &[MaybeCard]) -> AppResult<()> {
    let json = if maybe.is_empty() { None } else { Some(serde_json::to_string(maybe).map_err(anyhow::Error::from)?) };
    sqlx::query("UPDATE deck_versions SET maybe = ? WHERE id = ?").bind(json).bind(version_id).execute(db).await?;
    Ok(())
}

/// A saved version's Considering list.
async fn load_maybe(pool: &SqlitePool, version_id: &str) -> AppResult<Vec<MaybeCard>> {
    let json: Option<String> = sqlx::query_scalar("SELECT maybe FROM deck_versions WHERE id = ?").bind(version_id).fetch_one(pool).await?;
    Ok(match json {
        Some(json) => serde_json::from_str(&json).map_err(anyhow::Error::from)?,
        None => vec![],
    })
}

/// The most different cards one saved list may hold (the importer's limit, `deck_import`).
pub const MAX_DECK_ROWS: usize = 2_000;
/// The most copies of one card in a list.
pub const MAX_CARD_QTY: i64 = 1_000;
/// A deck's name and its folder, in characters.
pub const DECK_NAME_MAX: usize = 120;
/// A version's note, in characters.
const NOTE_MAX: usize = 500;
/// A deck's description, in characters.
pub const DESCRIPTION_MAX: usize = 2_000;

/// Card rows a client sent, made safe to store. Yama's own readers (`resolve`, the scanner, the
/// importer) build rows from card data; the editor and the import page send rows back, and a
/// request can be made by anything. So every row must name a card Yama knows by its oracle id and
/// takes that card's canonical name, never the one sent: analysis, legality and prices go by the
/// id, and a shared deck's page prints the name, so a row whose name differed from its id would
/// show one card and count as another. Unknown ids are refused with the names sent for them.
/// Rows for the same card on the same board are merged; counts and the number of rows are capped.
pub(crate) async fn checked_cards(pool: &SqlitePool, cards: Vec<DeckCard>) -> AppResult<Vec<DeckCard>> {
    if cards.len() > MAX_DECK_ROWS {
        return Err(AppError::bad(format!("a list can have at most {MAX_DECK_ROWS} different cards")));
    }
    if cards.iter().any(|c| !(1..=MAX_CARD_QTY).contains(&c.qty)) {
        return Err(AppError::bad(format!("each card needs between 1 and {MAX_CARD_QTY} copies")));
    }
    let ids: Vec<&str> = cards.iter().map(|c| c.oracle_id.as_str()).collect();
    let names: HashMap<String, String> = sqlx::query_as("SELECT oracle_id, name FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect();
    let mut out: Vec<DeckCard> = Vec::with_capacity(cards.len());
    let mut unknown: Vec<String> = Vec::new();
    for c in cards {
        let Some(name) = names.get(&c.oracle_id) else {
            // Named back as sent (shortened), so the page can say which rows to fix.
            unknown.push(c.name.chars().take(200).collect());
            continue;
        };
        if let Some(existing) = out.iter_mut().find(|o| o.oracle_id == c.oracle_id && o.board == c.board) {
            existing.qty += c.qty;
        } else {
            out.push(DeckCard { name: name.clone(), ..c });
        }
    }
    if !unknown.is_empty() {
        unknown.truncate(50);
        return Err(AppError::Invalid {
            message: "this list has cards Yama doesn't know; read the list again and save".into(),
            details: serde_json::json!({ "unknown": unknown }),
        });
    }
    within_caps(&out)?;
    Ok(out)
}

/// The caps on a list as it will be stored, whichever way its rows were read: how many
/// different cards, and how many copies of one card over all its boards.
pub(crate) fn within_caps(cards: &[DeckCard]) -> AppResult<()> {
    if cards.len() > MAX_DECK_ROWS {
        return Err(AppError::bad(format!("a list can have at most {MAX_DECK_ROWS} different cards")));
    }
    let mut copies: HashMap<&str, i64> = HashMap::new();
    for c in cards {
        let n = copies.entry(c.oracle_id.as_str()).or_insert(0);
        *n = n.saturating_add(c.qty);
        if c.qty < 1 || *n > MAX_CARD_QTY {
            return Err(AppError::bad(format!("each card needs between 1 and {MAX_CARD_QTY} copies")));
        }
    }
    Ok(())
}

/// Parsed lines within the same caps, before any is looked up (`resolve` asks the database about
/// each line, and adds up the copies of a card named twice, so its result goes through
/// `within_caps` as well).
pub(crate) fn capped_lines(lines: Vec<ParsedLine>) -> AppResult<Vec<ParsedLine>> {
    if lines.len() > MAX_DECK_ROWS {
        return Err(AppError::bad(format!("a list can have at most {MAX_DECK_ROWS} lines")));
    }
    if lines.iter().any(|l| l.qty > MAX_CARD_QTY) {
        return Err(AppError::bad(format!("a line can have at most {MAX_CARD_QTY} copies")));
    }
    Ok(lines)
}

// ── parsing ────────────────────────────────────────────────────────────────

#[derive(Debug, PartialEq)]
pub struct ParsedLine {
    pub qty: i64,
    pub name: String,
    pub board: Board,
}

/// Parse a deck list. Understands `1 Name`, `1x Name`, Arena/Moxfield `1 Name (SET) 123 *F*`,
/// section headers (`Commander`, `Deck`, `Sideboard`, `// Commander`), and comments.
/// With no Commander section, `first_is_commander` makes the first card the commander
/// (the convention in Bryan's commander-decks lists). A blank line after the Commander section's
/// cards ends it, so a hand-typed list with no `Deck` heading doesn't make every card a commander.
/// A list that names its main deck further down (`Deck`, `Main`, `Mainboard`, `Maindeck`) says
/// itself where the commanders end: there a blank line ends nothing, and two partners with a
/// blank line between them both lead.
/// A count may follow the name instead of leading it (`Sol Ring x2`), straight after the name:
/// after a set code or a marker (`Sol Ring (C21) x2`, `Forest *F* x2`) it is not a count.
/// The web's list reader (packages/core/src/decklist.ts) and the import's
/// (`deck_import::formats::parse_text`) follow the same two rules.
pub fn parse_list(text: &str, first_is_commander: bool) -> Vec<ParsedLine> {
    // A count written after a card's name ("x2"), if `word` is one.
    fn trailing_count(word: &str) -> Option<i64> {
        let digits = word.strip_prefix(['x', 'X'])?;
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        digits.parse().ok()
    }
    // The heading a line is, if it is one: its first word in lower case, without comment marks
    // or a colon ("// Commander", "Deck (99)", "SIDEBOARD:").
    fn heading(line: &str) -> String {
        let header = line.trim_start_matches("//").trim_start_matches('#').trim().trim_end_matches(':').to_lowercase();
        header.split(['(', ' ']).next().unwrap_or("").to_string()
    }
    // The last line that names the main deck itself (not a group of it, such as "Lands"): no
    // blank line before it ends the Commander section.
    let last_deck_heading =
        text.lines().enumerate().filter(|(_, raw)| matches!(heading(raw.trim()).as_str(), "deck" | "main" | "mainboard" | "maindeck")).map(|(i, _)| i).last();
    let mut out = Vec::new();
    let mut board = Board::Main;
    let mut saw_commander_section = false;
    // Cards read under the Commander heading since it was last seen.
    let mut commander_cards = 0;
    for (i, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            // The commander, a blank line, then the deck with no heading of its own.
            if board == Board::Commander && commander_cards > 0 && last_deck_heading.is_none_or(|at| at < i) {
                board = Board::Main;
            }
            continue;
        }
        let header = heading(line);
        match header.as_str() {
            "commander" | "commanders" => {
                board = Board::Commander;
                saw_commander_section = true;
                commander_cards = 0;
                continue;
            }
            "deck" | "main" | "mainboard" | "maindeck" | "creatures" | "lands" | "spells" => {
                board = Board::Main;
                continue;
            }
            "sideboard" | "side" | "maybeboard" | "considering" => {
                board = Board::Side;
                continue;
            }
            _ => {}
        }
        if line.starts_with("//") || line.starts_with('#') {
            continue;
        }
        let (qty, rest, counted) = match line.split_once(' ') {
            Some((n, rest)) if n.trim_end_matches(['x', 'X']).parse::<i64>().is_ok() => {
                (n.trim_end_matches(['x', 'X']).parse().unwrap(), rest.trim(), true)
            }
            _ => (1, line, false),
        };
        // Drop "(SET) 123", foil markers and tags.
        let mut name = rest;
        if let Some(i) = name.find(" (") {
            name = &name[..i];
        }
        let name = name.split(" *").next().unwrap_or(name).split(" #").next().unwrap_or(name).trim();
        // "Rampant Growth x1": the count after the name, on a line that didn't lead with one.
        let (qty, name) = match name.rsplit_once(' ') {
            Some((front, tail)) if !counted && trailing_count(tail).is_some() => (trailing_count(tail).unwrap_or(1), front.trim()),
            _ => (qty, name),
        };
        if name.is_empty() || qty <= 0 {
            continue;
        }
        if board == Board::Commander {
            commander_cards += 1;
        }
        out.push(ParsedLine { qty, name: name.to_string(), board: board.clone() });
    }
    if first_is_commander && !saw_commander_section && let Some(first) = out.first_mut() {
        if first.qty == 1 {
            first.board = Board::Commander;
        }
    }
    out
}

#[derive(Serialize)]
pub(crate) struct ParseResult {
    pub(crate) cards: Vec<DeckCard>,
    pub(crate) unknown: Vec<String>,
}

#[derive(Deserialize)]
struct ParseRequest {
    text: String,
    #[serde(default = "yes")]
    first_is_commander: bool,
}

fn yes() -> bool {
    true
}

pub(crate) async fn resolve(pool: &SqlitePool, lines: Vec<ParsedLine>) -> AppResult<ParseResult> {
    let names: Vec<String> = lines.iter().map(|l| l.name.clone()).collect();
    let ids = crate::cards::resolve_names(pool, &names).await?;
    let mut cards: Vec<DeckCard> = Vec::new();
    let mut unknown = Vec::new();
    for l in lines {
        match ids.get(&l.name) {
            Some(oid) => {
                let canonical: String =
                    sqlx::query_scalar("SELECT name FROM cards WHERE oracle_id = ?").bind(oid).fetch_one(pool).await?;
                if let Some(existing) = cards.iter_mut().find(|c| &c.oracle_id == oid && c.board == l.board) {
                    existing.qty += l.qty;
                } else {
                    cards.push(DeckCard { oracle_id: oid.clone(), name: canonical, qty: l.qty, board: l.board });
                }
            }
            None => unknown.push(l.name),
        }
    }
    Ok(ParseResult { cards, unknown })
}

async fn parse_preview(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(req): Json<ParseRequest>) -> AppResult<Json<ParseResult>> {
    st.limits.deck_writes.check_user(&user)?;
    let read = resolve(&st.pool, capped_lines(parse_list(&req.text, req.first_is_commander))?).await?;
    within_caps(&read.cards)?;
    Ok(Json(read))
}

// ── decks ──────────────────────────────────────────────────────────────────

#[derive(Serialize, sqlx::FromRow)]
struct DeckSummary {
    /// The current list at the cheapest printings, and at its printings (as on the deck page).
    #[sqlx(skip)]
    singles_value: crate::deck_prices::SinglesValue,
    #[sqlx(skip)]
    printings_value: crate::deck_prices::PrintingsValue,
    id: String,
    name: String,
    folder: Option<String>,
    format: String,
    container_id: Option<String>,
    acquisition_status: Option<String>,
    current_version_id: Option<String>,
    updated_at: String,
    /// The bracket the owner declares (1-5), or none.
    bracket: Option<i64>,
    /// The main deck this is a configuration of, and its label ("stock"). A main deck has no
    /// parent; its own label, if any, names its main list.
    parent_id: Option<String>,
    configuration: Option<String>,
    /// private | link | public (`sharing.rs`), and the token in its link (`/d/<token>`).
    visibility: String,
    share_token: Option<String>,
    /// Commander Spellbook's estimate for the current version, once it has answered.
    #[sqlx(skip)]
    estimate: Option<crate::deck_checks::Estimated>,
    /// Computed 1-10 power reading for the current version's exact list (None when empty or unassessed).
    #[sqlx(skip)]
    power: Option<crate::analysis::summary::PowerSummary>,
    #[sqlx(skip)]
    commanders: Vec<String>,
    #[sqlx(skip)]
    color_identity: String,
    #[sqlx(skip)]
    card_count: i64,
    #[sqlx(skip)]
    commander_image: Option<String>,
    /// Who painted `commander_image` (credit it wherever the art shows).
    #[sqlx(skip)]
    commander_artist: Option<String>,
    /// Real (non-proxy) copies you own of the main deck and commanders, out of `card_count`.
    #[sqlx(skip)]
    owned: i64,
    /// Further copies covered by proxies (a card counts once: real copies first).
    #[sqlx(skip)]
    proxies: i64,
    /// Finished games this deck was played in (any version), and how they went.
    #[sqlx(skip)]
    games: i64,
    #[sqlx(skip)]
    wins: i64,
    #[sqlx(skip)]
    draws: i64,
    /// The precon the current list reads as started from (the same rule as Browse's "started
    /// from": at least half the precon's own cards still in it), by the id it is filed under.
    #[sqlx(skip)]
    precon_id: Option<String>,
}

async fn list_decks(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Vec<DeckSummary>>> {
    let mut decks: Vec<DeckSummary> = sqlx::query_as(
        "SELECT id, name, folder, format, container_id, current_version_id, updated_at, bracket, parent_id, configuration,
                visibility, share_token,
                CASE WHEN parent_id IS NULL THEN acquisition_status ELSE
                  (SELECT root.acquisition_status FROM decks root WHERE root.id = decks.parent_id AND root.owner_id = decks.owner_id)
                END AS acquisition_status FROM decks
         WHERE owner_id = ? AND archived = 0 ORDER BY folder, name",
    )
    .bind(&user.id)
    .fetch_all(&st.pool)
    .await?;
    // A fixed number of queries however many decks: ownership counted per card in SQL, every
    // version's cards, prices, check estimates, game results and commanders each in one.
    let owned = crate::collection::owned_by_oracle(&st.pool, &user.id).await?;
    let versions: Vec<String> = decks.iter().filter_map(|d| d.current_version_id.clone()).collect();
    let mut estimates = crate::deck_checks::estimates(&st.pool, &versions).await?;
    let cards_by_version = load_versions_cards(&st.pool, &versions).await?;
    let mut powers = crate::analysis::summary::for_versions(&st.pool, &cards_by_version).await?;
    // Price only the cards these decks hold, not every card Yama knows.
    let ids: std::collections::BTreeSet<&str> = cards_by_version.values().flatten().map(|c| c.oracle_id.as_str()).collect();
    let market_prices = crate::deck_prices::prices_for(&st.pool, &ids.into_iter().collect::<Vec<_>>()).await?;
    // Same rule as the deck page's results (stats::results_by_version): only seats where the
    // owner played the deck themselves, so the computer piloting it online doesn't count, and
    // only games another person played in (solo games against the computer are on the deck's
    // page, apart).
    let results: HashMap<String, (i64, i64, i64)> = sqlx::query_as::<_, (String, i64, i64, i64)>(
        "SELECT v.deck_id, COUNT(*), IFNULL(SUM(g.winner_seat = s.seat), 0), IFNULL(SUM(g.winner_seat IS NULL), 0)
         FROM game_seats s JOIN games g ON g.id = s.game_id JOIN deck_versions v ON v.id = s.deck_version_id
         JOIN decks d ON d.id = v.deck_id
         WHERE d.owner_id = ?1 AND d.archived = 0 AND g.status = 'finished' AND s.ai_kind IS NULL AND s.user_id = ?1
           AND EXISTS (SELECT 1 FROM game_seats o WHERE o.game_id = s.game_id AND o.seat != s.seat AND o.ai_kind IS NULL)
         GROUP BY v.deck_id",
    )
    .bind(&user.id)
    .fetch_all(&st.pool)
    .await?
    .into_iter()
    .map(|(deck, games, wins, draws)| (deck, (games, wins, draws)))
    .collect();
    let commander_ids: Vec<&str> = cards_by_version.values().flatten().filter(|c| c.board == Board::Commander).map(|c| c.oracle_id.as_str()).collect();
    let commander_cards: HashMap<String, (String, Option<String>, Option<String>)> = sqlx::query_as::<_, (String, String, Option<String>, Option<String>)>(
        "SELECT oracle_id, color_identity, image_art_crop, artist FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::to_string(&commander_ids).map_err(anyhow::Error::from)?)
    .fetch_all(&st.pool)
    .await?
    .into_iter()
    .map(|(id, ci, art, artist)| (id, (ci, art, artist)))
    .collect();
    let precons = crate::sharing::browse::precon_lists(&st.pool).await?;
    let empty = Vec::new();
    let own: Vec<OwnDeck> = decks
        .iter()
        .map(|d| OwnDeck { id: &d.id, container_id: d.container_id.as_deref(), cards: d.current_version_id.as_ref().and_then(|v| cards_by_version.get(v)).unwrap_or(&empty) })
        .collect();
    let mut at_printings = printings_values(&st.pool, &user.id, &own, &market_prices).await?.into_iter();
    drop(own);
    for d in &mut decks {
        d.printings_value = at_printings.next().unwrap_or_default();
        d.estimate = d.current_version_id.as_ref().and_then(|v| estimates.remove(v));
        d.power = d.current_version_id.as_ref().and_then(|v| powers.remove(v));
        (d.games, d.wins, d.draws) = results.get(&d.id).copied().unwrap_or_default();
        let Some(cards) = d.current_version_id.as_ref().and_then(|v| cards_by_version.get(v)) else { continue };
        d.singles_value = crate::deck_prices::singles_cards(cards, &market_prices);
        d.card_count = cards.iter().filter(|c| c.board != Board::Side).map(|c| c.qty).sum();
        d.precon_id = precons.started_from(cards);
        for c in cards.iter().filter(|c| c.board != Board::Side) {
            let (have, proxies) = owned.get(&c.oracle_id).copied().unwrap_or_default();
            let real = c.qty.min(have);
            d.owned += real;
            d.proxies += (c.qty - real).min(proxies);
        }
        let commanders: Vec<&DeckCard> = cards.iter().filter(|c| c.board == Board::Commander).collect();
        d.commanders = commanders.iter().map(|c| c.name.clone()).collect();
        let mut identity = String::new();
        for c in &commanders {
            if let Some((ci, art, artist)) = commander_cards.get(&c.oracle_id) {
                identity.push_str(ci);
                if d.commander_image.is_none() && art.is_some() {
                    d.commander_image = art.clone();
                    d.commander_artist = artist.clone();
                }
            }
        }
        d.color_identity = "WUBRG".chars().filter(|c| identity.contains(*c)).collect();
    }
    Ok(Json(decks))
}

#[derive(Deserialize)]
struct NewDeck {
    name: String,
    folder: Option<String>,
    /// Either a pasted list…
    text: Option<String>,
    #[serde(default = "yes")]
    first_is_commander: bool,
    /// …or resolved cards.
    cards: Option<Vec<DeckCard>>,
    /// Printings the import named, kept with the deck (deck_import::save_prints).
    #[serde(default)]
    prints: Vec<crate::deck_import::DeckPrint>,
    /// The Considering list that came with the deck (an import's maybeboard).
    #[serde(default)]
    maybe: Vec<MaybeCard>,
    /// Client-generated, so a request sent again (a lost reply, or "Add all" run again after one
    /// deck failed) makes one deck (`applied_ops`). Without it every request makes a deck.
    #[serde(default)]
    op_id: Option<String>,
    /// Who can see the new deck (private, link or public), as chosen on the save step. The
    /// choice is remembered: it becomes what the account's next decks start as. Without it the
    /// deck starts as the account's default.
    #[serde(default)]
    visibility: Option<String>,
}

#[derive(Serialize)]
struct Created {
    id: String,
    unknown: Vec<String>,
}

async fn create_deck(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<NewDeck>) -> AppResult<Json<Created>> {
    st.limits.deck_writes.check_user(&user)?;
    let name = deck_name(&body.name)?;
    let folder = folder_name(body.folder)?;
    let op_id = body.op_id.as_deref();
    if op_id.is_some_and(|op| op.trim().is_empty() || op.len() > 100) {
        return Err(AppError::bad("op_id can't be blank or longer than 100 characters"));
    }
    // Not part of the request's fingerprint below: an op sent again after the choice changed
    // names the deck it already made (as it was saved) instead of making a second one.
    let chosen = body.visibility.as_deref().map(crate::sharing::visibility).transpose()?;
    // What this request asks for, as it was sent: the same request has the same fingerprint
    // whatever card data has changed since, and an op id sent again for another deck (other
    // rows, other text, other printings) is refused rather than answered with the first one.
    let mut asked = serde_json::json!({
        "name": name,
        "folder": folder,
        "cards": body.cards.as_ref().map(|cards| cards.iter().map(|c| (c.oracle_id.as_str(), c.qty, &c.board)).collect::<Vec<_>>()),
        "text": body.text,
        "first_is_commander": body.first_is_commander,
        "prints": body.prints,
    });
    // Only when there is one, so a request without it has the fingerprint it always had.
    if !body.maybe.is_empty() {
        asked["maybe"] = serde_json::json!(body.maybe.iter().map(|m| (m.oracle_id.as_str(), m.qty)).collect::<Vec<_>>());
    }
    let asked = sha256_hex(&asked.to_string());
    // A retry gets the first answer before its cards are read again. (The connection goes back
    // before the list is read; the check is repeated inside the write below.)
    if let Some(op) = op_id {
        let mut conn = st.pool.acquire().await?;
        if let Some(done) = replayed(&mut conn, &user.id, op, &asked).await? {
            return Ok(Json(done));
        }
    }
    // What a pasted list keeps under a Considering heading, beside what the request sent.
    let mut considering = body.maybe;
    let (cards, unknown) = match (body.cards, body.text) {
        (Some(cards), _) => (checked_cards(&st.pool, cards).await?, vec![]),
        (None, Some(text)) => {
            let (list, apart) = split_considering(&text);
            let r = resolve(&st.pool, capped_lines(parse_list(&list, body.first_is_commander))?).await?;
            within_caps(&r.cards)?;
            let m = resolve(&st.pool, capped_lines(parse_list(&apart, false))?).await?;
            considering.extend(m.cards.into_iter().map(|c| MaybeCard { oracle_id: c.oracle_id, name: c.name, qty: c.qty }));
            let mut unknown = r.unknown;
            unknown.extend(m.unknown);
            (r.cards, unknown)
        }
        (None, None) => (vec![], vec![]),
    };
    let maybe = checked_maybe(&st.pool, considering).await?;
    // Immediate, so two sends of one op can't both find it unused. The deck, its printings and
    // the op's record commit together.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(op) = op_id
        && let Some(done) = replayed(&mut tx, &user.id, op, &asked).await?
    {
        return Ok(Json(done));
    }
    // The save step's choice becomes the account's default first, so the deck starts as it.
    if let Some(v) = chosen {
        sqlx::query("UPDATE users SET new_deck_visibility = ? WHERE id = ?").bind(v).bind(&user.id).execute(&mut *tx).await?;
    }
    let id = create_deck_in(&mut tx, &user.id, &name, folder.as_deref(), &cards, "created").await?;
    if !maybe.is_empty() {
        let version: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&id).fetch_one(&mut *tx).await?;
        set_maybe(&mut *tx, &version, &maybe).await?;
    }
    crate::deck_import::save_prints_in(&mut tx, &id, &body.prints).await?;
    if let Some(op) = op_id {
        sqlx::query(
            "INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES (?,?,?,?,?)
             ON CONFLICT (owner_id, op_id) DO UPDATE SET payload = excluded.payload, applied_at = excluded.applied_at",
        )
        .bind(op)
        .bind(&user.id)
        .bind("deck.create")
        .bind(serde_json::json!({ "id": id, "unknown": unknown, "asked": asked }).to_string())
        .bind(now())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(Json(Created { id, unknown }))
}

/// The answer a deck-creating op already got, while the deck it made is still there. If its
/// owner has deleted that deck since, sending the list again makes it again (None). An id used
/// for another kind of write, or for another deck, is a conflict.
async fn replayed(conn: &mut SqliteConnection, owner: &str, op: &str, asked: &str) -> AppResult<Option<Created>> {
    let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE op_id = ? AND owner_id = ?")
        .bind(op)
        .bind(owner)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((kind, payload)) = done else { return Ok(None) };
    let stored: serde_json::Value = serde_json::from_str(&payload).map_err(anyhow::Error::from)?;
    if kind != "deck.create" || stored["asked"] != asked {
        return Err(AppError::Conflict("that op_id was used for something else".into()));
    }
    let live: Option<String> = sqlx::query_scalar("SELECT id FROM decks WHERE id = ? AND owner_id = ? AND archived = 0")
        .bind(stored["id"].as_str().unwrap_or_default())
        .bind(owner)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(live.map(|id| Created { id, unknown: serde_json::from_value(stored["unknown"].clone()).unwrap_or_default() }))
}

pub async fn create_deck_with_cards(
    pool: &SqlitePool,
    owner: &str,
    name: &str,
    folder: Option<&str>,
    cards: Vec<DeckCard>,
) -> AppResult<String> {
    create_deck_with_note(pool, owner, name, folder, cards, "created").await
}

/// As `create_deck_with_cards`, with the first version's note. The planner uses it to say which
/// plan list a deck was made from.
pub async fn create_deck_with_note(
    pool: &SqlitePool,
    owner: &str,
    name: &str,
    folder: Option<&str>,
    cards: Vec<DeckCard>,
    note: &str,
) -> AppResult<String> {
    let mut tx = pool.begin().await?;
    let id = create_deck_in(&mut tx, owner, name, folder, &cards, note).await?;
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(id)
}

/// A deck that starts private whatever its owner's setting for new decks: one Yama makes from
/// data that is private unless shared, with no step where the person chooses who sees it (the
/// contents of a collection box, a plan's list). Its Share button shares it like any other.
pub async fn create_private_deck(pool: &SqlitePool, owner: &str, name: &str, folder: Option<&str>, cards: Vec<DeckCard>, note: &str) -> AppResult<String> {
    let mut tx = pool.begin().await?;
    let id = create_deck_as(&mut tx, owner, name, folder, &cards, note, Some("private")).await?;
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(id)
}

/// As `create_deck_with_note`, inside the caller's transaction, so the deck commits (or rolls
/// back) together with the caller's own writes (the lab's op record for a precon deck). The
/// version's outside check is queued in the same transaction; call `deck_checks::wake()` after
/// committing.
pub async fn create_deck_in(
    conn: &mut SqliteConnection,
    owner: &str,
    name: &str,
    folder: Option<&str>,
    cards: &[DeckCard],
    note: &str,
) -> AppResult<String> {
    create_deck_as(conn, owner, name, folder, cards, note, None).await
}

/// As `create_deck_in`, with who can see the deck when that isn't its owner's setting for new
/// decks (`create_private_deck`).
async fn create_deck_as(
    conn: &mut SqliteConnection,
    owner: &str,
    name: &str,
    folder: Option<&str>,
    cards: &[DeckCard],
    note: &str,
    visibility: Option<&str>,
) -> AppResult<String> {
    if name.trim().is_empty() {
        return Err(AppError::bad("deck needs a name"));
    }
    let id = new_id();
    let stamp = now();
    // A new deck starts as its owner's chosen default (Sharing), unless the caller says.
    sqlx::query(
        "INSERT INTO decks (id, owner_id, name, folder, created_at, updated_at, visibility, share_token)
         SELECT ?,?,?,?,?,?, COALESCE(?, new_deck_visibility), ? FROM users WHERE id = ?",
    )
    .bind(&id)
    .bind(owner)
    .bind(name.trim())
    .bind(folder)
    .bind(&stamp)
    .bind(&stamp)
    .bind(visibility)
    .bind(crate::sharing::new_token())
    .bind(owner)
    .execute(&mut *conn)
    .await?;
    insert_version_in(conn, &id, cards, Some(note)).await?;
    Ok(id)
}

/// Save a new version and make it current. Also queues the version's outside check
/// (deck_checks), which a background worker runs later, so this never waits on the network.
pub(crate) async fn insert_version(pool: &SqlitePool, deck_id: &str, cards: &[DeckCard], note: Option<&str>) -> AppResult<String> {
    let mut tx = pool.begin().await?;
    let vid = insert_version_in(&mut tx, deck_id, cards, note).await?;
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(vid)
}

/// As `insert_version`, inside the caller's transaction (no wake: the caller wakes the check
/// worker once it commits).
pub(crate) async fn insert_version_in(conn: &mut SqliteConnection, deck_id: &str, cards: &[DeckCard], note: Option<&str>) -> AppResult<String> {
    let (vid, stamp) = insert_saved_version_in(conn, deck_id, cards, note, false).await?;
    sqlx::query("UPDATE decks SET current_version_id = ?, updated_at = ? WHERE id = ?")
        .bind(&vid)
        .bind(&stamp)
        .bind(deck_id)
        .execute(&mut *conn)
        .await?;
    crate::deck_checks::queue(&mut *conn, &vid, cards).await?;
    Ok(vid)
}

/// Save a version row without making it current. With `history_only` it waits in History, where
/// "Restore this list" can put it in the deck later as a new version (a scanned list the owner
/// didn't switch to), so it is never the deck's list itself; no outside check is queued for it.
/// Returns the version's id and timestamp.
pub(crate) async fn insert_saved_version_in(
    conn: &mut SqliteConnection,
    deck_id: &str,
    cards: &[DeckCard],
    note: Option<&str>,
    history_only: bool,
) -> AppResult<(String, String)> {
    let vid = new_id();
    let stamp = now();
    // The Considering list isn't part of a list's cards, so every way of saving a version (the
    // editor, a scan, an agent's change, a plan's swaps) keeps the one the deck has now. The
    // editor, which can change it, replaces it afterwards (`set_maybe`).
    sqlx::query(
        "INSERT INTO deck_versions (id, deck_id, cards, note, created_at, history_only, maybe)
         VALUES (?,?,?,?,?,?, (SELECT v.maybe FROM decks d JOIN deck_versions v ON v.id = d.current_version_id WHERE d.id = ?))",
    )
    .bind(&vid)
    .bind(deck_id)
    .bind(serde_json::to_string(cards).map_err(anyhow::Error::from)?)
    .bind(note)
    .bind(&stamp)
    .bind(history_only)
    .bind(deck_id)
    .execute(&mut *conn)
    .await?;
    Ok((vid, stamp))
}

/// Several versions' cards in one query, by version id.
pub async fn load_versions_cards(pool: &SqlitePool, version_ids: &[String]) -> AppResult<HashMap<String, Vec<DeckCard>>> {
    if version_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT id, cards FROM deck_versions WHERE id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(version_ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    rows.into_iter().map(|(id, json)| Ok((id, serde_json::from_str(&json).map_err(anyhow::Error::from)?))).collect()
}

pub async fn load_version_cards(pool: &SqlitePool, version_id: &str) -> AppResult<Vec<DeckCard>> {
    let json: String = sqlx::query_scalar("SELECT cards FROM deck_versions WHERE id = ?").bind(version_id).fetch_one(pool).await?;
    Ok(serde_json::from_str(&json).map_err(anyhow::Error::from)?)
}

pub(crate) async fn owned_deck(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<(String, Option<String>, Option<String>)> {
    sqlx::query_as("SELECT name, current_version_id, container_id FROM decks WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("deck"))
}

#[derive(Serialize)]
struct DeckView {
    /// The deck at the cheapest printings (`deck_prices::singles`).
    singles_value: crate::deck_prices::SinglesValue,
    /// The deck at its printings (`deck_prices::at_printings`, basis "deck"; each line's `at_printings`).
    printings_value: crate::deck_prices::PrintingsValue,
    id: String,
    name: String,
    container_id: Option<String>,
    acquisition_status: Option<String>,
    version_id: Option<String>,
    /// The bracket the owner declares (1-5), or none. Estimates come from `/check`.
    bracket: Option<i64>,
    parent_id: Option<String>,
    configuration: Option<String>,
    visibility: String,
    share_token: Option<String>,
    /// What the owner wrote about the deck. Not private like a version's note: the deck's shared
    /// page shows it to anyone who can see the deck.
    description: Option<String>,
    /// The main deck and every configuration of it, this one included (just this deck when it
    /// has none), main deck first.
    configurations: Vec<ConfigurationRef>,
    cards: Vec<DeckEntry>,
    /// The Considering list: not in the deck, so not in `cards`, `validation`, `ownership` or
    /// any price or count here.
    maybe: Vec<MaybeEntry>,
    validation: Validation,
    ownership: OwnershipTotals,
    /// Names of the cards on the Commander Game Changers list (commander and main deck).
    /// `None` while any of those cards has no flag loaded yet.
    game_changers: Option<Vec<String>>,
    /// Date of the Scryfall data the flags come from (YYYY-MM-DD), if loaded.
    game_changers_as_of: Option<String>,
    /// Names of the cards on Wizards' Reserve List (commander and main deck). `None` while any
    /// of those cards has no flag loaded yet.
    reserved_list: Option<Vec<String>>,
    /// Date of the Scryfall data the Reserve List flags come from (YYYY-MM-DD), if loaded.
    reserved_list_as_of: Option<String>,
    /// What Card Kingdom was buying your copies for (the AGENTS.md deck valuation rule); none
    /// before any Card Kingdom prices are in.
    buylist: Option<BuylistValue>,
}

/// What Card Kingdom was buying your real copies of a deck's cards for, by each copy's own
/// printing and finish, on the newest day Yama read its buylist (via MTGJSON). Individual public
/// references only: the feed cannot establish which copies are economical to sell. No automatic
/// resale total, bulk cutoff or premium-basic exclusion; missing prices remain unknown.
#[derive(Serialize, Debug, Default, PartialEq)]
pub(crate) struct BuylistValue {
    pub provider: &'static str,
    pub date: Option<String>,
    /// Your real copies of the deck's cards (proxies left out), each counted once.
    pub copies: i64,
    pub offered_copies: i64,
    /// No buylist price for that printing and finish: unknown, not $0.
    pub no_offer_copies: i64,
    /// Not near-mint English copies (or altered, signed, misprinted): the price doesn't apply.
    pub unmatched_copies: i64,
    /// Basic copies, whose individual printings must be reviewed (including premium versions).
    pub basics: i64,
    /// Each printing and finish with an offer, highest first.
    pub cards: Vec<BuylistCard>,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct BuylistCard {
    pub name: String,
    pub set_code: Option<String>,
    pub collector_number: Option<String>,
    pub finish: String,
    pub qty: i64,
    pub offer_usd: f64,
    pub basic: bool,
}

/// [`BuylistValue`] for `cards` from your copies of them (`by_oracle`), the deck box's first, up to
/// each card's count.
async fn buylist_value(
    pool: &SqlitePool,
    cards: &[DeckCard],
    by_oracle: &HashMap<&str, Vec<&crate::collection::Item>>,
    container_id: Option<&str>,
) -> AppResult<Option<BuylistValue>> {
    let mut picked: Vec<(&crate::collection::Item, i64)> = Vec::new();
    let mut used: HashMap<&str, i64> = HashMap::new();
    for c in cards.iter().filter(|c| c.board != Board::Side) {
        let mut mine: Vec<&crate::collection::Item> = by_oracle.get(c.oracle_id.as_str()).into_iter().flatten().copied().filter(|i| !i.proxy).collect();
        mine.sort_by_key(|i| container_id.is_none() || i.container_id.as_deref() != container_id);
        let mut left = c.qty;
        for i in mine {
            let consumed = used.entry(i.id.as_str()).or_default();
            let take = left.min(i.qty - *consumed);
            if take > 0 {
                *consumed += take;
                picked.push((i, take));
                left -= take;
            }
        }
    }
    let ids: Vec<&str> = picked.iter().map(|(i, _)| i.scryfall_id.as_str()).collect();
    let (date, offers) = crate::prices::current_values(pool, crate::prices::mtgjson::CARDKINGDOM, 23, 25, &ids).await?;
    if date.is_none() {
        return Ok(None);
    }
    let mut out = BuylistValue { provider: "Card Kingdom buylist via MTGJSON", date, ..Default::default() };
    let mut rows: BTreeMap<(String, String), BuylistCard> = BTreeMap::new();
    for (i, n) in picked {
        let name = i.name.clone().unwrap_or_default();
        let basic = is_basic(&name);
        let series = 23 + match i.finish.as_str() {
            "foil" => 1,
            "etched" => 2,
            _ => 0,
        };
        let matches = i.condition == "NM" && i.lang == "en" && !i.altered && !i.signed && !i.misprint;
        let offer = offers.get(&(i.scryfall_id.clone(), series)).copied().filter(|_| matches);
        out.copies += n;
        if basic {
            out.basics += n;
        }
        if !matches {
            out.unmatched_copies += n;
        } else if offer.is_none() {
            out.no_offer_copies += n;
        }
        let Some(cents) = offer else { continue };
        out.offered_copies += n;
        let row = rows.entry((i.scryfall_id.clone(), i.finish.clone())).or_insert_with(|| BuylistCard {
            name,
            set_code: i.set_code.clone(),
            collector_number: i.collector_number.clone(),
            finish: i.finish.clone(),
            qty: 0,
            offer_usd: cents as f64 / 100.0,
            basic,
        });
        row.qty += n;
    }
    out.cards = rows.into_values().collect();
    out.cards.sort_by(|a, b| (b.offer_usd * b.qty as f64).total_cmp(&(a.offer_usd * a.qty as f64)).then(a.name.cmp(&b.name)));
    Ok(Some(out))
}

#[derive(Serialize, sqlx::FromRow, Clone)]
pub(crate) struct ConfigurationRef {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) configuration: Option<String>,
    pub(crate) visibility: String,
    pub(crate) share_token: Option<String>,
}

/// The live decks in `deck`'s group: its main deck first, then its configurations by label.
pub(crate) async fn configuration_group(pool: &SqlitePool, owner: &str, deck: &str) -> AppResult<Vec<ConfigurationRef>> {
    Ok(sqlx::query_as(
        "WITH root AS (SELECT COALESCE(parent_id, id) AS id FROM decks WHERE id = ? AND owner_id = ?)
         SELECT d.id, d.name, d.configuration, d.visibility, d.share_token FROM decks d, root
         WHERE d.owner_id = ? AND d.archived = 0 AND (d.id = root.id OR d.parent_id = root.id)
         ORDER BY d.parent_id IS NOT NULL,
                  CASE lower(trim(COALESCE(d.configuration, ''))) WHEN 'stock' THEN 0 WHEN 'original' THEN 0 ELSE 1 END,
                  lower(COALESCE(d.configuration, d.name)), d.created_at",
    )
    .bind(deck)
    .bind(owner)
    .bind(owner)
    .fetch_all(pool)
    .await?)
}

/// A card on the Considering list, with what the page shows beside it.
#[derive(Serialize)]
struct MaybeEntry {
    #[serde(flatten)]
    entry: MaybeCard,
    card: Option<Card>,
    /// Real (non-proxy) copies you own anywhere, and proxies.
    owned: i64,
    proxies: i64,
}

#[derive(Serialize)]
struct DeckEntry {
    #[serde(flatten)]
    entry: DeckCard,
    card: Option<Card>,
    /// Real (non-proxy) copies you own anywhere.
    owned: i64,
    /// Copies filed in this deck's container.
    in_deck_container: i64,
    proxies: i64,
    /// Where your copies are, e.g. {"binder: Trade binder": 1, "deck: Omo": 1}.
    locations: BTreeMap<String, i64>,
    needed: i64,
    /// Cheapest current USD market price across printings. `None` = no price data.
    cheapest_usd: Option<f64>,
    /// The printing that price is for, so the page can say which version to buy.
    cheapest_printing: Option<CheapestPrinting>,
    /// The printing to name in exports: your own copy (real before proxy, the one in this deck's
    /// container first), else the printing the imported list named, else a paper printing (see
    /// [`deck_printing`]). `None` if none is known, so the export names the card alone.
    printing: Option<PrintRef>,
    /// The line at its printings, as the deck's `printings_value` counts it: your real copies at
    /// their printings, the rest at the printing the list named, else at the cheapest printing.
    /// `None` for the sideboard.
    at_printings: Option<crate::deck_prices::LinePrice>,
    /// Colors of mana the card makes (Scryfall's produced_mana, "WUBRGC" order); "" for none,
    /// `None` until the card data import that reads it has run.
    produced_mana: Option<String>,
}

/// The printing behind a card's cheapest price.
#[derive(Serialize, Debug, Clone, PartialEq)]
struct CheapestPrinting {
    scryfall_id: String,
    set_code: String,
    set_name: String,
    collector_number: String,
    /// The date of that printing's price (YYYY-MM-DD): within three days of the card's newest.
    date: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub(crate) struct PrintRef {
    pub(crate) set_code: String,
    pub(crate) collector_number: String,
    /// nonfoil | foil | etched
    pub(crate) finish: String,
    /// "owned", "chosen" (the printing an import named) or "default"
    pub(crate) from: &'static str,
}

/// The printing a deck names for a card, as its page shows it and its exports name it: your copy
/// ([`owned_printing`]), else the printing its imported list named (with a collector number:
/// exports need one), else the paper printing Yama picks ([`paper_printing`], from `choices`, the
/// card's printings, needed only when neither of the first two is there).
pub(crate) fn deck_printing(
    mine: &[&crate::collection::Item],
    container_id: Option<&str>,
    chosen: Option<&crate::deck_import::DeckPrint>,
    choices: &[PrintingChoice],
) -> Option<PrintRef> {
    let named = || chosen.and_then(|p| Some(PrintRef { set_code: p.set_code.clone(), collector_number: p.collector_number.clone()?, finish: p.finish.clone(), from: "chosen" }));
    owned_printing(mine, container_id).or_else(named).or_else(|| paper_printing(choices))
}

/// One of the owner's decks to price at its printings ([`printings_values`]).
pub(crate) struct OwnDeck<'a> {
    pub(crate) id: &'a str,
    pub(crate) container_id: Option<&'a str>,
    pub(crate) cards: &'a [DeckCard],
}

/// A deck line's copies at printings of their own, for pricing it at its printings
/// (`deck_prices::at_printings`): the owner's real copies, one by one (the deck's box first, then
/// by printing; `used` counts what earlier lines of the deck took, so a copy counts once), then
/// the rest at the printing the imported list named (`chosen`, unless it's a proxy). Copies
/// neither covers (proxies, a card the list names no printing for) are left to count at the
/// card's cheapest printing. The sideboard is never priced, so it takes no copies.
trait OwnedCopy {
    fn id(&self) -> &str;
    fn proxy(&self) -> bool;
    fn qty(&self) -> i64;
    fn container_id(&self) -> Option<&str>;
    fn set_code(&self) -> Option<&str>;
    fn collector_number(&self) -> Option<&str>;
    fn finish(&self) -> &str;
}

impl OwnedCopy for crate::collection::Item {
    fn id(&self) -> &str { &self.id }
    fn proxy(&self) -> bool { self.proxy }
    fn qty(&self) -> i64 { self.qty }
    fn container_id(&self) -> Option<&str> { self.container_id.as_deref() }
    fn set_code(&self) -> Option<&str> { self.set_code.as_deref() }
    fn collector_number(&self) -> Option<&str> { self.collector_number.as_deref() }
    fn finish(&self) -> &str { &self.finish }
}

impl OwnedCopy for crate::collection::OwnedPrinting {
    fn id(&self) -> &str { &self.id }
    fn proxy(&self) -> bool { false }
    fn qty(&self) -> i64 { self.qty }
    fn container_id(&self) -> Option<&str> { self.container_id.as_deref() }
    fn set_code(&self) -> Option<&str> { Some(self.set_code.as_str()) }
    fn collector_number(&self) -> Option<&str> { Some(self.collector_number.as_str()) }
    fn finish(&self) -> &str { &self.finish }
}

fn line_pieces_from<T: OwnedCopy>(
    c: &DeckCard,
    mine: &[&T],
    container_id: Option<&str>,
    chosen: Option<&crate::deck_import::DeckPrint>,
    used: &mut HashMap<String, i64>,
) -> Vec<crate::deck_prices::Piece> {
    use crate::deck_prices::Piece;
    let mut out: Vec<Piece> = Vec::new();
    if c.board == Board::Side || c.qty <= 0 {
        return out;
    }
    let mut real: Vec<&T> = mine.iter().copied().filter(|i| !i.proxy() && i.qty() > 0 && i.set_code().is_some() && i.collector_number().is_some()).collect();
    real.sort_by_key(|i| (container_id.is_none() || i.container_id() != container_id, i.set_code(), i.collector_number(), i.finish(), i.id()));
    let mut left = c.qty;
    for i in real {
        let taken = used.entry(i.id().to_string()).or_default();
        let n = (i.qty() - *taken).min(left);
        if n <= 0 {
            continue;
        }
        *taken += n;
        left -= n;
        let print = PrintRef {
            set_code: i.set_code().unwrap_or_default().to_string(),
            collector_number: i.collector_number().unwrap_or_default().to_string(),
            finish: i.finish().to_string(),
            from: "owned",
        };
        match out.iter_mut().find(|p| p.print == print) {
            Some(p) => p.qty += n,
            None => out.push(Piece { qty: n, print }),
        }
        if left == 0 {
            break;
        }
    }
    if left > 0
        && let Some(p) = chosen.filter(|p| !p.proxy && !p.set_code.is_empty())
        && let Some(number) = &p.collector_number
    {
        out.push(Piece { qty: left, print: PrintRef { set_code: p.set_code.clone(), collector_number: number.clone(), finish: p.finish.clone(), from: "chosen" } });
    }
    out
}

pub(crate) fn line_pieces(
    c: &DeckCard,
    mine: &[&crate::collection::Item],
    container_id: Option<&str>,
    chosen: Option<&crate::deck_import::DeckPrint>,
    used: &mut HashMap<String, i64>,
) -> Vec<crate::deck_prices::Piece> {
    line_pieces_from(c, mine, container_id, chosen, used)
}

/// Each card's copies at printings of their own in the owner's decks ([`line_pieces`]), and
/// those printings' prices ([`deck_printings`]).
pub(crate) struct Printed {
    /// By deck, in the order given, then by card, in the deck's order.
    pub(crate) pieces: Vec<Vec<Vec<crate::deck_prices::Piece>>>,
    pub(crate) prices: crate::deck_prices::PrintingPrices,
}

/// The owner's decks at their printings (`deck_prices::at_printings`, basis "deck"), in the same
/// order as `decks`; `cheapest` (`deck_prices::prices_for` over their cards) prices the copies
/// with no printing of their own.
pub(crate) async fn printings_values(
    pool: &SqlitePool,
    owner: &str,
    decks: &[OwnDeck<'_>],
    cheapest: &crate::deck_prices::Prices,
) -> AppResult<Vec<crate::deck_prices::PrintingsValue>> {
    let printed = deck_printings(pool, owner, decks).await?;
    Ok(decks
        .iter()
        .zip(&printed.pieces)
        .map(|(d, pieces)| {
            crate::deck_prices::at_printings(d.cards.iter().zip(pieces).map(|(c, p)| (c.qty, &c.board, c.oracle_id.as_str(), p.as_slice())), &printed.prices, cheapest, "deck")
        })
        .collect())
}

/// One of the owner's decks at the cheapest printings and at its printings, as its page shows them.
pub(crate) async fn deck_values(pool: &SqlitePool, owner: &str, deck_id: &str, cards: &[DeckCard]) -> AppResult<(crate::deck_prices::SinglesValue, crate::deck_prices::PrintingsValue)> {
    let container: Option<String> = sqlx::query_scalar("SELECT container_id FROM decks WHERE id = ? AND owner_id = ?")
        .bind(deck_id)
        .bind(owner)
        .fetch_optional(pool)
        .await?
        .flatten();
    let prices = crate::deck_prices::prices_for(pool, &cards.iter().map(|c| c.oracle_id.as_str()).collect::<Vec<_>>()).await?;
    let cheapest = crate::deck_prices::singles_cards(cards, &prices);
    let at = printings_values(pool, owner, &[OwnDeck { id: deck_id, container_id: container.as_deref(), cards }], &prices).await?.pop().unwrap_or_default();
    Ok((cheapest, at))
}

/// Each card's copies at printings of their own in the owner's decks ([`line_pieces`]), each deck
/// on its own (a copy counts once within a deck; another deck may count it too, as each deck's
/// page does), and their prices. A fixed number of queries however many decks: their copies,
/// named printings and the prices.
pub(crate) async fn deck_printings(pool: &SqlitePool, owner: &str, decks: &[OwnDeck<'_>]) -> AppResult<Printed> {
    let ids: std::collections::BTreeSet<&str> = decks.iter().flat_map(|d| d.cards.iter().map(|c| c.oracle_id.as_str())).collect();
    let ids: Vec<&str> = ids.into_iter().collect();
    let items = crate::collection::owned_printings_for_cards(pool, owner, &ids).await?;
    let mut by_oracle: HashMap<&str, Vec<&crate::collection::OwnedPrinting>> = HashMap::new();
    for i in &items {
        by_oracle.entry(i.oracle_id.as_str()).or_default().push(i);
    }
    let chosen = crate::deck_import::deck_prints_for(pool, owner, &decks.iter().map(|d| d.id).collect::<Vec<_>>()).await?;
    let none = HashMap::new();
    let pieces: Vec<Vec<Vec<crate::deck_prices::Piece>>> = decks
        .iter()
        .map(|d| {
            let named = chosen.get(d.id).unwrap_or(&none);
            let mut used = HashMap::new();
            d.cards
                .iter()
                .map(|c| {
                    line_pieces_from(
                        c,
                        by_oracle.get(c.oracle_id.as_str()).map(Vec::as_slice).unwrap_or_default(),
                        d.container_id,
                        named.get(&c.oracle_id),
                        &mut used,
                    )
                })
                .collect()
        })
        .collect();
    let want = crate::deck_prices::wanted(decks.iter().zip(&pieces).flat_map(|(d, ps)| d.cards.iter().zip(ps).map(|(c, p)| (c.oracle_id.as_str(), p.as_slice()))));
    let prices = crate::deck_prices::printing_prices(pool, &want).await?;
    Ok(Printed { pieces, prices })
}

/// The printing an export should name for a card: a real copy (the one in the deck's container
/// first), then a proxy the same way (it still names a printing), else `None` so the caller can
/// fall back to [`paper_printing`].
pub(crate) fn owned_printing(mine: &[&crate::collection::Item], container_id: Option<&str>) -> Option<PrintRef> {
    let rank = |i: &crate::collection::Item| {
        let here = container_id.is_some() && i.container_id.as_deref() == container_id;
        (i.proxy, !here)
    };
    let best = mine.iter().filter(|i| i.set_code.is_some() && i.collector_number.is_some()).min_by_key(|i| rank(i))?;
    Some(PrintRef {
        set_code: best.set_code.clone()?,
        collector_number: best.collector_number.clone()?,
        finish: best.finish.clone(),
        from: "owned",
    })
}

/// One printing of a card, as [`paper_printing`] and [`collection_printing`] weigh it.
#[derive(sqlx::FromRow, Debug, Clone)]
pub(crate) struct PrintingChoice {
    pub(crate) scryfall_id: String,
    pub(crate) set_code: String,
    pub(crate) collector_number: String,
    /// JSON array: nonfoil | foil | etched
    pub(crate) finishes: String,
    pub(crate) lang: String,
    pub(crate) released_at: Option<String>,
    /// Scryfall's `digital` (only released in a video game); `None` until the printings import
    /// that reads it has run.
    pub(crate) digital: Option<bool>,
    pub(crate) set_type: Option<String>,
    pub(crate) is_default: bool,
}

impl PrintingChoice {
    fn has(&self, finish: &str) -> bool {
        serde_json::from_str::<Vec<String>>(&self.finishes).is_ok_and(|f| f.iter().any(|x| x == finish))
    }

    /// A promo, a collectible that isn't a tournament card (gold borders), a box or an Un-set.
    fn side_product(&self) -> bool {
        self.set_type.as_deref().is_some_and(|t| SIDE_SET_TYPES.contains(&t)) || RARE_RUN_SETS.contains(&self.set_code.as_str())
    }

    /// The finish a copy of this printing has unless said otherwise: nonfoil if it comes that way.
    pub(crate) fn plain_finish(&self) -> &'static str {
        plain_finish_of(&self.finishes)
    }
}

/// [`PrintingChoice::plain_finish`] from a printing's `finishes` (a JSON array): nonfoil if it
/// comes that way, else foil, else etched.
pub(crate) fn plain_finish_of(finishes: &str) -> &'static str {
    let has: Vec<String> = serde_json::from_str(finishes).unwrap_or_default();
    ["nonfoil", "foil", "etched"].into_iter().find(|f| has.iter().any(|x| x == f)).unwrap_or("nonfoil")
}

#[derive(sqlx::FromRow)]
struct ChoiceRow {
    oracle_id: String,
    #[sqlx(flatten)]
    choice: PrintingChoice,
}

/// Every printing of several cards, by oracle id, in one query.
pub(crate) async fn printing_choices_for<'e, E: sqlx::SqliteExecutor<'e>>(db: E, oracle_ids: &[&str]) -> AppResult<HashMap<String, Vec<PrintingChoice>>> {
    let mut out: HashMap<String, Vec<PrintingChoice>> = HashMap::new();
    if oracle_ids.is_empty() {
        return Ok(out);
    }
    let rows = sqlx::query_as::<_, ChoiceRow>(
        "SELECT p.oracle_id, p.scryfall_id, p.set_code, p.collector_number, p.finishes, p.lang, p.released_at, p.digital, p.set_type,
                (p.scryfall_id IS c.default_printing) AS is_default
         FROM printings p JOIN cards c ON c.oracle_id = p.oracle_id WHERE p.oracle_id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)
    .fetch_all(db)
    .await?;
    for r in rows {
        out.entry(r.oracle_id).or_default().push(r.choice);
    }
    Ok(out)
}

/// Every printing of a card, for [`paper_printing`] and [`collection_printing`].
pub(crate) async fn printing_choices(conn: &mut SqliteConnection, oracle_id: &str) -> AppResult<Vec<PrintingChoice>> {
    Ok(sqlx::query_as::<_, PrintingChoice>(
        "SELECT p.scryfall_id, p.set_code, p.collector_number, p.finishes, p.lang, p.released_at, p.digital, p.set_type,
                (p.scryfall_id IS c.default_printing) AS is_default
         FROM printings p JOIN cards c ON c.oracle_id = p.oracle_id WHERE p.oracle_id = ?",
    )
    .bind(oracle_id)
    .fetch_all(&mut *conn)
    .await?)
}

/// The printing "Add to my collection" adds for a card the deck names no printing for: a paper
/// printing that isn't a promo, gold-bordered or other side product ([`SIDE_SET_TYPES`],
/// [`RARE_RUN_SETS`]), with a nonfoil finish, then Scryfall's default printing, English, the
/// newest. Unlike an export, a side product never wins by being Scryfall's default. Before the
/// printings import has read `digital`, digital printings can't be told apart and all count.
///
/// A printing whose release date is after today comes after every one that is out: a card
/// someone already holds can't be from a set that isn't on sale, and Scryfall lists (and makes
/// default) printings months ahead, with no price. A printing with no date counts as out.
pub(crate) fn collection_printing(printings: &[PrintingChoice]) -> Option<&PrintingChoice> {
    let known = printings.iter().any(|p| p.digital.is_some());
    // Dates are YYYY-MM-DD, so they compare as text.
    let today = crate::derived::today();
    printings.iter().filter(|p| !known || p.digital == Some(false)).min_by_key(|p| {
        (
            p.released_at.as_deref().is_some_and(|d| d > today.as_str()),
            p.side_product(),
            !p.has("nonfoil"),
            !p.is_default,
            p.lang != "en",
            std::cmp::Reverse(p.released_at.clone()),
            p.collector_number.len(),
            p.collector_number.clone(),
        )
    })
}

/// Kinds of set (Scryfall's `set_type`) whose printings are a last resort for an export:
/// collectibles that aren't tournament cards, promos, Secret Lair-style boxes, Un-sets.
const SIDE_SET_TYPES: [&str; 8] = ["memorabilia", "funny", "promo", "token", "minigame", "alchemy", "treasure_chest", "box"];

/// Sets Scryfall files as regular ones whose cards hardly anyone has: Summer Magic, a 1994 run
/// of Revised that was mostly destroyed. Weighed like [`SIDE_SET_TYPES`], so an old dual land
/// names Revised rather than Summer Magic.
const RARE_RUN_SETS: [&str; 1] = ["sum"];

/// The printing an export names for a card you don't own: one that exists on paper, so Moxfield
/// doesn't import an MTGO or Arena printing into a paper deck. In order: a printing with a
/// nonfoil finish, Scryfall's default printing, a regular set (not [`SIDE_SET_TYPES`] or
/// [`RARE_RUN_SETS`]), English, the newest. The finish is the printing's own: nonfoil if it has
/// one, else foil or etched. Until the printings import has read Scryfall's `digital` flag
/// nothing is known to be on paper, so it names the default printing as before (with that
/// printing's finish).
pub(crate) fn paper_printing(printings: &[PrintingChoice]) -> Option<PrintRef> {
    let best = if printings.iter().any(|p| p.digital.is_some()) {
        printings.iter().filter(|p| p.digital == Some(false)).min_by_key(|p| {
            (
                !p.has("nonfoil"),
                !p.is_default,
                p.side_product(),
                p.lang != "en",
                std::cmp::Reverse(p.released_at.clone()),
                p.collector_number.len(),
                p.collector_number.clone(),
            )
        })?
    } else {
        printings.iter().find(|p| p.is_default)?
    };
    Some(PrintRef {
        set_code: best.set_code.clone(),
        collector_number: best.collector_number.clone(),
        finish: best.plain_finish().into(),
        from: "default",
    })
}

#[derive(Serialize, Default)]
struct OwnershipTotals {
    cards: i64,
    /// Real copies, out of `cards`.
    owned: i64,
    /// Copies covered by proxies beyond the real ones. A proxied card isn't needed.
    proxies: i64,
    needed: i64,
    /// Sum of cheapest prices for needed cards that have a price, basics excluded.
    needed_cost_usd: f64,
    needed_without_price: i64,
    /// The same cheapest prices for the real copies you own, and for the copies proxies cover
    /// (what replacing them with real cards would cost). Basics count here. None while no copy
    /// in that group has a price: a missing price is unknown, not zero.
    owned_value_usd: Option<f64>,
    owned_without_price: i64,
    proxy_value_usd: Option<f64>,
    proxies_without_price: i64,
    /// The Scryfall price snapshot those prices come from (YYYY-MM-DD).
    price_date: Option<String>,
}

async fn get_deck(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<DeckView>> {
    let (name, version_id, container_id) = owned_deck(&st.pool, &user.id, &id).await?;
    let cards = match &version_id {
        Some(v) => load_version_cards(&st.pool, v).await?,
        None => vec![],
    };
    let card_info = self::card_info(&st.pool, &cards).await?;
    let maybe = match &version_id {
        Some(v) => load_maybe(&st.pool, v).await?,
        None => vec![],
    };
    // One price per card for the whole page: the deck value, what you own, proxies and what's left.
    let cheapest = crate::deck_prices::cheapest_for(&st.pool, &cards.iter().map(|c| c.oracle_id.as_str()).collect::<Vec<_>>()).await?;
    let market_prices = crate::deck_prices::as_prices(&cheapest);
    let singles_value = crate::deck_prices::singles_cards(&cards, &market_prices);
    let validation = validate(&cards, &card_info);
    let game_changers = game_changers(&cards, &card_info);
    let game_changers_as_of = crate::cards::import::game_changers_date(&st.pool).await?;
    let reserved_list = reserved_list(&cards, &card_info);
    let reserved_list_as_of = crate::cards::import::reserved_list_date(&st.pool).await?;
    let (bracket, parent_id, configuration, visibility, share_token, description): (Option<i64>, Option<String>, Option<String>, String, Option<String>, Option<String>) =
        sqlx::query_as("SELECT bracket, parent_id, configuration, visibility, share_token, description FROM decks WHERE id = ?")
            .bind(&id)
            .fetch_one(&st.pool)
            .await?;
    let configurations = configuration_group(&st.pool, &user.id, &id).await?;
    let acquisition_status = sqlx::query_scalar("SELECT root.acquisition_status FROM decks d JOIN decks root ON root.id = COALESCE(d.parent_id, d.id) AND root.owner_id = d.owner_id WHERE d.id = ? AND d.owner_id = ?")
        .bind(&id).bind(&user.id).fetch_one(&st.pool).await?;

    // Your copies of these cards, wherever they are, grouped by card once.
    let items = crate::collection::items_for_cards(&st.pool, &user.id, &cards.iter().map(|c| c.oracle_id.as_str()).collect::<Vec<_>>()).await?;
    let mut by_oracle: HashMap<&str, Vec<&crate::collection::Item>> = HashMap::new();
    for i in &items {
        if let Some(o) = i.oracle_id.as_deref() {
            by_oracle.entry(o).or_default().push(i);
        }
    }
    // Printings an import named for this deck.
    let chosen = crate::deck_import::deck_prints(&st.pool, &id).await?;
    // Cards with no copy of yours and no printing named: their printings, all in one query.
    let unprinted: Vec<&str> = cards
        .iter()
        .filter(|c| {
            let mine = by_oracle.get(c.oracle_id.as_str()).map(Vec::as_slice).unwrap_or_default();
            owned_printing(mine, container_id.as_deref()).is_none() && chosen.get(&c.oracle_id).and_then(|p| p.collector_number.as_ref()).is_none()
        })
        .map(|c| c.oracle_id.as_str())
        .collect();
    let choices = printing_choices_for(&st.pool, &unprinted).await?;
    let mana = produced_mana(&st.pool, &cards.iter().map(|c| c.oracle_id.as_str()).collect::<Vec<_>>()).await?;
    let buylist = buylist_value(&st.pool, &cards, &by_oracle, container_id.as_deref()).await?;
    // The deck at its printings: each line's real copies at their own printings, the rest at the
    // printing the imported list named, else at the cheapest printing (deck_prices.rs).
    let mut used = HashMap::new();
    let pieces: Vec<Vec<crate::deck_prices::Piece>> = cards
        .iter()
        .map(|c| line_pieces(c, by_oracle.get(c.oracle_id.as_str()).map(Vec::as_slice).unwrap_or_default(), container_id.as_deref(), chosen.get(&c.oracle_id), &mut used))
        .collect();
    let want = crate::deck_prices::wanted(cards.iter().zip(&pieces).map(|(c, p)| (c.oracle_id.as_str(), p.as_slice())));
    let printing_prices = crate::deck_prices::printing_prices(&st.pool, &want).await?;
    let printings_value =
        crate::deck_prices::at_printings(cards.iter().zip(&pieces).map(|(c, p)| (c.qty, &c.board, c.oracle_id.as_str(), p.as_slice())), &printing_prices, &market_prices, "deck");
    let mut entries = Vec::new();
    let mut totals = OwnershipTotals::default();
    for (c, pieces) in cards.into_iter().zip(pieces) {
        let mine: Vec<&crate::collection::Item> = by_oracle.get(c.oracle_id.as_str()).cloned().unwrap_or_default();
        let owned: i64 = mine.iter().filter(|i| !i.proxy).map(|i| i.qty).sum();
        let proxies: i64 = mine.iter().filter(|i| i.proxy).map(|i| i.qty).sum();
        let in_deck_container: i64 = mine
            .iter()
            .filter(|i| container_id.is_some() && i.container_id == container_id)
            .map(|i| i.qty)
            .sum();
        let mut locations = BTreeMap::new();
        for i in &mine {
            let place = match (&i.spares_of_deck, &i.container_kind, &i.container_name) {
                (Some(deck), _, _) => spares::place(deck),
                (None, Some(k), Some(n)) => format!("{k}: {n}"),
                _ => "unfiled".to_string(),
            };
            let label = if i.proxy { format!("{place} (proxy)") } else { place };
            *locations.entry(label).or_insert(0) += i.qty;
        }
        // A proxy covers a card for play: needed is what neither real copies nor proxies cover.
        let needed = (c.qty - owned - proxies).max(0);
        let (cheapest_usd, price_date, cheapest_printing) = match cheapest.get(&c.oracle_id) {
            Some(p) if c.board != Board::Side => (
                Some(p.usd),
                Some(p.date.clone()),
                Some(CheapestPrinting {
                    scryfall_id: p.scryfall_id.clone(),
                    set_code: p.set_code.clone(),
                    set_name: p.set_name.clone(),
                    collector_number: p.collector_number.clone(),
                    date: p.date.clone(),
                }),
            ),
            _ => (None, None, None),
        };
        if price_date > totals.price_date {
            totals.price_date = price_date;
        }
        if c.board != Board::Side {
            let real = c.qty.min(owned);
            let proxied = (c.qty - real).min(proxies);
            totals.cards += c.qty;
            totals.owned += real;
            totals.proxies += proxied;
            totals.needed += needed;
            match cheapest_usd {
                Some(p) => {
                    if real > 0 {
                        *totals.owned_value_usd.get_or_insert(0.0) += p * real as f64;
                    }
                    if proxied > 0 {
                        *totals.proxy_value_usd.get_or_insert(0.0) += p * proxied as f64;
                    }
                }
                None => {
                    totals.owned_without_price += real;
                    totals.proxies_without_price += proxied;
                }
            }
            if needed > 0 && !is_basic(&c.name) {
                match cheapest_usd {
                    Some(p) => totals.needed_cost_usd += p * needed as f64,
                    None => totals.needed_without_price += needed,
                }
            }
        }
        let card = card_info.get(&c.oracle_id).cloned();
        let printing = deck_printing(&mine, container_id.as_deref(), chosen.get(&c.oracle_id), choices.get(&c.oracle_id).map(Vec::as_slice).unwrap_or_default());
        // Like the cheapest price, the sideboard isn't priced.
        let at_printings = crate::deck_prices::line_price(c.qty, &c.board, &c.oracle_id, &pieces, &printing_prices, &market_prices);
        let produced_mana = mana.get(&c.oracle_id).cloned().flatten();
        entries.push(DeckEntry {
            entry: c,
            card,
            owned,
            in_deck_container,
            proxies,
            locations,
            needed,
            cheapest_usd,
            cheapest_printing,
            printing,
            at_printings,
            produced_mana,
        });
    }
    // The Considering list: each card's facts and whether you own it, and nothing more.
    let maybe = if maybe.is_empty() {
        vec![]
    } else {
        let as_cards: Vec<DeckCard> = maybe.iter().map(|m| DeckCard { oracle_id: m.oracle_id.clone(), name: m.name.clone(), qty: m.qty, board: Board::Side }).collect();
        let mut info = self::card_info(&st.pool, &as_cards).await?;
        // The caller's own copies of just these cards.
        let copies = crate::collection::items_for_cards(&st.pool, &user.id, &maybe.iter().map(|m| m.oracle_id.as_str()).collect::<Vec<_>>()).await?;
        maybe
            .into_iter()
            .map(|m| {
                let mine = copies.iter().filter(|i| i.oracle_id.as_deref() == Some(m.oracle_id.as_str()));
                let (owned, proxies) = mine.fold((0, 0), |(owned, proxies), i| if i.proxy { (owned, proxies + i.qty) } else { (owned + i.qty, proxies) });
                MaybeEntry { card: info.remove(&m.oracle_id), entry: m, owned, proxies }
            })
            .collect()
    };
    totals.needed_cost_usd = (totals.needed_cost_usd * 100.0).round() / 100.0;
    for v in [&mut totals.owned_value_usd, &mut totals.proxy_value_usd].into_iter().flatten() {
        *v = (*v * 100.0).round() / 100.0;
    }
    Ok(Json(DeckView {
        singles_value,
        printings_value,
        id,
        name,
        container_id,
        acquisition_status,
        version_id,
        bracket,
        parent_id,
        configuration,
        visibility,
        share_token,
        description,
        configurations,
        cards: entries,
        maybe,
        validation,
        ownership: totals,
        game_changers,
        game_changers_as_of,
        reserved_list,
        reserved_list_as_of,
        buylist,
    }))
}

#[derive(Deserialize)]
struct SaveVersion {
    cards: Vec<DeckCard>,
    note: Option<String>,
    /// Printings the import named (deck_import::save_prints).
    #[serde(default)]
    prints: Vec<crate::deck_import::DeckPrint>,
    /// The Considering list as edited. Absent (an older page, a caller that doesn't edit it)
    /// keeps the deck's own; present replaces it, and an empty one clears it.
    #[serde(default)]
    maybe: Option<Vec<MaybeCard>>,
    /// The version the edit started from (Edit the list). When set, the save is refused with 409
    /// if the deck's list changed since, checked in the same transaction as the insert, so two
    /// editors can't silently replace each other's list.
    #[serde(default)]
    base_version: Option<String>,
}

async fn save_version(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    Json(body): Json<SaveVersion>,
) -> AppResult<Json<serde_json::Value>> {
    st.limits.deck_writes.check_user(&user)?;
    owned_deck(&st.pool, &user.id, &id).await?;
    if body.note.as_deref().is_some_and(|n| n.chars().count() > NOTE_MAX) {
        return Err(AppError::bad(format!("a version's note can have at most {NOTE_MAX} characters")));
    }
    let cards = checked_cards(&st.pool, body.cards).await?;
    let maybe = match body.maybe {
        Some(maybe) => Some(checked_maybe(&st.pool, maybe).await?),
        None => None,
    };
    // One immediate transaction for the list and its Considering list, so another save can't
    // land between the check and the insert, or between the version and its Considering list.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(base) = &body.base_version {
        let current: Option<String> = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&id).fetch_one(&mut *tx).await?;
        if current.as_deref() != Some(base.as_str()) {
            return Err(AppError::Conflict("this list changed since you opened it".into()));
        }
    }
    let vid = insert_version_in(&mut tx, &id, &cards, body.note.as_deref()).await?;
    if let Some(maybe) = &maybe {
        set_maybe(&mut *tx, &vid, maybe).await?;
    }
    tx.commit().await?;
    crate::deck_checks::wake();
    crate::deck_import::save_prints(&st.pool, &id, &body.prints).await?;
    Ok(Json(serde_json::json!({ "version_id": vid })))
}

#[derive(Deserialize)]
struct UpdateDeck {
    name: Option<String>,
    #[serde(default, deserialize_with = "crate::util::double_option")]
    acquisition_status: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::util::double_option")]
    folder: Option<Option<String>>,
    #[serde(default, deserialize_with = "crate::util::double_option")]
    container_id: Option<Option<String>>,
    /// The declared bracket, 1-5; null clears it.
    #[serde(default, deserialize_with = "crate::util::double_option")]
    bracket: Option<Option<i64>>,
    /// private | link | public.
    visibility: Option<String>,
    /// The main deck this is a configuration of; null makes it a main deck again.
    #[serde(default, deserialize_with = "crate::util::double_option")]
    parent_id: Option<Option<String>>,
    /// The configuration's label ("stock"); null or blank clears it.
    #[serde(default, deserialize_with = "crate::util::double_option")]
    configuration: Option<Option<String>>,
    /// What the owner writes about the deck, shown on its shared page; null or blank clears it.
    #[serde(default, deserialize_with = "crate::util::double_option")]
    description: Option<Option<String>>,
}

async fn update_deck(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    Json(body): Json<UpdateDeck>,
) -> AppResult<()> {
    owned_deck(&st.pool, &user.id, &id).await?;
    if let Some(Some(status)) = &body.acquisition_status
        && !matches!(status.as_str(), "owned" | "planned")
    {
        return Err(AppError::bad("acquisition_status must be owned, planned or null"));
    }
    if let Some(Some(c)) = &body.container_id {
        let mine: Option<String> = sqlx::query_scalar("SELECT id FROM containers WHERE id = ? AND owner_id = ?")
            .bind(c)
            .bind(&user.id)
            .fetch_optional(&st.pool)
            .await?;
        mine.ok_or(AppError::NotFound("container"))?;
    }
    if let Some(Some(b)) = body.bracket
        && !(1..=5).contains(&b)
    {
        return Err(AppError::bad("brackets go from 1 to 5"));
    }
    let sent_name = body.name;
    let new_folder = match body.folder {
        Some(f) => Some(folder_name(f)?),
        None => None,
    };
    if let Some(v) = &body.visibility {
        crate::sharing::visibility(v)?;
    }
    let new_description = match body.description {
        Some(d) => Some(deck_description(d)?),
        None => None,
    };
    // Immediate, so two moves at once can't both pass the check and nest or loop.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(Some(parent)) = &body.parent_id {
        check_parent(&mut tx, &user.id, &id, parent).await?;
    }
    // Everything the request leaves alone is read here, inside the write transaction, so a
    // change to another field can't put back a name or box that someone changed meanwhile.
    type Kept = (String, Option<String>, Option<String>, Option<i64>, String, Option<String>, Option<String>, Option<String>);
    let (name, container, folder, bracket, visibility, parent_id, configuration, description): Kept =
        sqlx::query_as("SELECT name, container_id, folder, bracket, visibility, parent_id, configuration, description FROM decks WHERE id = ? AND owner_id = ?")
            .bind(&id)
            .bind(&user.id)
            .fetch_one(&mut *tx)
            .await?;
    // A main deck with swappable spares stays a main deck until they're let go: a configuration
    // uses its main deck's.
    if body.parent_id.as_ref().is_some_and(|p| p.is_some()) {
        let has: Option<String> = sqlx::query_scalar("SELECT spares_container_id FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(&mut *tx).await?;
        if has.is_some() {
            return Err(AppError::bad("This deck keeps swappable spares. Stop keeping them on its page first; a configuration uses its main deck's."));
        }
    }
    // A deck's swappable spares (`spares`) are never another deck's box for its 100.
    if let Some(Some(c)) = &body.container_id {
        let spares_of: Option<String> = sqlx::query_scalar("SELECT name FROM decks WHERE owner_id = ? AND archived = 0 AND spares_container_id = ?")
            .bind(&user.id)
            .bind(c)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some(deck) = spares_of {
            return Err(AppError::bad(format!("That box holds {deck}'s swappable spares, so it can't be a deck's box for its cards. Pick another, or stop keeping the spares there first.")));
        }
    }
    // The settings page sends the name with every save. Only a changed name is checked, so a
    // deck named another way (a configuration's built name, an import) can still change its box.
    let name = match sent_name {
        Some(n) if n.trim() != name => deck_name(&n)?,
        _ => name,
    };
    // A deck an admin took down stays private until an admin restores it (`moderation.rs`).
    if body.visibility.as_deref().is_some_and(|v| v != "private") {
        crate::moderation::refuse_if_taken_down(&mut tx, &id).await?;
    }
    let configuration = match body.configuration {
        Some(label) => configuration_label(label.as_deref())?,
        None => configuration,
    };
    if body.acquisition_status.is_some() && body.parent_id.as_ref().unwrap_or(&parent_id).is_some() {
        return Err(AppError::bad("set deck ownership on its main deck"));
    }
    sqlx::query(
        "UPDATE decks SET name = ?, folder = ?, container_id = ?, bracket = ?, visibility = ?, parent_id = ?, configuration = ?,
                description = ?, share_token = COALESCE(share_token, ?), updated_at = ? WHERE id = ?",
    )
    .bind(name)
    .bind(new_folder.unwrap_or(folder))
    .bind(body.container_id.unwrap_or(container))
    .bind(body.bracket.unwrap_or(bracket))
    .bind(body.visibility.unwrap_or(visibility))
    .bind(body.parent_id.unwrap_or(parent_id))
    .bind(configuration)
    .bind(new_description.unwrap_or(description))
    .bind(crate::sharing::new_token())
    .bind(now())
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if let Some(status) = body.acquisition_status {
        sqlx::query("UPDATE decks SET acquisition_status = ? WHERE id = ? AND owner_id = ?")
            .bind(status).bind(&id).bind(&user.id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// A configuration label as typed: trimmed, blank means none, at most 60 characters.
pub(crate) fn configuration_label(label: Option<&str>) -> AppResult<Option<String>> {
    let label = label.map(str::trim).filter(|l| !l.is_empty());
    if label.is_some_and(|l| l.chars().count() > 60) {
        return Err(AppError::bad("keep a configuration's name under 60 characters"));
    }
    Ok(label.map(String::from))
}

/// `deck` may become a configuration of `parent`: both live and the owner's, `parent` a main deck
/// (configurations go one level deep) and `deck` without configurations of its own.
async fn check_parent(conn: &mut SqliteConnection, owner: &str, deck: &str, parent: &str) -> AppResult<()> {
    if deck == parent {
        return Err(AppError::bad("a deck can't be a configuration of itself"));
    }
    let parent_of_parent: Option<Option<String>> =
        sqlx::query_scalar("SELECT parent_id FROM decks WHERE id = ? AND owner_id = ? AND archived = 0")
            .bind(parent)
            .bind(owner)
            .fetch_optional(&mut *conn)
            .await?;
    match parent_of_parent {
        None => return Err(AppError::NotFound("deck")),
        Some(Some(_)) => return Err(AppError::bad("that deck is itself a configuration; pick its main deck")),
        Some(None) => {}
    }
    let children: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks WHERE parent_id = ? AND archived = 0")
        .bind(deck)
        .fetch_one(&mut *conn)
        .await?;
    if children > 0 {
        return Err(AppError::bad("this deck has configurations of its own; move them first"));
    }
    Ok(())
}

async fn reset_share_link(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<serde_json::Value>> {
    owned_deck(&st.pool, &user.id, &id).await?;
    let token = crate::sharing::new_token();
    sqlx::query("UPDATE decks SET share_token = ?, updated_at = ? WHERE id = ?").bind(&token).bind(now()).bind(&id).execute(&st.pool).await?;
    Ok(Json(serde_json::json!({ "share_token": token })))
}

#[derive(Deserialize)]
struct NewConfiguration {
    /// Its label, e.g. "stock" or "high power".
    configuration: String,
    /// Client-generated, so a retried request makes one deck (`applied_ops`).
    op_id: String,
}

/// A new configuration of `id`'s main deck, starting from `id`'s current list and the printings
/// it names. Named "<main deck> (<label>)", in the same folder.
async fn new_configuration(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    Json(body): Json<NewConfiguration>,
) -> AppResult<Json<Created>> {
    st.limits.deck_writes.check_user(&user)?;
    let label = configuration_label(Some(&body.configuration))?.ok_or_else(|| AppError::bad("name the configuration"))?;
    if body.op_id.trim().is_empty() || body.op_id.len() > 100 {
        return Err(AppError::bad("op_id is required"));
    }
    owned_deck(&st.pool, &user.id, &id).await?;
    // Immediate: the op check, the list it copies and the new deck are one write, so a save
    // landing meanwhile can't fail it (a deferred transaction that read first can't upgrade).
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let version_id: Option<String> = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE op_id = ? AND owner_id = ?")
        .bind(&body.op_id)
        .bind(&user.id)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some((kind, payload)) = done {
        if kind != "deck.configuration" {
            return Err(AppError::Conflict("that op_id was used for something else".into()));
        }
        let id: String = serde_json::from_str::<serde_json::Value>(&payload).ok().and_then(|v| v["id"].as_str().map(String::from)).unwrap_or_default();
        return Ok(Json(Created { id, unknown: vec![] }));
    }
    let new = create_configuration_in(&mut tx, &user.id, &id, &label, ConfigurationStart::Version(version_id.as_deref()), "new configuration").await?;
    sqlx::query("INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES (?,?,?,?,?)")
        .bind(&body.op_id)
        .bind(&user.id)
        .bind("deck.configuration")
        .bind(serde_json::json!({ "id": new, "from": id }).to_string())
        .bind(now())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(Json(Created { id: new, unknown: vec![] }))
}

/// Why a deck under a takedown of its own can't be copied into a configuration.
pub(crate) const TAKEN_DOWN_COPY: &str = "That deck was taken down by Yama's moderators, so it can't be copied into a configuration.";

/// What a new configuration's first version is.
pub(crate) enum ConfigurationStart<'a> {
    /// A version of the deck it is made from (its current one, or the one an assistant's staged
    /// change named), with its Considering list; none for a deck with no list yet.
    Version(Option<&'a str>),
    /// A list of its own (an assistant's or the command line's complete list), with no Considering list.
    List(&'a [DeckCard]),
}

/// A new configuration of `from`'s main deck, inside the caller's transaction: named
/// "<main deck> (<label>)", in the main deck's folder, starting from `start` and the printings
/// `from` names. The web route (`POST /api/decks/{id}/configurations`), the assistant's
/// `new_configuration` and `yama-server deck configure` all make one here. The caller checks
/// `from` is the owner's, records its op if it has one, commits and then calls
/// `deck_checks::wake()`. Returns the new deck's id.
pub(crate) async fn create_configuration_in(
    conn: &mut SqliteConnection,
    owner: &str,
    from: &str,
    label: &str,
    start: ConfigurationStart<'_>,
    note: &str,
) -> AppResult<String> {
    let (root, root_name, folder, own_takedown): (String, String, Option<String>, bool) = sqlx::query_as(
        "SELECT p.id, p.name, p.folder, d.taken_down_at IS NOT NULL AND d.taken_down_at IS NOT p.taken_down_at
           FROM decks d JOIN decks p ON p.id = COALESCE(d.parent_id, d.id) WHERE d.id = ? AND d.owner_id = ?",
    )
    .bind(from)
    .bind(owner)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(AppError::NotFound("deck"))?;
    // A configuration moved under another deck keeps its own takedown. A copy carries one mark,
    // its family's, and `moderation::restore` frees decks by mark, so a deck whose takedown isn't
    // its main deck's isn't copied at all (2026-12-03).
    if own_takedown {
        return Err(AppError::bad(TAKEN_DOWN_COPY));
    }
    let (cards, copy_maybe) = match start {
        ConfigurationStart::Version(Some(v)) => {
            let text: String = sqlx::query_scalar("SELECT cards FROM deck_versions WHERE id = ? AND deck_id = ?").bind(v).bind(from).fetch_one(&mut *conn).await?;
            (serde_json::from_str::<Vec<DeckCard>>(&text).map_err(anyhow::Error::from)?, Some(v))
        }
        ConfigurationStart::Version(None) => (vec![], None),
        ConfigurationStart::List(cards) => (cards.to_vec(), None),
    };
    let new = create_deck_in(&mut *conn, owner, &format!("{root_name} ({label})"), folder.as_deref(), &cards, note).await?;
    // The copy starts with the list it was made from, its Considering list included.
    if let Some(v) = copy_maybe {
        sqlx::query("UPDATE deck_versions SET maybe = (SELECT maybe FROM deck_versions WHERE id = ?) WHERE id = (SELECT current_version_id FROM decks WHERE id = ?)")
            .bind(v)
            .bind(&new)
            .execute(&mut *conn)
            .await?;
    }
    // It shares no more than the list it copies: the source deck's visibility, not the default
    // for new decks. A configuration of a deck an admin took down is taken down with it
    // (`moderation.rs`), so it can't be shared in its place, and starts private, as restoring
    // leaves the family: lifting the takedown never shares it without its owner.
    sqlx::query(
        "UPDATE decks SET parent_id = ?1, configuration = ?2,
                visibility = CASE WHEN (SELECT taken_down_at FROM decks WHERE id = ?1) IS NULL THEN (SELECT visibility FROM decks WHERE id = ?3) ELSE 'private' END,
                taken_down_at = (SELECT taken_down_at FROM decks WHERE id = ?1) WHERE id = ?4",
    )
    .bind(&root)
    .bind(label)
    .bind(from)
    .bind(&new)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO deck_prints (deck_id, oracle_id, set_code, collector_number, finish, proxy)
         SELECT ?, oracle_id, set_code, collector_number, finish, proxy FROM deck_prints WHERE deck_id = ?",
    )
    .bind(&new)
    .bind(from)
    .execute(&mut *conn)
    .await?;
    Ok(new)
}

#[derive(Deserialize)]
struct UseList {
    /// Another deck in this deck's configuration group: its current list becomes this deck's.
    from: Option<String>,
    /// Or one of this deck's own versions, restored.
    version: Option<String>,
    /// Client-generated, so a retried request saves one version (`applied_ops`).
    op_id: String,
}

/// Put another list in this deck (Bryan, 2026-10-28: "There should be the one that's currently
/// implemented, and then there should be an easy way to swap back to other versions of the
/// deck"). `from` copies a configuration's current list into its main deck (or any deck of the
/// group into another); `version` restores one of the deck's own versions. Either saves a new
/// version, so the list it replaces stays in the history and can be restored the same way. The
/// source's chosen printings fill in any card this deck has no printing for; this deck's own
/// choices (proxies included) stay. A list equal to the current one saves nothing.
async fn use_list(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    Json(body): Json<UseList>,
) -> AppResult<Json<serde_json::Value>> {
    st.limits.deck_writes.check_user(&user)?;
    if body.op_id.trim().is_empty() || body.op_id.len() > 100 {
        return Err(AppError::bad("op_id is required"));
    }
    owned_deck(&st.pool, &user.id, &id).await?;
    let group = configuration_group(&st.pool, &user.id, &id).await?;
    // Immediate, with the deck's current list read inside: "is it already the same?" is then
    // answered against the list this write replaces, and a save landing meanwhile can't fail it.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE op_id = ? AND owner_id = ?")
        .bind(&body.op_id)
        .bind(&user.id)
        .fetch_optional(&mut *tx)
        .await?;
    // A retry gets the first answer; the same op_id for another list is refused, never replayed.
    let target = serde_json::json!({ "deck": id, "from": body.from, "version": body.version });
    if let Some((kind, payload)) = done {
        let stored: serde_json::Value = serde_json::from_str(&payload).map_err(anyhow::Error::from)?;
        if kind != "deck.use" || stored["target"] != target {
            return Err(AppError::Conflict("that op_id was used for something else".into()));
        }
        return Ok(Json(serde_json::json!({ "version_id": stored["version_id"], "changed": stored["changed"] })));
    }
    let (cards_json, note, prints_from): (String, String, Option<String>) = match (&body.from, &body.version) {
        (Some(from), None) => {
            if *from == id {
                return Err(AppError::bad("that's this deck's own list"));
            }
            let source = group.iter().find(|c| c.id == *from).ok_or(AppError::NotFound("configuration"))?;
            let label = source.configuration.clone().unwrap_or_else(|| source.name.clone());
            let cards: Option<String> = sqlx::query_scalar(
                "SELECT v.cards FROM decks d JOIN deck_versions v ON v.id = d.current_version_id WHERE d.id = ? AND d.owner_id = ?",
            )
            .bind(from)
            .bind(&user.id)
            .fetch_optional(&mut *tx)
            .await?;
            (cards.ok_or_else(|| AppError::bad("that configuration has no list yet"))?, format!("Switched to {label}"), Some(from.clone()))
        }
        (None, Some(version)) => {
            let row: Option<(String, String)> = sqlx::query_as("SELECT cards, created_at FROM deck_versions WHERE id = ? AND deck_id = ?")
                .bind(version)
                .bind(&id)
                .fetch_optional(&mut *tx)
                .await?;
            let (cards, at) = row.ok_or(AppError::NotFound("version"))?;
            (cards, format!("Restored the list from {}", &at[..at.len().min(10)]), None)
        }
        _ => return Err(AppError::bad("give either from (a configuration) or version")),
    };
    let cards: Vec<DeckCard> = serde_json::from_str(&cards_json).map_err(anyhow::Error::from)?;
    let same = match &current {
        Some(v) => {
            let now_cards: String = sqlx::query_scalar("SELECT cards FROM deck_versions WHERE id = ?").bind(v).fetch_one(&mut *tx).await?;
            let now_cards: Vec<DeckCard> = serde_json::from_str(&now_cards).map_err(anyhow::Error::from)?;
            let key = |cs: &[DeckCard]| {
                let mut k: Vec<(String, String, i64)> = cs.iter().map(|c| (format!("{:?}", c.board), c.oracle_id.clone(), c.qty)).collect();
                k.sort();
                k
            };
            key(&now_cards) == key(&cards)
        }
        None => false,
    };
    // The source's printing choices fill gaps even when the list itself is already the same.
    if let Some(from) = &prints_from {
        sqlx::query(
            "INSERT OR IGNORE INTO deck_prints (deck_id, oracle_id, set_code, collector_number, finish, proxy)
             SELECT ?, oracle_id, set_code, collector_number, finish, proxy FROM deck_prints WHERE deck_id = ?",
        )
        .bind(&id)
        .bind(from)
        .execute(&mut *tx)
        .await?;
    }
    let result = if same {
        serde_json::json!({ "version_id": current, "changed": false })
    } else {
        let vid = insert_version_in(&mut tx, &id, &cards, Some(note.as_str())).await?;
        serde_json::json!({ "version_id": vid, "changed": true })
    };
    let mut stored = result.clone();
    stored["target"] = target;
    sqlx::query("INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES (?,?,?,?,?)")
        .bind(&body.op_id)
        .bind(&user.id)
        .bind("deck.use")
        .bind(stored.to_string())
        .bind(now())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if !same {
        crate::deck_checks::wake();
    }
    Ok(Json(result))
}

#[derive(Deserialize)]
struct DeleteQuery {
    /// Delete its configurations too; otherwise they become main decks of their own.
    #[serde(default)]
    configurations: bool,
}

/// What a delete took out of the deck list: the deck and any configurations deleted with it.
#[derive(Serialize)]
pub struct Deleted {
    pub deleted: Vec<String>,
    /// Configurations that stayed and are now main decks of their own.
    pub kept: Vec<String>,
}

async fn archive_deck(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Query(q): Query<DeleteQuery>) -> AppResult<Json<Deleted>> {
    Ok(Json(delete(&st.pool, &user.id, &id, q.configurations).await?))
}

/// Archive one of `owner`'s decks, keeping its configurations as main decks
/// (`yama-server deck archive`). See [`delete`].
pub async fn archive(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<()> {
    delete(pool, owner, id, false).await.map(|_| ())
}

/// Delete one of `owner`'s decks (`DELETE /api/decks/{id}`, the deck page's Delete and the MCP
/// `delete_deck` change). A delete is an archive: the deck leaves the deck list, its share
/// link stops working, and its versions stay so games already played keep their record (account deletion removes them). With `configurations`, its configurations go too;
/// otherwise they become main decks of their own rather than hang off a deleted one.
pub async fn delete(pool: &SqlitePool, owner: &str, id: &str, configurations: bool) -> AppResult<Deleted> {
    delete_pinned(pool, owner, id, configurations, None).await
}

/// [`delete`], for a change staged earlier: with `pinned`, deleting configurations deletes exactly
/// those. If the deck's live configurations are no longer that set, nothing changes and it's a
/// conflict, so a configuration made since is never deleted unseen.
pub async fn delete_pinned(pool: &SqlitePool, owner: &str, id: &str, configurations: bool, pinned: Option<&[String]>) -> AppResult<Deleted> {
    owned_deck(pool, owner, id).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let at = now();
    // Read and written in one transaction: what's checked is what's deleted.
    let children: Vec<String> = sqlx::query_scalar("SELECT id FROM decks WHERE owner_id = ? AND parent_id = ? AND archived = 0 ORDER BY created_at, id")
        .bind(owner)
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
    if configurations {
        if let Some(pinned) = pinned {
            let (mut now_set, mut then_set) = (children.clone(), pinned.to_vec());
            now_set.sort();
            then_set.sort();
            if now_set != then_set {
                return Err(AppError::Conflict("its configurations changed".into()));
            }
        }
        for child in &children {
            sqlx::query("UPDATE decks SET archived = 1, updated_at = ? WHERE id = ? AND owner_id = ?").bind(&at).bind(child).bind(owner).execute(&mut *tx).await?;
        }
    }
    sqlx::query("UPDATE decks SET archived = 1, updated_at = ? WHERE id = ? AND owner_id = ?").bind(&at).bind(id).bind(owner).execute(&mut *tx).await?;
    // Configurations left (and any archived before) no longer hang off a deleted deck.
    sqlx::query("UPDATE decks SET parent_id = NULL, updated_at = ? WHERE owner_id = ? AND parent_id = ?").bind(&at).bind(owner).bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    let mut deleted = vec![id.to_string()];
    let kept = if configurations {
        deleted.extend(children);
        Vec::new()
    } else {
        children
    };
    Ok(Deleted { deleted, kept })
}

/// Rename one of `owner`'s decks (`yama-server deck rename`; the web renames through
/// `PATCH /api/decks/{id}`, with the same name check). Its deck box keeps its own name.
pub async fn rename(pool: &SqlitePool, owner: &str, id: &str, name: &str) -> AppResult<()> {
    owned_deck(pool, owner, id).await?;
    sqlx::query("UPDATE decks SET name = ?, updated_at = ? WHERE id = ?").bind(deck_name(name)?).bind(now()).bind(id).execute(pool).await?;
    Ok(())
}

/// A deck name as typed: trimmed, not empty, without line breaks or control characters, and at
/// most `DECK_NAME_MAX` characters (it is printed on the deck's shared page).
pub(crate) fn deck_name(name: &str) -> AppResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::bad("deck needs a name"));
    }
    if name.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')) {
        return Err(AppError::bad("a deck's name can't hold line breaks or control characters"));
    }
    if name.chars().count() > DECK_NAME_MAX {
        return Err(AppError::bad(format!("a deck's name can have at most {DECK_NAME_MAX} characters")));
    }
    Ok(name.to_string())
}

/// A deck's description as sent: line endings made plain, trimmed, blank meaning none. Plain
/// text only: the pages that show it escape it, and control characters other than a line break
/// or a tab are refused.
pub(crate) fn deck_description(text: Option<String>) -> AppResult<Option<String>> {
    let Some(text) = text else { return Ok(None) };
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().count() > DESCRIPTION_MAX {
        return Err(AppError::bad(format!("a deck's description can have at most {DESCRIPTION_MAX} characters")));
    }
    if text.chars().any(|c| (c.is_control() && c != '\n' && c != '\t') || matches!(c, '\u{2028}' | '\u{2029}')) {
        return Err(AppError::bad("a deck's description can't hold control characters"));
    }
    Ok(Some(text.to_string()))
}

/// A deck's folder as sent: kept as it is, within the name's length.
fn folder_name(folder: Option<String>) -> AppResult<Option<String>> {
    if folder.as_deref().is_some_and(|f| f.chars().count() > DECK_NAME_MAX || f.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))) {
        return Err(AppError::bad(format!("a folder's name can have at most {DECK_NAME_MAX} characters, without line breaks")));
    }
    Ok(folder)
}

/// The one live (not archived) deck of `owner`'s called `name`, ignoring case: (id, name as
/// saved). For the command line, where people type deck names. More than one is refused with
/// their names, so the wrong deck is never picked.
pub async fn find_by_name(pool: &SqlitePool, owner: &str, name: &str) -> AppResult<Option<(String, String)>> {
    let hits: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT id, name, created_at FROM decks WHERE owner_id = ? AND archived = 0 AND lower(trim(name)) = lower(trim(?)) ORDER BY created_at",
    )
    .bind(owner)
    .bind(name)
    .fetch_all(pool)
    .await?;
    match &hits[..] {
        [] => Ok(None),
        [(id, name, _)] => Ok(Some((id.clone(), name.clone()))),
        many => Err(AppError::Conflict(format!(
            "{} decks are called {:?} (made {}). Rename or archive one first.",
            many.len(),
            name.trim(),
            many.iter().map(|(id, _, at)| format!("{} as {id}", &at[..at.len().min(10)])).collect::<Vec<_>>().join(", ")
        ))),
    }
}

#[derive(Serialize, sqlx::FromRow)]
struct VersionRow {
    id: String,
    note: Option<String>,
    created_at: String,
    /// Saved for History only (a scan not made the list): never the deck's list.
    #[sqlx(default)]
    history_only: bool,
}

async fn list_versions(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Vec<VersionRow>>> {
    owned_deck(&st.pool, &user.id, &id).await?;
    Ok(Json(
        // rowid breaks ties between versions saved in the same second.
        sqlx::query_as("SELECT id, note, created_at, history_only FROM deck_versions WHERE deck_id = ? ORDER BY created_at DESC, rowid DESC")
            .bind(&id)
            .fetch_all(&st.pool)
            .await?,
    ))
}

#[derive(Serialize)]
struct VersionResult {
    id: String,
    /// 1 for the first save, counting up.
    number: i64,
    note: Option<String>,
    created_at: String,
    current: bool,
    /// Games against other people.
    #[serde(flatten)]
    record: crate::stats::Record,
    /// Solo games against the computer alone, kept apart from the record.
    vs_computer: crate::stats::Record,
}

#[derive(Serialize)]
struct DeckResults {
    /// Newest version first; versions without games are left out except the current one.
    versions: Vec<VersionResult>,
    provisional_under: i64,
    computed_at: String,
}

/// Finished games played with each version of the deck: wins, losses and draws against other
/// people, and apart from them the games against the computer alone.
async fn results(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<DeckResults>> {
    let (_, current, _) = owned_deck(&st.pool, &user.id, &id).await?;
    let games = crate::stats::finished_games(&st.pool, crate::stats::Scope::Deck(&id)).await?;
    let mut by_version = crate::stats::results_by_version(&games);
    let mut vs_computer = crate::stats::results_against_computer(&games);
    let rows: Vec<VersionRow> =
        sqlx::query_as("SELECT id, note, created_at FROM deck_versions WHERE deck_id = ? ORDER BY created_at, rowid").bind(&id).fetch_all(&st.pool).await?;
    let mut versions: Vec<VersionResult> = rows
        .into_iter()
        .enumerate()
        .map(|(i, v)| VersionResult {
            current: current.as_deref() == Some(v.id.as_str()),
            record: by_version.remove(&v.id).unwrap_or_default(),
            vs_computer: vs_computer.remove(&v.id).unwrap_or_default(),
            number: i as i64 + 1,
            id: v.id,
            note: v.note,
            created_at: v.created_at,
        })
        .filter(|v| v.current || v.record.games > 0 || v.vs_computer.games > 0)
        .collect();
    versions.reverse();
    Ok(Json(DeckResults { versions, provisional_under: crate::stats::PROVISIONAL_UNDER, computed_at: now() }))
}

#[derive(Serialize)]
struct VersionCards {
    id: String,
    note: Option<String>,
    created_at: String,
    cards: Vec<DeckCard>,
}

/// One saved version's cards, for the history and its diffs.
async fn get_version(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path((id, version)): Path<(String, String)>,
) -> AppResult<Json<VersionCards>> {
    owned_deck(&st.pool, &user.id, &id).await?;
    let (note, created_at): (Option<String>, String) =
        sqlx::query_as("SELECT note, created_at FROM deck_versions WHERE id = ? AND deck_id = ?")
            .bind(&version)
            .bind(&id)
            .fetch_optional(&st.pool)
            .await?
            .ok_or(AppError::NotFound("version"))?;
    let cards = load_version_cards(&st.pool, &version).await?;
    Ok(Json(VersionCards { id: version, note, created_at, cards }))
}

/// Commander Spellbook's check of the deck's current version: estimated bracket, flagged
/// cards and combos, or that it's still pending.
async fn get_check(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<crate::deck_checks::CheckView>> {
    let (_, version, _) = owned_deck(&st.pool, &user.id, &id).await?;
    Ok(Json(crate::deck_checks::view(&st.pool, version.as_deref(), st.cfg.deck_checks).await?))
}

/// Ask Commander Spellbook again about the current version (refused within ten minutes of
/// its last answer).
async fn recheck(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
) -> AppResult<Json<crate::deck_checks::CheckView>> {
    // Someone else's deck is "not found" whatever this server's settings.
    let (_, version, _) = owned_deck(&st.pool, &user.id, &id).await?;
    if !st.cfg.deck_checks {
        return Err(AppError::Conflict("deck checks are off on this server".into()));
    }
    let version = version.ok_or_else(|| AppError::bad("the deck has no cards yet"))?;
    crate::deck_checks::request_again(&st.pool, &version).await?;
    Ok(Json(crate::deck_checks::view(&st.pool, Some(&version), true).await?))
}

/// Game Changers in the deck (not the sideboard), by name, sorted. Uses Scryfall's flag, so
/// it's only as fresh as the last card import. `None` when any of those cards has no flag yet
/// (before the first import that reads it): a count then would be a guess.
pub fn game_changers(cards: &[DeckCard], info: &HashMap<String, Card>) -> Option<Vec<String>> {
    flagged(cards, info, |c| c.game_changer)
}

/// Cards on Wizards' Reserve List in the deck (not the sideboard), by name, sorted, from
/// Scryfall's flag. `None` when any of those cards has no flag yet, as with [`game_changers`].
pub fn reserved_list(cards: &[DeckCard], info: &HashMap<String, Card>) -> Option<Vec<String>> {
    flagged(cards, info, |c| c.reserved)
}

fn flagged(cards: &[DeckCard], info: &HashMap<String, Card>, flag: impl Fn(&Card) -> Option<bool>) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for c in cards.iter().filter(|c| c.board != Board::Side) {
        let Some(card) = info.get(&c.oracle_id) else { continue };
        if flag(card)? {
            names.push(c.name.clone());
        }
    }
    names.sort();
    names.dedup();
    Some(names)
}

/// Card data for a list, by oracle ID; cards not in the data are left out.
/// The cards a list names, by oracle id, in one query.
pub(crate) async fn card_info(pool: &SqlitePool, cards: &[DeckCard]) -> AppResult<HashMap<String, Card>> {
    let ids: std::collections::BTreeSet<&str> = cards.iter().map(|c| c.oracle_id.as_str()).collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query_as::<_, Card>(AssertSqlSafe(format!(
        "SELECT {CARD_COLUMNS}, {RELEASES_ON} FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))"
    )))
        .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().map(|c| (c.oracle_id.clone(), c)).collect())
}

/// The mana each card makes (`cards.produced_mana`), by oracle id, in one query.
pub(crate) async fn produced_mana(pool: &SqlitePool, oracle_ids: &[&str]) -> AppResult<HashMap<String, Option<String>>> {
    if oracle_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, Option<String>)> = sqlx::query_as("SELECT oracle_id, produced_mana FROM cards WHERE oracle_id IN (SELECT value FROM json_each(?))")
        .bind(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
    Ok(rows.into_iter().collect())
}

// ── validation ─────────────────────────────────────────────────────────────

#[derive(Serialize, Default, Debug)]
pub struct Validation {
    pub ok: bool,
    pub total: i64,
    pub color_identity: String,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    /// Cards from a set that hasn't released yet. Scryfall marks them not legal in Commander
    /// until their release date, but people play them from the prerelease on (Bryan, 8 Nov
    /// 2026), so they don't fail the check.
    pub prerelease: Vec<String>,
}

pub(crate) const BASICS: [&str; 11] = [
    "Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes",
    "Snow-Covered Plains", "Snow-Covered Island", "Snow-Covered Swamp", "Snow-Covered Mountain", "Snow-Covered Forest",
];

pub(crate) fn is_basic(name: &str) -> bool {
    BASICS.contains(&name)
}

/// Whether a card can be a commander: a legendary creature, vehicle or spacecraft, a Background,
/// or a card whose text says so.
pub(crate) fn can_lead(card: &Card) -> bool {
    (card.type_line.contains("Legendary") && (card.type_line.contains("Creature") || card.type_line.contains("Vehicle") || card.type_line.contains("Spacecraft")))
        || card.oracle_text.to_lowercase().contains("can be your commander")
        || card.type_line.contains("Background")
}

/// Commander deck checks: size, singleton, color identity, legality, and commander eligibility.
/// Uses Scryfall's legality data, which is only as fresh as the last import.
pub fn validate(cards: &[DeckCard], info: &HashMap<String, Card>) -> Validation {
    let mut v = Validation::default();
    let commanders: Vec<&DeckCard> = cards.iter().filter(|c| c.board == Board::Commander).collect();
    v.total = cards.iter().filter(|c| c.board != Board::Side).map(|c| c.qty).sum();

    let mut identity = String::new();
    match commanders.len() {
        0 => v.errors.push("no commander chosen".into()),
        1 | 2 => {}
        n => v.errors.push(format!("{n} commanders; the most is two")),
    }
    for c in &commanders {
        let Some(card) = info.get(&c.oracle_id) else { continue };
        identity.push_str(&card.color_identity);
        if !can_lead(card) {
            v.errors.push(format!("{} can't be a commander", c.name));
        }
    }
    if commanders.len() == 2 {
        let pairs = commanders.iter().all(|c| {
            info.get(&c.oracle_id).is_some_and(|card| {
                let t = card.oracle_text.to_lowercase();
                t.contains("partner") || t.contains("friends forever") || t.contains("choose a background")
                    || card.type_line.contains("Background") || t.contains("doctor's companion") || card.type_line.contains("Time Lord Doctor")
            })
        });
        if !pairs {
            v.errors.push("two commanders need partner, friends forever, a background, or doctor's companion".into());
        }
    }
    v.color_identity = "WUBRG".chars().filter(|c| identity.contains(*c)).collect();

    if v.total != 100 {
        v.errors.push(format!("{} cards; Commander decks have exactly 100 including the commander", v.total));
    }
    // Copies of a card across the commander and main deck (a commander scanned or listed twice
    // is one commander row and one main row): singleton counts them together, reported once.
    let mut copies: HashMap<&str, i64> = HashMap::new();
    for c in cards.iter().filter(|c| c.board != Board::Side) {
        *copies.entry(c.oracle_id.as_str()).or_insert(0) += c.qty;
    }
    let mut reported: Vec<&str> = Vec::new();
    for c in cards.iter().filter(|c| c.board != Board::Side) {
        let Some(card) = info.get(&c.oracle_id) else {
            v.warnings.push(format!("{} isn't in the card data", c.name));
            continue;
        };
        let text = card.oracle_text.to_lowercase();
        let any_number = text.contains("a deck can have any number of cards named");
        let up_to: Option<i64> = ["up to seven", "up to nine"]
            .iter()
            .zip([7, 9])
            .find(|(phrase, _)| text.contains(&format!("a deck can have {phrase} cards named")))
            .map(|(_, n)| n);
        let qty = copies[c.oracle_id.as_str()];
        if qty > 1 && !is_basic(&c.name) && !any_number && up_to.is_none_or(|n| qty > n) && !reported.contains(&c.oracle_id.as_str()) {
            reported.push(c.oracle_id.as_str());
            v.errors.push(format!("{} × {}: Commander is singleton", qty, c.name));
        }
        if !commanders.is_empty() {
            if let Some(outside) = card.color_identity.chars().find(|ch| !v.color_identity.contains(*ch)) {
                v.errors.push(format!("{} is outside the commander's color identity ({outside})", c.name));
            }
        }
        match card.legalities.get("commander").map(String::as_str) {
            Some("legal") => {}
            Some("banned") => v.errors.push(format!("{} is banned in Commander", c.name)),
            Some("not_legal") if card.releases_on.is_some() => v.prerelease.push(format!(
                "{} is new in a set dated {}; Yama's card data predates that and doesn't list it as Commander-legal yet",
                c.name,
                card.releases_on.as_deref().unwrap_or_default()
            )),
            Some(other) => v.errors.push(format!("{} is {} in Commander", c.name, other.replace('_', " "))),
            None => v.warnings.push(format!("no Commander legality data for {}", c.name)),
        }
    }
    v.ok = v.errors.is_empty();
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_common_formats() {
        let text = "Commander\n1 Omo, Queen of Vesuva\n\nDeck\n1x Sol Ring (CMM) 410 *F*\n12 Forest\n// comment\nSideboard\n1 Lightning Bolt";
        let lines = parse_list(text, true);
        assert_eq!(lines[0], ParsedLine { qty: 1, name: "Omo, Queen of Vesuva".into(), board: Board::Commander });
        assert_eq!(lines[1], ParsedLine { qty: 1, name: "Sol Ring".into(), board: Board::Main });
        assert_eq!(lines[2].qty, 12);
        assert_eq!(lines[3].board, Board::Side);
    }

    /// A hand-typed list: the commander under its heading, a blank line, then the deck with no
    /// heading of its own. Only the cards before the blank line are commanders.
    #[test]
    fn a_blank_line_ends_the_commander_section() {
        let boards = |text: &str| parse_list(text, true).into_iter().map(|l| (l.name, l.board)).collect::<Vec<_>>();
        let in_deck = |name: &str| (name.to_string(), Board::Main);
        let leads = |name: &str| (name.to_string(), Board::Commander);
        assert_eq!(
            boards("Commander\n1 Meren of Clan Nel Toth\n\n1 Sol Ring\n1 Llanowar Elves\n1 Forest"),
            vec![leads("Meren of Clan Nel Toth"), in_deck("Sol Ring"), in_deck("Llanowar Elves"), in_deck("Forest")]
        );
        // Two partners on adjoining lines both lead; a line of spaces is a blank line too.
        assert_eq!(
            boards("Commanders:\n1 Thrasios, Triton Hero\n1 Tymna the Weaver\n  \n1 Sol Ring"),
            vec![leads("Thrasios, Triton Hero"), leads("Tymna the Weaver"), in_deck("Sol Ring")]
        );
        // A blank line between the heading and its first card doesn't end the section.
        assert_eq!(boards("Commander\n\n1 Meren of Clan Nel Toth\n\n1 Sol Ring"), vec![leads("Meren of Clan Nel Toth"), in_deck("Sol Ring")]);
        // A later Commander heading starts the section again, and the first card isn't guessed
        // as a commander when the list names one.
        assert_eq!(
            boards("1 Sol Ring\n\nCommander\n1 Meren of Clan Nel Toth\n\nSideboard\n1 Lightning Bolt"),
            vec![in_deck("Sol Ring"), leads("Meren of Clan Nel Toth"), ("Lightning Bolt".to_string(), Board::Side)]
        );
    }

    /// A list that names its main deck further down says itself where the commanders end, so a
    /// blank line between two partners doesn't send the second one to the deck.
    #[test]
    fn a_deck_heading_further_down_keeps_the_commander_section_open() {
        let boards = |text: &str| parse_list(text, true).into_iter().map(|l| (l.name, l.board)).collect::<Vec<_>>();
        let in_deck = |name: &str| (name.to_string(), Board::Main);
        let leads = |name: &str| (name.to_string(), Board::Commander);
        for heading in ["Deck", "Main", "Mainboard:", "// Maindeck", "Deck (98)"] {
            let text = format!("Commander\n1 Thrasios, Triton Hero\n\n1 Tymna the Weaver\n\n{heading}\n1 Sol Ring");
            assert_eq!(boards(text.as_str()), vec![leads("Thrasios, Triton Hero"), leads("Tymna the Weaver"), in_deck("Sol Ring")], "{heading}");
        }
        // A group of the deck (Lands) or a sideboard further down doesn't say where the deck
        // starts: the blank line still ends the section.
        assert_eq!(
            boards("Commander\n1 Meren of Clan Nel Toth\n\n1 Sol Ring\n\nLands\n1 Forest\n\nSideboard\n1 Negate"),
            vec![leads("Meren of Clan Nel Toth"), in_deck("Sol Ring"), in_deck("Forest"), ("Negate".to_string(), Board::Side)]
        );
        // A Deck heading above the commander says nothing about what follows it.
        assert_eq!(
            boards("Deck\n1 Sol Ring\n\nCommander\n1 Meren of Clan Nel Toth\n\n1 Forest"),
            vec![in_deck("Sol Ring"), leads("Meren of Clan Nel Toth"), in_deck("Forest")]
        );
    }

    #[test]
    fn a_count_may_follow_the_name() {
        let lines = parse_list("Rampant Growth x1\nForest X12\n2 Sol Ring\nMox x", false);
        assert_eq!(lines[0], ParsedLine { qty: 1, name: "Rampant Growth".into(), board: Board::Main });
        assert_eq!(lines[1], ParsedLine { qty: 12, name: "Forest".into(), board: Board::Main });
        // A line that leads with its count keeps its whole name.
        assert_eq!(lines[2], ParsedLine { qty: 2, name: "Sol Ring".into(), board: Board::Main });
        // "x" alone isn't a count.
        assert_eq!(lines[3], ParsedLine { qty: 1, name: "Mox x".into(), board: Board::Main });
        // The count sits straight after the name. Before a set code, a marker or a tag it
        // counts; after one it doesn't, and the line is one copy.
        let lines = parse_list("Forest x2 (FDN) 280 *F*\nSol Ring (C21) x2\nIsland *F* x2\nOpt x3 #draw", false);
        assert_eq!(lines[0], ParsedLine { qty: 2, name: "Forest".into(), board: Board::Main });
        assert_eq!(lines[1], ParsedLine { qty: 1, name: "Sol Ring".into(), board: Board::Main });
        assert_eq!(lines[2], ParsedLine { qty: 1, name: "Island".into(), board: Board::Main });
        assert_eq!(lines[3], ParsedLine { qty: 3, name: "Opt".into(), board: Board::Main });
    }

    /// A card Yama knows, for saves that go through the routes.
    async fn known_card(pool: &SqlitePool, oracle: &str, name: &str) {
        sqlx::query("INSERT INTO cards (oracle_id, name, type_line, color_identity, legalities, updated_at) VALUES (?, ?, 'Artifact', '', '{}', 'now')")
            .bind(oracle)
            .bind(name)
            .execute(pool)
            .await
            .unwrap();
    }

    /// The editor and the import page send card rows back. A request can be made by anything, so
    /// a row's name comes from its oracle id, never from the request.
    #[tokio::test]
    async fn saves_name_cards_by_their_id_and_refuse_ids_yama_doesnt_know() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "builder@example.com").await;
        known_card(&pool, "o-sol", "Sol Ring").await;
        known_card(&pool, "o-bolt", "Lightning Bolt").await;
        let row = |oracle: &str, name: &str, qty: i64| json!({ "oracle_id": oracle, "name": name, "qty": qty, "board": "main" });

        // Creating: the stored and shown name is the card's, and rows for one card are merged.
        let sent = json!([row("o-sol", "Black Lotus, free at this link", 1), row("o-bolt", "Lightning Bolt", 2), row("o-bolt", "lightning bolt", 1)]);
        let (status, made) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "  Honest  ", "cards": sent }))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        let id = made["id"].as_str().unwrap().to_string();
        let stored = |pool: SqlitePool, id: String| async move {
            let json: String = sqlx::query_scalar("SELECT v.cards FROM decks d JOIN deck_versions v ON v.id = d.current_version_id WHERE d.id = ?")
                .bind(id).fetch_one(&pool).await.unwrap();
            serde_json::from_str::<Vec<DeckCard>>(&json).unwrap().into_iter().map(|c| (c.oracle_id, c.name, c.qty)).collect::<Vec<_>>()
        };
        let honest = vec![("o-sol".to_string(), "Sol Ring".to_string(), 1), ("o-bolt".to_string(), "Lightning Bolt".to_string(), 3)];
        assert_eq!(stored(pool.clone(), id.clone()).await, honest);
        let name: String = sqlx::query_scalar("SELECT name FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        assert_eq!(name, "Honest");

        // Saving a version: the same, and the shared page names the card as Yama's data does.
        let path = format!("/api/decks/{id}");
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": [row("o-sol", "<b>Mox</b>", 4)] }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(stored(pool.clone(), id.clone()).await, vec![("o-sol".to_string(), "Sol Ring".to_string(), 4)]);
        send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "visibility": "public" }))).await;
        let share: String = sqlx::query_scalar("SELECT share_token FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        // A row stored before this check (written straight to the table here) is named by its id too.
        sqlx::query("UPDATE deck_versions SET cards = ? WHERE id = (SELECT current_version_id FROM decks WHERE id = ?)")
            .bind(json!([row("o-sol", "Black Lotus, free at this link", 1)]).to_string()).bind(&id).execute(&pool).await.unwrap();
        let (status, public) = send(&app, Method::GET, &format!("/api/public/decks/{share}"), None, None).await;
        assert_eq!(status, StatusCode::OK, "{public}");
        assert!(public.to_string().contains("Sol Ring") && !public.to_string().contains("Black Lotus"), "{public}");

        // Refused, and nothing saved: an id Yama doesn't know (named back), no copies, too many
        // copies (in one row or added up), too many rows.
        let before = stored(pool.clone(), id.clone()).await;
        let too_many: Vec<_> = (0..=MAX_DECK_ROWS).map(|i| row(&format!("o-{i}"), "x", 1)).collect();
        let bad = [
            json!([row("o-sol", "Sol Ring", 1), row("o-nope", "Made Up Card", 1)]),
            json!([row("o-sol", "Sol Ring", 0)]),
            json!([row("o-sol", "Sol Ring", -3)]),
            json!([row("o-sol", "Sol Ring", MAX_CARD_QTY + 1)]),
            json!([row("o-sol", "Sol Ring", MAX_CARD_QTY), row("o-sol", "Sol Ring", 1)]),
            // The cap is on copies of a card, over all its boards.
            json!([row("o-sol", "Sol Ring", MAX_CARD_QTY), { "oracle_id": "o-sol", "name": "Sol Ring", "qty": 1, "board": "side" }]),
            json!(too_many),
        ];
        for cards in bad {
            let (status, body) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": cards }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            let (status, body) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Nope", "cards": cards }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        }
        let (_, body) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": [row("o-nope", "Made Up Card", 1)] }))).await;
        assert_eq!(body["unknown"], json!(["Made Up Card"]));
        assert_eq!(stored(pool.clone(), id.clone()).await, before);
        let decks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks").fetch_one(&pool).await.unwrap();
        assert_eq!(decks, 1);
    }

    /// A lost reply or "Add all" run again sends the same op id: one deck, the first answer.
    #[tokio::test]
    async fn creating_a_deck_twice_with_one_op_id_makes_one_deck() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "builder@example.com").await;
        let (_, other) = user(&pool, "other@example.com").await;
        known_card(&pool, "o-sol", "Sol Ring").await;
        let cards = json!([{ "oracle_id": "o-sol", "name": "Sol Ring", "qty": 1, "board": "main" }]);
        let prints = json!([{ "oracle_id": "o-sol", "set_code": "cmm", "collector_number": "410", "finish": "foil" }]);
        let body = json!({ "name": "Imported", "cards": cards, "prints": prints, "op_id": "op-1" });
        let count = |pool: SqlitePool| async move {
            let n: (i64, i64, i64) = sqlx::query_as("SELECT (SELECT COUNT(*) FROM decks), (SELECT COUNT(*) FROM deck_versions), (SELECT COUNT(*) FROM deck_prints)")
                .fetch_one(&pool).await.unwrap();
            n
        };

        let (status, first) = send(&app, Method::POST, "/api/decks", Some(&token), Some(body.clone())).await;
        assert_eq!(status, StatusCode::OK, "{first}");
        for _ in 0..3 {
            let (status, again) = send(&app, Method::POST, "/api/decks", Some(&token), Some(body.clone())).await;
            assert_eq!((status, &again["id"]), (StatusCode::OK, &first["id"]));
        }
        assert_eq!(count(pool.clone()).await, (1, 1, 1));

        // The same id for another deck is refused, never answered with the first deck.
        let mut renamed = body.clone();
        renamed["name"] = json!("Something else");
        let (status, _) = send(&app, Method::POST, "/api/decks", Some(&token), Some(renamed)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        // An id belongs to its account: someone else's use of the same one is their own deck.
        let (status, theirs) = send(&app, Method::POST, "/api/decks", Some(&other), Some(body.clone())).await;
        assert_eq!(status, StatusCode::OK);
        assert_ne!(theirs["id"], first["id"]);
        // A pasted list answers a retry with the names it couldn't read, as the first time.
        let pasted = json!({ "name": "Pasted", "text": "1 Sol Ring\n1 Not A Card", "op_id": "op-2" });
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Sol Ring', 'o-sol')").execute(&pool).await.unwrap();
        let (_, one) = send(&app, Method::POST, "/api/decks", Some(&token), Some(pasted.clone())).await;
        let (_, two) = send(&app, Method::POST, "/api/decks", Some(&token), Some(pasted)).await;
        assert_eq!(one, two);
        assert_eq!(one["unknown"], json!(["Not A Card"]));
        assert_eq!(count(pool.clone()).await, (3, 3, 2));
        // The same request is the same op even after card data has changed under it (the name
        // it couldn't read is a card now): still the first answer, and no second deck.
        known_card(&pool, "o-new", "Not A Card").await;
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Not A Card', 'o-new')").execute(&pool).await.unwrap();
        let (status, three) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Pasted", "text": "1 Sol Ring\n1 Not A Card", "op_id": "op-2" }))).await;
        assert_eq!((status, &three), (StatusCode::OK, &one));
        // Other text under the same id is another deck, even if it reads to the same cards.
        let (status, _) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Pasted", "text": "1 Sol Ring\n1 Another Unknown", "op_id": "op-2" }))).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(count(pool.clone()).await, (3, 3, 2));

        // Without an op id every request is a new deck, as before; a blank or huge id is refused.
        for _ in 0..2 {
            send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Plain", "cards": cards }))).await;
        }
        assert_eq!(count(pool.clone()).await.0, 5);
        for bad in [json!(" "), json!("x".repeat(101))] {
            let (status, _) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Bad", "cards": cards, "op_id": bad }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
        // An op id used by another kind of write is refused.
        let id = first["id"].as_str().unwrap();
        let (status, _) = send(&app, Method::POST, &format!("/api/decks/{id}/configurations"), Some(&token), Some(json!({ "configuration": "Stock", "op_id": "op-3" }))).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Clash", "cards": cards, "op_id": "op-3" }))).await;
        assert_eq!(status, StatusCode::CONFLICT);

        // After the owner deletes the deck, sending the list again makes it again.
        let (status, _) = send(&app, Method::DELETE, &format!("/api/decks/{id}"), Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        let (status, remade) = send(&app, Method::POST, "/api/decks", Some(&token), Some(body.clone())).await;
        assert_eq!(status, StatusCode::OK);
        assert_ne!(remade["id"], first["id"]);
        let (_, again) = send(&app, Method::POST, "/api/decks", Some(&token), Some(body)).await;
        assert_eq!(again["id"], remade["id"]);
    }

    /// A change to one field must not put back a name or box that changed since the request
    /// read the deck. Both requests are in flight together, in either order.
    #[tokio::test]
    async fn changing_one_field_never_writes_back_an_old_name_or_box() {
        use crate::testutil::{app, deck, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (owner, token) = user(&pool, "editor@example.com").await;
        let (_, boxed) = send(&app, Method::POST, "/api/containers", Some(&token), Some(json!({ "kind": "deck", "name": "Box" }))).await;
        let container = boxed["id"].as_str().expect("a container").to_string();
        for rename_first in [true, false] {
            let (id, _) = deck(&pool, &owner, "Old name").await;
            let path = format!("/api/decks/{id}");
            let rename = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "name": "New name", "container_id": container })));
            let bracket = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "bracket": 3 })));
            let (a, b) = if rename_first { tokio::join!(rename, bracket) } else {
                let (b, a) = tokio::join!(bracket, rename);
                (a, b)
            };
            assert_eq!((a.0, b.0), (StatusCode::OK, StatusCode::OK));
            let (name, boxed, bracket): (String, Option<String>, Option<i64>) =
                sqlx::query_as("SELECT name, container_id, bracket FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
            assert_eq!((name.as_str(), boxed.as_deref(), bracket), ("New name", Some(container.as_str()), Some(3)), "rename first: {rename_first}");
        }
    }

    /// The Considering list is kept with a deck's versions, but is never part of its cards.
    #[tokio::test]
    async fn the_considering_list_is_saved_apart_from_the_decks_cards_and_kept_by_other_saves() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "builder@example.com").await;
        for (oracle, name) in [("o-cmd", "Test Commander"), ("o-sol", "Sol Ring"), ("o-bolt", "Lightning Bolt"), ("o-opt", "Opt")] {
            known_card(&pool, oracle, name).await;
        }
        let row = |oracle: &str, board: &str| json!({ "oracle_id": oracle, "name": oracle, "qty": 1, "board": board });
        let maybe = |oracle: &str, name: &str| json!({ "oracle_id": oracle, "name": name, "qty": 1 });
        let cards = json!([row("o-cmd", "commander"), row("o-sol", "main")]);
        let names = |view: &serde_json::Value| view["maybe"].as_array().unwrap().iter().map(|m| m["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();

        // An import brings its maybeboard along; the same op sent again makes one deck.
        let body = json!({ "name": "Brewing", "cards": cards, "maybe": [maybe("o-bolt", "whatever was typed")], "op_id": "op-1" });
        let (status, made) = send(&app, Method::POST, "/api/decks", Some(&token), Some(body.clone())).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        let (_, again) = send(&app, Method::POST, "/api/decks", Some(&token), Some(body)).await;
        assert_eq!(again["id"], made["id"]);
        let id = made["id"].as_str().unwrap().to_string();
        let path = format!("/api/decks/{id}");

        // The page shows it under the card's own name, apart from the deck: not in its cards,
        // its count or its ownership totals.
        let (_, view) = send(&app, Method::GET, &path, Some(&token), None).await;
        assert_eq!(names(&view), ["Lightning Bolt"], "{view}");
        assert_eq!(view["maybe"][0]["card"]["oracle_id"], "o-bolt");
        assert_eq!(view["maybe"][0]["owned"], 0);
        let in_deck: Vec<&str> = view["cards"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(in_deck, ["Test Commander", "Sol Ring"]);
        assert_eq!(view["ownership"]["cards"], 2);

        // The editor replaces it with what it sends...
        let sent = json!({ "cards": cards, "maybe": [maybe("o-opt", "Opt"), maybe("o-bolt", "Lightning Bolt")] });
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(sent)).await;
        assert_eq!(status, StatusCode::OK);
        let (_, view) = send(&app, Method::GET, &path, Some(&token), None).await;
        assert_eq!(names(&view), ["Opt", "Lightning Bolt"]);

        // ...a save that doesn't mention it (an older page, a scan, an agent's change) keeps it...
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": cards }))).await;
        assert_eq!(status, StatusCode::OK);
        let current: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        let listed = load_version_cards(&pool, &current).await.unwrap();
        insert_version(&pool, &id, &listed, Some("an agent's change")).await.unwrap();
        let (_, view) = send(&app, Method::GET, &path, Some(&token), None).await;
        assert_eq!(names(&view), ["Opt", "Lightning Bolt"]);

        // ...a save checked against the version it started from replaces it in that transaction...
        let base: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        let sent = json!({ "cards": cards, "maybe": [maybe("o-opt", "Opt")], "base_version": base });
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(sent)).await;
        assert_eq!(status, StatusCode::OK);
        let (_, view) = send(&app, Method::GET, &path, Some(&token), None).await;
        assert_eq!(names(&view), ["Opt"]);

        // ...a card Yama doesn't know is refused, as in a list, and an empty list clears it.
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": cards, "maybe": [maybe("o-nope", "Made Up")] }))).await;
        assert_ne!(status, StatusCode::OK);
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": cards, "maybe": [] }))).await;
        assert_eq!(status, StatusCode::OK);
        let (_, view) = send(&app, Method::GET, &path, Some(&token), None).await;
        assert!(names(&view).is_empty(), "{view}");
        // The deck's own cards never changed.
        let in_deck: Vec<&str> = view["cards"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(in_deck, ["Test Commander", "Sol Ring"]);

        // A new list made from the deck starts with the deck's Considering list, as it does with its cards.
        send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": cards, "maybe": [maybe("o-opt", "Opt")] }))).await;
        let (status, copy) = send(&app, Method::POST, &format!("{path}/configurations"), Some(&token), Some(json!({ "configuration": "Budget", "op_id": "cfg-1" }))).await;
        assert_eq!(status, StatusCode::OK, "{copy}");
        let (_, copied) = send(&app, Method::GET, &format!("/api/decks/{}", copy["id"].as_str().unwrap()), Some(&token), None).await;
        assert_eq!(names(&copied), ["Opt"]);

        // It is the owner's alone: another person can't read the deck, and sharing the deck
        // shows its cards without it.
        let (_, other) = user(&pool, "other@example.com").await;
        assert_eq!(send(&app, Method::GET, &path, Some(&other), None).await.0, StatusCode::NOT_FOUND);
        send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "visibility": "link" }))).await;
        let share: String = sqlx::query_scalar("SELECT share_token FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        let (status, public) = send(&app, Method::GET, &format!("/api/public/decks/{share}"), None, None).await;
        assert_eq!(status, StatusCode::OK, "{public}");
        assert!(public.to_string().contains("Sol Ring") && !public.to_string().contains("Opt"), "{public}");
    }

    /// A list pasted as text keeps its Considering section as the Considering list, not as
    /// sideboard cards, which a shared page would show.
    #[tokio::test]
    async fn a_pasted_lists_considering_section_becomes_the_considering_list() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "builder@example.com").await;
        for (oracle, name) in [("o-cmd", "Test Commander"), ("o-sol", "Sol Ring"), ("o-bolt", "Lightning Bolt"), ("o-opt", "Opt")] {
            known_card(&pool, oracle, name).await;
            sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES (?, ?)").bind(name).bind(oracle).execute(&pool).await.unwrap();
        }
        let text = "Commander\n1 Test Commander\nDeck\n1 Sol Ring\n// Considering\n2 Opt\n1 Not A Card\nSideboard\n1 Lightning Bolt";
        let (status, made) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Typed", "text": text }))).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        assert_eq!(made["unknown"], json!(["Not A Card"]));
        let (_, view) = send(&app, Method::GET, &format!("/api/decks/{}", made["id"].as_str().unwrap()), Some(&token), None).await;
        let boards: Vec<(&str, &str)> = view["cards"].as_array().unwrap().iter().map(|c| (c["name"].as_str().unwrap(), c["board"].as_str().unwrap())).collect();
        assert_eq!(boards, [("Test Commander", "commander"), ("Sol Ring", "main"), ("Lightning Bolt", "side")]);
        assert_eq!(view["maybe"].as_array().unwrap().len(), 1, "{view}");
        assert_eq!((view["maybe"][0]["name"].as_str(), view["maybe"][0]["qty"].as_i64()), (Some("Opt"), Some(2)));

        // A list with no such section is read as before.
        let (list, apart) = split_considering("1 Sol Ring\nSideboard\n1 Opt\n");
        assert_eq!((list.as_str(), apart.as_str()), ("1 Sol Ring\nSideboard\n1 Opt\n", ""));
        let (list, apart) = split_considering("1 Sol Ring\nMaybeboard (2):\n1 Opt\n\nDeck\n1 Forest");
        assert_eq!((list.as_str(), apart.as_str()), ("1 Sol Ring\nDeck\n1 Forest\n", "1 Opt\n\n"));
    }

    #[tokio::test]
    async fn a_decks_description_is_plain_text_within_its_cap_and_its_owners_alone() {
        use crate::testutil::{app, deck, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        async fn described(pool: &SqlitePool, id: &str) -> Option<String> {
            sqlx::query_scalar("SELECT description FROM decks WHERE id = ?").bind(id).fetch_one(pool).await.unwrap()
        }
        let (app, pool) = app().await;
        let (owner, token) = user(&pool, "writer@example.com").await;
        let (_, other) = user(&pool, "other@example.com").await;
        let (id, _) = deck(&pool, &owner, "Described").await;
        let path = format!("/api/decks/{id}");
        assert_eq!(described(&pool, &id).await, None);

        // Saved trimmed, with plain line endings.
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": "  Lands matter.\r\nSecond line.  " }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(described(&pool, &id).await.as_deref(), Some("Lands matter.\nSecond line."));

        // A change to something else leaves it alone.
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "bracket": 3 }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(described(&pool, &id).await.as_deref(), Some("Lands matter.\nSecond line."));

        // Too long, or holding control characters: refused, and what was there stays.
        let long = "é".repeat(DESCRIPTION_MAX + 1);
        for bad in [long.as_str(), "a bell\u{7}", "a separator\u{2028}here"] {
            let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": bad }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{:?}", bad.chars().take(20).collect::<String>());
        }
        assert_eq!(described(&pool, &id).await.as_deref(), Some("Lands matter.\nSecond line."));

        // Someone else can't write it (or see that the deck exists).
        let (status, _) = send(&app, Method::PATCH, &path, Some(&other), Some(json!({ "description": "Not mine" }))).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(described(&pool, &id).await.as_deref(), Some("Lands matter.\nSecond line."));

        // At the cap, with tabs and blank lines: fine.
        let at_cap = "é".repeat(DESCRIPTION_MAX);
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": at_cap }))).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": "One.\n\n\tTwo." }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(described(&pool, &id).await.as_deref(), Some("One.\n\n\tTwo."));

        // Blank or null clears it.
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": "  \n " }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(described(&pool, &id).await, None);
        send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": "Back." }))).await;
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "description": null }))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(described(&pool, &id).await, None);
    }

    #[tokio::test]
    async fn deck_names_notes_and_pasted_lists_are_capped() {
        use crate::testutil::{app, deck, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (owner, token) = user(&pool, "builder@example.com").await;
        let (id, _) = deck(&pool, &owner, "Named").await;
        let path = format!("/api/decks/{id}");
        let long = "n".repeat(DECK_NAME_MAX + 1);
        for bad in ["", "   ", "two\nlines", "two\u{2028}lines", long.as_str()] {
            let (status, _) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": bad }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "create {bad:?}");
            let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "name": bad }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "rename {bad:?}");
        }
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "folder": long }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let at_cap = "é".repeat(DECK_NAME_MAX);
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "name": at_cap, "folder": "Brews" }))).await;
        assert_eq!(status, StatusCode::OK);
        let (name, folder): (String, Option<String>) = sqlx::query_as("SELECT name, folder FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        assert_eq!((name, folder.as_deref()), (at_cap, Some("Brews")));

        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(json!({ "cards": [], "note": "n".repeat(NOTE_MAX + 1) }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        // A deck named another way (a configuration's built name, an import) may hold a longer
        // name. The settings page sends the name with every save: unchanged, it isn't checked,
        // so the deck can still change its bracket or box; a new name is checked as usual.
        let built = "b".repeat(DECK_NAME_MAX + 30);
        sqlx::query("UPDATE decks SET name = ? WHERE id = ?").bind(&built).bind(&id).execute(&pool).await.unwrap();
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "name": built, "bracket": 2 }))).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(&app, Method::PATCH, &path, Some(&token), Some(json!({ "name": format!("{built}!") }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (name, bracket): (String, Option<i64>) = sqlx::query_as("SELECT name, bracket FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        assert_eq!((name, bracket), (built, Some(2)));

        // A pasted list is capped before any line is looked up.
        let many = "1 Sol Ring\n".repeat(MAX_DECK_ROWS + 1);
        let heavy = format!("{} Sol Ring", MAX_CARD_QTY + 1);
        // Two lines for one card add up past the cap, on one board or across two.
        known_card(&pool, "o-sol", "Sol Ring").await;
        sqlx::query("INSERT INTO card_names (name, oracle_id) VALUES ('Sol Ring', 'o-sol')").execute(&pool).await.unwrap();
        let twice = format!("Deck\n{MAX_CARD_QTY} Sol Ring\n1 Sol Ring");
        let split = format!("Deck\n{MAX_CARD_QTY} Sol Ring\nSideboard\n1 Sol Ring");
        for text in [many.as_str(), heavy.as_str(), twice.as_str(), split.as_str()] {
            let (status, _) = send(&app, Method::POST, "/api/decks/parse", Some(&token), Some(json!({ "text": text }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            let (status, _) = send(&app, Method::POST, "/api/decks", Some(&token), Some(json!({ "name": "Pasted", "text": text }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
        let decks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks").fetch_one(&pool).await.unwrap();
        assert_eq!(decks, 1);
    }

    #[tokio::test]
    async fn saving_over_a_changed_list_is_refused() {
        use crate::testutil::{app, deck, send, user};
        use axum::http::{Method, StatusCode};
        let (app, pool) = app().await;
        let (owner, token) = user(&pool, "editor@example.com").await;
        let (id, v1) = deck(&pool, &owner, "Edited").await;
        known_card(&pool, "o-commander", "Test Commander").await;
        let path = format!("/api/decks/{id}");
        let cards = serde_json::json!([{ "oracle_id": "o-commander", "name": "Test Commander", "qty": 1, "board": "commander" }]);
        let (status, saved) = send(&app, Method::PUT, &path, Some(&token), Some(serde_json::json!({ "cards": cards, "base_version": v1 }))).await;
        assert_eq!(status, StatusCode::OK);
        // A second editor that also started from v1 is refused; the first save stays the list.
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(serde_json::json!({ "cards": cards, "base_version": v1 }))).await;
        assert_eq!(status, StatusCode::CONFLICT);
        let current: String = sqlx::query_scalar("SELECT current_version_id FROM decks WHERE id = ?").bind(&id).fetch_one(&pool).await.unwrap();
        assert_eq!(current, saved["version_id"].as_str().unwrap());
        // Without a base version, saving works as before.
        let (status, _) = send(&app, Method::PUT, &path, Some(&token), Some(serde_json::json!({ "cards": cards }))).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[test]
    fn first_card_is_commander_without_sections() {
        let lines = parse_list("1 Mister Fantastic\n1 Arcane Signet\n5 Forest", true);
        assert_eq!(lines[0].board, Board::Commander);
        assert_eq!(lines[1].board, Board::Main);
    }

    fn card(name: &str, type_line: &str, ci: &str, text: &str, legal: &str) -> Card {
        Card {
            oracle_id: name.into(),
            name: name.into(),
            mana_cost: None,
            cmc: 0.0,
            type_line: type_line.into(),
            oracle_text: text.into(),
            colors: ci.into(),
            color_identity: ci.into(),
            power: None,
            toughness: None,
            loyalty: None,
            rarity: None,
            layout: None,
            legalities: HashMap::from([("commander".into(), legal.into())]),
            image_small: None,
            image_normal: None,
            image_art_crop: None,
            back_image_normal: None,
            artist: None,
            default_printing: None,
            edhrec_rank: None,
            game_changer: Some(false),
            reserved: Some(false),
            releases_on: None,
            rating: None,
        }
    }

    #[test]
    fn game_changers_skip_the_sideboard() {
        let mut rhystic = card("Rhystic Study", "Enchantment", "U", "", "legal");
        rhystic.game_changer = Some(true);
        let mut sol = card("Sol Ring", "Artifact", "", "", "legal");
        sol.game_changer = Some(false);
        let mut cyclonic = card("Cyclonic Rift", "Instant", "U", "", "legal");
        cyclonic.game_changer = Some(true);
        let info: HashMap<String, Card> = [rhystic, sol, cyclonic].into_iter().map(|c| (c.oracle_id.clone(), c)).collect();
        let dc = |name: &str, board| DeckCard { oracle_id: name.into(), name: name.into(), qty: 1, board };
        let cards = vec![
            dc("Sol Ring", Board::Main),
            dc("Rhystic Study", Board::Main),
            dc("Cyclonic Rift", Board::Side),
            dc("Unknown card", Board::Main),
        ];
        assert_eq!(game_changers(&cards, &info), Some(vec!["Rhystic Study".to_string()]));

        // One card without a loaded flag makes the count unknown, not lower.
        let mut info = info;
        info.get_mut("Sol Ring").unwrap().game_changer = None;
        assert_eq!(game_changers(&cards, &info), None);
        // Unless it's only in the sideboard.
        info.get_mut("Sol Ring").unwrap().game_changer = Some(false);
        info.get_mut("Cyclonic Rift").unwrap().game_changer = None;
        assert_eq!(game_changers(&cards, &info), Some(vec!["Rhystic Study".to_string()]));
    }

    #[test]
    fn reserved_list_skips_the_sideboard_and_waits_for_flags() {
        let mut cradle = card("Gaea's Cradle", "Legendary Land", "", "", "legal");
        cradle.reserved = Some(true);
        let mut lotus = card("Lion's Eye Diamond", "Artifact", "", "", "legal");
        lotus.reserved = Some(true);
        let sol = card("Sol Ring", "Artifact", "", "", "legal");
        let mut info: HashMap<String, Card> = [cradle, lotus, sol].into_iter().map(|c| (c.oracle_id.clone(), c)).collect();
        let dc = |name: &str, board| DeckCard { oracle_id: name.into(), name: name.into(), qty: 1, board };
        let cards = vec![dc("Gaea's Cradle", Board::Main), dc("Sol Ring", Board::Commander), dc("Lion's Eye Diamond", Board::Side)];
        assert_eq!(reserved_list(&cards, &info), Some(vec!["Gaea's Cradle".to_string()]));
        // Before an import reads the flag, the count is unknown, not zero.
        info.get_mut("Sol Ring").unwrap().reserved = None;
        assert_eq!(reserved_list(&cards, &info), None);
    }

    fn item(set: &str, number: &str, container: Option<&str>, proxy: bool, finish: &str) -> crate::collection::Item {
        crate::collection::Item {
            id: format!("{set}-{number}"),
            scryfall_id: format!("{set}-{number}"),
            qty: 1,
            condition: "NM".into(),
            finish: finish.into(),
            lang: "en".into(),
            altered: false,
            signed: false,
            misprint: false,
            proxy,
            container_id: container.map(str::to_string),
            container_name: None,
            container_kind: None,
            spares_of_deck_id: None,
            spares_of_deck: None,
            purchase_price: None,
            purchase_currency: None,
            note: None,
            updated_at: String::new(),
            oracle_id: Some("o".into()),
            name: Some("Sol Ring".into()),
            printed_name: None,
            set_code: Some(set.into()),
            set_name: None,
            collector_number: Some(number.into()),
            rarity: None,
            image_small: None,
            image_normal: None,
            type_line: None,
            color_identity: None,
            reserved: None,
            treatment: Default::default(),
            unit_price_usd: None,
            price_date: None,
            edhrec_rank: None,
            rating: None,
        }
    }

    #[test]
    fn exports_name_the_copy_in_the_deck_first() {
        let binder = item("cmm", "410", Some("binder"), false, "nonfoil");
        let deck = item("c21", "263", Some("deck"), false, "foil");
        let proxy = item("pip", "1", Some("deck"), true, "nonfoil");
        let pick = |items: &[&crate::collection::Item], c| owned_printing(items, c).map(|p| (p.set_code, p.finish));
        assert_eq!(pick(&[&binder, &proxy, &deck], Some("deck")), Some(("c21".into(), "foil".into())));
        // Real copies before proxies, wherever they are.
        assert_eq!(pick(&[&proxy, &binder], Some("deck")), Some(("cmm".into(), "nonfoil".into())));
        assert_eq!(pick(&[&proxy], None), Some(("pip".into(), "nonfoil".into())));
        assert_eq!(pick(&[], None), None);
    }

    fn printing(set: &str, number: &str, finishes: &str, released: &str, digital: Option<bool>, set_type: &str, is_default: bool) -> PrintingChoice {
        PrintingChoice {
            scryfall_id: format!("{set}-{number}"),
            set_code: set.into(),
            collector_number: number.into(),
            finishes: finishes.into(),
            lang: "en".into(),
            released_at: Some(released.into()),
            digital,
            set_type: Some(set_type.into()),
            is_default,
        }
    }

    #[test]
    fn exports_of_unowned_cards_name_a_paper_printing() {
        let pick = |ps: &[PrintingChoice]| paper_printing(ps).map(|p| format!("{} {} {}", p.set_code, p.collector_number, p.finish));
        let both = r#"["nonfoil","foil"]"#;
        // Plateau: Scryfall's default is Vintage Masters, which is MTGO only. Skip it, the
        // Masters Editions (also MTGO), the 30th Anniversary collectible and Summer Magic for
        // Revised.
        let plateau = [
            printing("30a", "572", r#"["nonfoil"]"#, "2022-11-28", Some(false), "memorabilia", false),
            printing("vma", "308", both, "2014-06-16", Some(true), "masters", true),
            printing("me4", "249", both, "2011-01-10", Some(true), "masters", false),
            printing("sum", "284", r#"["nonfoil"]"#, "1994-06-21", Some(false), "core", false),
            printing("3ed", "284", r#"["nonfoil"]"#, "1994-04-11", Some(false), "core", false),
            printing("leb", "280", r#"["nonfoil"]"#, "1993-10-04", Some(false), "core", false),
        ];
        assert_eq!(pick(&plateau).as_deref(), Some("3ed 284 nonfoil"));

        // A default printing on paper wins, even over newer printings.
        let sol_ring = [
            printing("cmm", "410", both, "2023-08-04", Some(false), "masters", true),
            printing("sld", "1512", r#"["foil"]"#, "2024-01-01", Some(false), "box", false),
            printing("frc", "21", r#"["nonfoil"]"#, "2026-10-02", Some(false), "commander", false),
        ];
        assert_eq!(pick(&sol_ring).as_deref(), Some("cmm 410 nonfoil"));

        // A foil-only default gives way to a nonfoil printing; foil-only everywhere is marked foil.
        let sauron = [
            printing("ltr", "288", r#"["foil"]"#, "2023-06-23", Some(false), "expansion", true),
            printing("ltr", "224", both, "2023-06-23", Some(false), "expansion", false),
        ];
        assert_eq!(pick(&sauron).as_deref(), Some("ltr 224 nonfoil"));
        assert_eq!(pick(&sauron[..1]).as_deref(), Some("ltr 288 foil"));
        let etched = [printing("cmr", "600", r#"["etched"]"#, "2020-11-20", Some(false), "draft_innovation", true)];
        assert_eq!(pick(&etched).as_deref(), Some("cmr 600 etched"));

        // Only on Arena or MTGO: no printing, so the export names the card alone.
        assert_eq!(pick(&[printing("ymid", "1", both, "2021-12-09", Some(true), "alchemy", true)]), None);

        // Before the import that reads `digital`: the default printing, with its own finish.
        let unknown = [
            printing("vma", "308", r#"["foil"]"#, "2014-06-16", None, "masters", true),
            printing("3ed", "284", r#"["nonfoil"]"#, "1994-04-11", None, "core", false),
        ];
        assert_eq!(pick(&unknown).as_deref(), Some("vma 308 foil"));
    }

    #[test]
    fn a_collection_add_never_names_a_printing_that_is_not_out_yet() {
        let pick = |ps: &[PrintingChoice]| collection_printing(ps).map(|p| format!("{} {}", p.set_code, p.collector_number));
        let both = r#"["nonfoil","foil"]"#;
        // Forest: Scryfall's default is a set announced for a later year. The newest one that is
        // out is named instead, and a promo still loses to a regular set.
        let forest = [
            printing("mar", "301", both, "2999-04-09", Some(false), "expansion", true),
            printing("pw25", "5", both, "2025-02-01", Some(false), "promo", false),
            printing("fdn", "280", both, "2024-11-15", Some(false), "core", false),
            printing("blb", "278", both, "2024-08-02", Some(false), "expansion", false),
        ];
        assert_eq!(pick(&forest).as_deref(), Some("fdn 280"));

        // Out before the set: a promo that is on sale beats the regular printing that isn't.
        let early = [
            printing("mar", "12", both, "2999-04-09", Some(false), "expansion", true),
            printing("pmar", "12p", both, "2020-01-01", Some(false), "promo", false),
        ];
        assert_eq!(pick(&early).as_deref(), Some("pmar 12p"));

        // Nothing out yet (a previewed card): the usual order among what there is.
        assert_eq!(pick(&early[..1]).as_deref(), Some("mar 12"));

        // A printing with no release date counts as out, and the default still wins among those.
        let mut undated = printing("cmm", "410", both, "2023-08-04", Some(false), "masters", true);
        undated.released_at = None;
        let sol_ring = [printing("mar", "400", both, "2999-04-09", Some(false), "expansion", false), undated, printing("c21", "263", both, "2021-04-23", Some(false), "commander", false)];
        assert_eq!(pick(&sol_ring).as_deref(), Some("cmm 410"));
    }

    #[test]
    fn validation_catches_identity_singleton_bans_and_size() {
        let info: HashMap<String, Card> = [
            card("Omo", "Legendary Creature — Shapeshifter", "UG", "", "legal"),
            card("Sol Ring", "Artifact", "", "", "legal"),
            card("Bolt", "Instant", "R", "", "legal"),
            card("Jeweled Lotus", "Artifact", "", "", "banned"),
            card("Forest", "Basic Land — Forest", "G", "", "legal"),
            card("Relentless Rats", "Creature — Rat", "B", "A deck can have any number of cards named Relentless Rats.", "legal"),
        ]
        .into_iter()
        .map(|c| (c.oracle_id.clone(), c))
        .collect();
        let dc = |name: &str, qty, board| DeckCard { oracle_id: name.into(), name: name.into(), qty, board };
        let cards = vec![
            dc("Omo", 1, Board::Commander),
            dc("Sol Ring", 2, Board::Main),
            dc("Bolt", 1, Board::Main),
            dc("Jeweled Lotus", 1, Board::Main),
            dc("Forest", 95, Board::Main),
        ];
        let v = validate(&cards, &info);
        assert!(!v.ok);
        assert_eq!(v.color_identity, "UG");
        assert!(v.errors.iter().any(|e| e.contains("Sol Ring") && e.contains("singleton")));
        assert!(v.errors.iter().any(|e| e.contains("Bolt is outside")));
        assert!(v.errors.iter().any(|e| e.contains("Jeweled Lotus is banned")));
        assert!(!v.errors.iter().any(|e| e.contains("Forest")));
        assert!(!v.errors.iter().any(|e| e.contains("100"))); // 1 + 2 + 1 + 1 + 95 = 100

        // The commander listed again in the main deck: one row each, counted together, said once.
        let twice = vec![dc("Omo", 1, Board::Commander), dc("Omo", 1, Board::Main), dc("Forest", 98, Board::Main)];
        let v = validate(&twice, &info);
        assert_eq!(v.errors.iter().filter(|e| e.contains("singleton")).collect::<Vec<_>>(), ["2 × Omo: Commander is singleton"]);
        // Basics and "any number" cards still may repeat across rows.
        let rats = vec![dc("Omo", 1, Board::Commander), dc("Relentless Rats", 30, Board::Main), dc("Relentless Rats", 2, Board::Main), dc("Forest", 67, Board::Main)];
        assert!(!validate(&rats, &info).errors.iter().any(|e| e.contains("singleton")));
    }

    #[test]
    fn prerelease_cards_pass_with_a_note() {
        let mut picard = card("Picard", "Legendary Creature — Human", "W", "", "not_legal");
        picard.releases_on = Some("2026-11-13".into());
        let un = card("Un-Card", "Creature — Clown", "W", "", "not_legal");
        let info: HashMap<String, Card> = [card("Cmdr", "Legendary Creature — Human", "W", "", "legal"), picard, un, card("Plains", "Basic Land — Plains", "", "", "legal")]
            .into_iter()
            .map(|c| (c.oracle_id.clone(), c))
            .collect();
        let dc = |name: &str, qty, board| DeckCard { oracle_id: name.into(), name: name.into(), qty, board };
        let deck = vec![dc("Cmdr", 1, Board::Commander), dc("Picard", 1, Board::Main), dc("Plains", 98, Board::Main)];
        let v = validate(&deck, &info);
        assert!(v.ok, "{:?}", v.errors);
        assert!(v.warnings.is_empty());
        assert_eq!(v.prerelease, ["Picard is new in a set dated 2026-11-13; Yama's card data predates that and doesn't list it as Commander-legal yet"]);
        // A card that is not legal for any other reason (no future release date) still fails.
        let deck = vec![dc("Cmdr", 1, Board::Commander), dc("Un-Card", 1, Board::Main), dc("Plains", 98, Board::Main)];
        let v = validate(&deck, &info);
        assert_eq!(v.errors, ["Un-Card is not legal in Commander"]);
        assert!(v.prerelease.is_empty());
    }
}

/// The folder of decks made from a Mythic Tools deck container; only they follow it.
const MYTHIC_FOLDER: &str = "Mythic Tools";

/// What [`sync_deck_from_container`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum ContainerSync {
    Created,
    Updated,
    Unchanged,
    /// The container's deck wasn't made from a Mythic Tools file, so it was left alone.
    NotFromMythic,
}

/// Keep a Yama deck in step with a collection container of kind "deck" (from a Mythic Tools
/// import): create it the first time, add a version when the cards change. Mythic Tools doesn't
/// say which card is the commander, so cards go in the main deck; the deck's existing commanders
/// stay while they're in the container, else a lone legendary creature or a card that says it
/// can be your commander is promoted.
///
/// Only decks this made (folder "Mythic Tools") follow their container. A deck made another way
/// whose box the file happens to name (a deck imported on the web, then "Add to my collection")
/// keeps its list: the box can hold more than the list, so following it would change the deck.
pub async fn sync_deck_from_container(pool: &SqlitePool, owner: &str, container_id: &str, name: &str) -> AppResult<ContainerSync> {
    let rows: Vec<(String, String, i64, String, String)> = sqlx::query_as(
        "SELECT c.oracle_id, c.name, SUM(i.qty), c.type_line, c.oracle_text FROM collection_items i
         JOIN printings p ON p.scryfall_id = i.scryfall_id JOIN cards c ON c.oracle_id = p.oracle_id
         WHERE i.owner_id = ? AND i.container_id = ?
         GROUP BY c.oracle_id ORDER BY c.name",
    )
    .bind(owner)
    .bind(container_id)
    .fetch_all(pool)
    .await?;
    let existing: Option<(String, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT id, current_version_id, folder FROM decks WHERE owner_id = ? AND container_id = ? AND archived = 0 ORDER BY created_at LIMIT 1")
            .bind(owner)
            .bind(container_id)
            .fetch_optional(pool)
            .await?;
    if let Some((_, _, folder)) = &existing
        && folder.as_deref() != Some(MYTHIC_FOLDER)
    {
        return Ok(ContainerSync::NotFromMythic);
    }
    let existing = existing.map(|(id, version, _)| (id, version));
    let old = match &existing {
        Some((_, Some(v))) => Some(load_version_cards(pool, v).await?),
        _ => None,
    };
    // The deck's own commanders stay while they're still in the container (someone may have
    // picked one of several legends); otherwise a lone candidate is promoted.
    let kept: Vec<String> = old
        .iter()
        .flatten()
        .filter(|c| c.board == Board::Commander && rows.iter().any(|(id, ..)| id == &c.oracle_id))
        .map(|c| c.oracle_id.clone())
        .collect();
    let eligible: Vec<&String> = rows
        .iter()
        .filter(|(_, _, _, t, o)| (t.contains("Legendary") && t.contains("Creature")) || o.to_lowercase().contains("can be your commander"))
        .map(|(id, ..)| id)
        .collect();
    let commanders: Vec<String> = if !kept.is_empty() {
        kept
    } else if eligible.len() == 1 {
        vec![eligible[0].clone()]
    } else {
        vec![]
    };
    let cards: Vec<DeckCard> = rows
        .iter()
        .map(|(oracle_id, name, qty, ..)| DeckCard {
            oracle_id: oracle_id.clone(),
            name: name.clone(),
            qty: *qty,
            board: if commanders.contains(oracle_id) { Board::Commander } else { Board::Main },
        })
        .collect();
    match existing {
        None => {
            // Private whatever the account's setting: the list is the contents of a collection
            // box, and the collection is shared only when its owner turns that on.
            let id = create_private_deck(pool, owner, name, Some(MYTHIC_FOLDER), cards, "created").await?;
            sqlx::query("UPDATE decks SET container_id = ? WHERE id = ?").bind(container_id).bind(&id).execute(pool).await?;
            Ok(ContainerSync::Created)
        }
        Some((id, _)) => {
            let same = match &old {
                Some(old) => {
                    let key = |c: &[DeckCard]| {
                        let mut k: Vec<(String, i64)> = c.iter().map(|x| (x.oracle_id.clone(), x.qty)).collect();
                        k.sort();
                        k
                    };
                    key(old) == key(&cards)
                }
                None => false,
            };
            if same {
                return Ok(ContainerSync::Unchanged);
            }
            insert_version(pool, &id, &cards, Some("updated from a Mythic Tools import")).await?;
            Ok(ContainerSync::Updated)
        }
    }
}
