//! Staged changes (docs/mcp-design.md, slice 2): "recommend review before editing" as a rule.
//!
//! A write tool checks the requested change against the caller's own rows, then stores it in
//! `assistant_changes` as pending, with a one-line summary and the details a person needs to
//! decide. Nothing else changes. The person applies or discards it in Yama: under the answer in
//! the Ask Claude panel, or on Decks, Suggested changes. An outside client (a script key or an
//! OAuth sign-in) may also call `apply_change`, which its description limits to changes the
//! person said yes to; Ask Claude has no way to apply its own.
//!
//! Applying goes through the same code as the pages: a deck edit is a new deck version, plan
//! changes are the planner's own ops (so they reach the commander-decks repo through its pull like
//! a tap would), a lab run is the lab's create with its allowance, collection changes are
//! collection ops. Plan, lab and collection ops carry the change's id as their op id, so applying
//! twice can't do it twice. A deck edit is made against one version; if the deck has moved on, it
//! fails with the reason and stays pending.

use super::Via;
use super::args as arg;
use super::registry::{Pending, Staging};
use super::tools::{card_info, checks, deck_id, near_names, precon_id};
use crate::auth::{CurrentUser, User};
use crate::collection::sections::{self, Tree};
use crate::deck_import::DeckPrint;
use crate::decks::{Board, DeckCard};
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::{new_id, now, sha256_hex};
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::fmt::Write as _;

mod preview;
mod playgroups;
mod assign_games;
mod collect;
pub(super) use collect::collect_deck;
pub(super) use assign_games::prepare as assign_games_to_playgroup;
pub(super) use playgroups::split as split_playgroup;
use preview::ChangePreview;

/// Changes one account may have waiting at once.
pub const MAX_PENDING: i64 = 50;
/// Cards one deck edit or lab run may add and remove, together.
const MAX_CARDS: usize = 100;
/// The op ids and device id applied changes carry.
const DEVICE: &str = "claude";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/assistant/changes", get(list_route))
        .route("/api/assistant/changes/{id}/apply", post(apply_route))
        .route("/api/assistant/changes/{id}/discard", post(discard_route))
}

/// Preview or stage one explicit exported game. The bridge retains validation and identities.
pub(super) async fn import_mythic_game(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let (payload, detail) = crate::bridges::mythic::staged::prepare(st, user, &args["request"]).await?;
    if arg::flag(args, "preview_only", false)? {
        return Ok(detail);
    }
    if payload["snapshot"]["games"][0]["action"] != "create" {
        return Err(AppError::bad(format!("Nothing staged. Only a missing game can be imported. Resolve duplicate candidates with an explicit choices entry (import), or use the bridge page for updates and links. Preview:\n{detail}")));
    }
    stage_once(st, user, via, args, Staged {
        kind: "import_mythic_game", summary: "Import one Mythic Tools game".into(), detail, payload,
    }).await
}

// ── the stored change ───────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    kind: String,
    summary: String,
    detail: Option<String>,
    payload: String,
    via: String,
    conversation_id: Option<String>,
    message_id: Option<String>,
    status: String,
    error: Option<String>,
    result: Option<String>,
    created_at: String,
    decided_at: Option<String>,
}

const ROW_COLUMNS: &str = "id, kind, summary, detail, payload, via, conversation_id, message_id, status, error, result, created_at, decided_at";

/// A change as the pages and `list_changes` show it. `result` is what applying made: a label and the
/// page that shows it.
#[derive(Debug, Serialize)]
pub struct ChangeView {
    pub id: String,
    pub kind: String,
    pub summary: String,
    pub detail: Option<String>,
    /// A safe presentation of the stored proposal, including proposals staged before this view existed.
    pub preview: Option<ChangePreview>,
    pub via: String,
    pub conversation_id: Option<String>,
    pub message_id: Option<String>,
    pub status: String,
    pub error: Option<String>,
    pub result: Option<Value>,
    pub created_at: String,
    pub decided_at: Option<String>,
}

impl From<Row> for ChangeView {
    fn from(r: Row) -> Self {
        let preview = preview::from_payload(&r.kind, &r.payload, r.detail.as_deref());
        ChangeView {
            id: r.id,
            kind: r.kind,
            summary: r.summary,
            detail: r.detail,
            preview,
            via: r.via,
            conversation_id: r.conversation_id,
            message_id: r.message_id,
            status: r.status,
            error: r.error,
            result: r.result.and_then(|s| serde_json::from_str(&s).ok()),
            created_at: r.created_at,
            decided_at: r.decided_at,
        }
    }
}

async fn load(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Row> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {ROW_COLUMNS} FROM assistant_changes WHERE id = ? AND owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("change"))
}

/// The owner's changes, newest first: pending ones, or every one (at most 100), or one
/// conversation's. Outside a conversation the waiting ones come first, so a change still waiting
/// is never pushed off the end by a hundred newer decided ones; a conversation's stay in the order
/// they were staged.
pub async fn list(pool: &SqlitePool, owner: &str, pending_only: bool, conversation: Option<&str>) -> AppResult<Vec<ChangeView>> {
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {ROW_COLUMNS} FROM assistant_changes
         WHERE owner_id = ? AND (? = 0 OR status = 'pending') AND (? IS NULL OR conversation_id = ?)
         ORDER BY (? IS NULL AND status = 'pending') DESC, created_at DESC, rowid DESC LIMIT 100"
    )))
    .bind(owner)
    .bind(pending_only)
    .bind(conversation)
    .bind(conversation)
    .bind(conversation)
    .fetch_all(pool)
    .await?;
    let mut views: Vec<_> = rows.into_iter().map(ChangeView::from).collect();
    preview::enrich(pool, &mut views).await?;
    Ok(views)
}

/// One of the owner's changes, whatever its status (the `list_changes` tool with an id).
pub(super) async fn one(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<ChangeView> {
    load_view(pool, owner, id).await
}

async fn load_view(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<ChangeView> {
    let mut view = ChangeView::from(load(pool, owner, id).await?);
    preview::enrich(pool, std::slice::from_mut(&mut view)).await?;
    Ok(view)
}

/// What a write tool hands to [`stage`].
struct Staged {
    kind: &'static str,
    summary: String,
    detail: String,
    payload: Value,
}

/// The caller's own id for one staging call (`op_id`): repeating the call with it stages nothing
/// new. Letters, digits, hyphens and underscores, so a UUID fits.
pub(super) fn op_id(args: &Value) -> AppResult<Option<&str>> {
    match args.get("op_id").filter(|v| !v.is_null()) {
        None => Ok(None),
        Some(Value::String(s)) if (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') => Ok(Some(s)),
        Some(_) => Err(AppError::bad("op_id must be 8 to 64 letters, digits, hyphens or underscores (a UUID works)")),
    }
}

/// One staging call's op id and what the call asked for: the stored kind and the arguments
/// without the op id, hashed. A retry hashes the same; anything else doesn't.
pub(super) struct Op<'a> {
    id: &'a str,
    hash: String,
}

/// The `op_id` of a call that stages `kind`, with its request hash; none when it has no op id.
pub(super) fn op<'a>(kind: &str, args: &'a Value) -> AppResult<Option<Op<'a>>> {
    let Some(id) = op_id(args)? else { return Ok(None) };
    let mut request = args.clone();
    if let Some(o) = request.as_object_mut() {
        o.remove("op_id");
    }
    // An object's keys serialize in order, so the same request always hashes the same.
    Ok(Some(Op { id, hash: sha256_hex(&format!("{kind}\n{request}")) }))
}

/// The change this account already staged with this op id, as a staging tool's answer: a retried
/// call gets the first call's change back, whatever became of it since. An op id that staged a
/// different request (another tool, or other arguments) is refused: answering with the earlier
/// change would tell the caller its new change was staged when it wasn't.
pub(super) async fn staged_before(st: &AppState, user: &User, via: &Via, op: &Op<'_>) -> AppResult<Option<String>> {
    #[allow(clippy::type_complexity)]
    let row: Option<(String, String, Option<String>, String, Option<String>)> =
        sqlx::query_as("SELECT id, summary, detail, status, op_hash FROM assistant_changes WHERE owner_id = ? AND op_id = ?").bind(&user.id).bind(op.id).fetch_optional(&st.pool).await?;
    let Some((id, summary, detail, status, hash)) = row else { return Ok(None) };
    if hash.as_deref() != Some(op.hash.as_str()) {
        return Err(AppError::bad(format!("This op_id was already used for a different request (change id {id}). Use a new op_id. Nothing was staged.")));
    }
    let mut out = format!("Already staged with this op_id; nothing new was staged.\nChange: {summary}\n");
    if let Some(d) = detail.as_deref().filter(|d| !d.trim().is_empty()) {
        let _ = writeln!(out, "{}", d.trim());
    }
    let _ = writeln!(out, "Change id: {id}");
    match (status.as_str(), via) {
        // It may have been staged under an earlier answer, or by another client.
        ("pending", Via::Question(_)) => out.push_str("It is waiting for their review in Yama, with Apply and Discard. Say that it's waiting for their review; never say it's done."),
        ("pending", _) => out.push_str(&next_step(st, via)),
        (decided, _) => {
            let _ = write!(out, "It was {decided} since. To stage the same change again, use a new op_id.");
        }
    }
    Ok(Some(out))
}

/// What happens to a pending change next, for the caller that staged it.
fn next_step(st: &AppState, via: &Via) -> String {
    let page = st.cfg.public_url.as_deref().map(|u| format!("{}/decks/changes", u.trim_end_matches('/'))).unwrap_or_else(|| "Decks, Suggested changes".into());
    match via {
        Via::Question(_) => "It shows under your answer with Apply and Discard buttons. Say that it's waiting for their review; never say it's done.".into(),
        // A connection limited to staging has no apply_change: the person applies it in Yama.
        v if !v.may_apply() => format!("They can apply or discard it in Yama ({page}). This connection can't apply changes, so say it is waiting for them there."),
        _ => format!("They can apply or discard it in Yama ({page}). If they say yes to this change in this conversation, you may call apply_change with its id."),
    }
}

/// Store a change as pending and tell Claude what happens next. With an `op_id` in `args`, a
/// second call stores nothing and answers with the first one's change.
async fn stage(st: &AppState, user: &User, via: &Via, args: &Value, s: Staged) -> AppResult<String> {
    let pool = &st.pool;
    // The table no longer checks the kind (0076): the tool table is the list of kinds.
    if super::registry::applier(s.kind).is_none() {
        return Err(AppError::Other(anyhow::anyhow!("no tool applies the change kind {}", s.kind)));
    }
    let op = op(s.kind, args)?;
    if let Some(op) = &op {
        if let Some(again) = staged_before(st, user, via, op).await? {
            return Ok(again);
        }
    }
    let waiting: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM assistant_changes WHERE owner_id = ? AND status = 'pending'").bind(&user.id).fetch_one(pool).await?;
    if waiting >= MAX_PENDING {
        return Err(AppError::bad(format!(
            "{waiting} changes are already waiting for their review, the most Yama keeps. Ask them to apply or discard some first."
        )));
    }
    let id = new_id();
    let (conversation, message) = match via {
        Via::Question(q) => (Some(q.conversation_id.as_str()), Some(q.message_id.as_str())),
        _ => (None, None),
    };
    let stored = sqlx::query(
        "INSERT INTO assistant_changes (id, owner_id, kind, summary, detail, payload, via, conversation_id, message_id, created_at, op_id, op_hash)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM json_each(?, '$.subjects') subject
           WHERE NOT EXISTS (SELECT 1 FROM users WHERE id=subject.value)
         )",
    )
    .bind(&id)
    .bind(&user.id)
    .bind(s.kind)
    .bind(&s.summary)
    .bind(Some(s.detail.trim()).filter(|d| !d.is_empty()))
    .bind(s.payload.to_string())
    .bind(via.as_str())
    .bind(conversation)
    .bind(message)
    .bind(now())
    .bind(op.as_ref().map(|o| o.id))
    .bind(op.as_ref().map(|o| o.hash.as_str()))
    // Persist subject-bearing snapshots only while every subject still exists. The single
    // write statement serializes with account deletion, closing snapshot-to-stage races.
    .bind(s.payload.to_string())
    .execute(pool)
    .await;
    match (stored, &op) {
        (Ok(saved), _) if saved.rows_affected() == 0 => return Err(AppError::Conflict("A selected account was deleted; stage a fresh change".into())),
        (Ok(_), _) => {}
        // Two calls with one op id at once: the index lets one in, and the other answers with it.
        (Err(e), Some(op)) if e.as_database_error().is_some_and(|d| d.is_unique_violation()) => {
            return match staged_before(st, user, via, op).await? {
                Some(again) => Ok(again),
                None => Err(e.into()),
            };
        }
        (Err(e), _) => return Err(e.into()),
    }
    let mut out = format!("Staged for their review; nothing has changed yet.\nChange: {}\n", s.summary);
    if !s.detail.trim().is_empty() {
        let _ = writeln!(out, "{}", s.detail.trim());
    }
    let _ = writeln!(out, "Change id: {id}");
    out.push_str(&next_step(st, via));
    Ok(out)
}

/// Stage a change unless the same one is already waiting: for a tool that writes directly and
/// stages only for a caller that may not apply (`track_build`), which has no `op_id` in its
/// schema, so a retried call after a lost answer finds the change it staged instead of a second.
async fn stage_once(st: &AppState, user: &User, via: &Via, args: &Value, s: Staged) -> AppResult<String> {
    // One look-and-stage at a time per account, so two calls at once can't both miss the other.
    let _one = owner_lock(&user.id).await;
    let waiting: Option<(String, String)> = sqlx::query_as(
        "SELECT id, summary FROM assistant_changes WHERE owner_id = ? AND kind = ? AND status = 'pending' AND payload = ? ORDER BY created_at LIMIT 1",
    )
    .bind(&user.id)
    .bind(s.kind)
    .bind(s.payload.to_string())
    .fetch_optional(&st.pool)
    .await?;
    match waiting {
        Some((id, summary)) => Ok(format!("Already staged; nothing new was staged.\nChange: {summary}\nChange id: {id}\n{}", next_step(st, via))),
        None => stage(st, user, via, args, s).await,
    }
}

/// Names to oracle ids and canonical names. Any name Yama doesn't know is an error naming close
/// ones, so Claude can correct it.
async fn known_cards(pool: &SqlitePool, names: &[String]) -> AppResult<HashMap<String, (String, String)>> {
    let ids = crate::cards::resolve_names(pool, names).await?;
    let mut out = HashMap::new();
    let mut unknown = Vec::new();
    for n in names {
        match ids.get(n) {
            Some(oid) => {
                let name: String = sqlx::query_scalar("SELECT name FROM cards WHERE oracle_id = ?").bind(oid).fetch_one(pool).await?;
                out.insert(n.clone(), (oid.clone(), name));
            }
            None => {
                let near = near_names(pool, n).await?;
                unknown.push(if near.is_empty() { format!("\"{n}\"") } else { format!("\"{n}\" (close: {})", near.join(", ")) });
            }
        }
    }
    if !unknown.is_empty() {
        return Err(AppError::bad(format!("Yama doesn't know {}. Nothing was staged.", unknown.join("; "))));
    }
    Ok(out)
}

// ── edit_deck ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CardRef {
    oracle_id: String,
    name: String,
}

/// The list after removing one copy of each of `remove` from the main deck and adding one copy of
/// each of `add`. The commander can't be removed here.
fn edit_list(mut cards: Vec<DeckCard>, add: &[CardRef], remove: &[CardRef], deck: &str) -> Result<Vec<DeckCard>, String> {
    for r in remove {
        match cards.iter().position(|c| c.oracle_id == r.oracle_id && c.board == Board::Main) {
            Some(i) => {
                cards[i].qty -= 1;
                if cards[i].qty <= 0 {
                    cards.remove(i);
                }
            }
            None if cards.iter().any(|c| c.oracle_id == r.oracle_id && c.board == Board::Commander) => {
                return Err(format!("{} is the commander of {deck}; change commanders in the deck's editor", r.name));
            }
            None => return Err(format!("{} isn't in {deck}", r.name)),
        }
    }
    for a in add {
        match cards.iter_mut().find(|c| c.oracle_id == a.oracle_id && c.board == Board::Main) {
            Some(c) => c.qty += 1,
            None => cards.push(DeckCard { oracle_id: a.oracle_id.clone(), name: a.name.clone(), qty: 1, board: Board::Main }),
        }
    }
    Ok(cards)
}

/// Commander problems `after` has that `before` didn't, and the card data both were checked with.
/// An edit may leave a problem the list already had, but not make a new one. A wrong size is one
/// problem whatever the count, so a deck still being built can grow. `open_slots`: the owner took
/// cards out and hasn't said what replaces them, so a list that ends short of 100 isn't a problem
/// (Prismari, 31 Dec 2026: the box had 99 cards and the list couldn't say so). Too many still is.
async fn new_problems(pool: &SqlitePool, before: &[DeckCard], after: &[DeckCard], open_slots: bool) -> AppResult<(Vec<String>, HashMap<String, crate::cards::Card>)> {
    let info = card_info(pool, &[before, after].concat()).await?;
    let size = |e: &String| e.ends_with("Commander decks have exactly 100 including the commander");
    let had = crate::decks::validate(before, &info).errors;
    let checked = crate::decks::validate(after, &info);
    // A list still under 100 may be any size under it, and one over may shrink. Going under from a
    // whole deck takes open_slots, and filling one open slot with two cards is a new problem.
    let was: i64 = before.iter().filter(|c| c.board != Board::Side).map(|c| c.qty).sum();
    let size_ok = if checked.total < 100 { open_slots || was < 100 } else { checked.total <= was };
    let new = checked.errors.into_iter().filter(|e| !had.contains(e) && !(size(e) && size_ok)).collect();
    Ok((new, info))
}

fn edit_summary(deck: &str, add: &[CardRef], remove: &[CardRef]) -> String {
    let mut parts: Vec<String> = add.iter().map(|c| format!("+{}", c.name)).collect();
    parts.extend(remove.iter().map(|c| format!("\u{2212}{}", c.name)));
    format!("{deck}: {}", parts.join(", "))
}

pub async fn edit_deck(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let id = deck_id(pool, &user.id, arg::text(args, "deck")?).await?;
    let (name, version): (String, Option<String>) =
        sqlx::query_as("SELECT name, current_version_id FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(pool).await?;
    let version = version.ok_or_else(|| AppError::bad(format!("{name} has no list yet")))?;
    let (add, remove) = (arg::names(args, "add", MAX_CARDS)?, arg::names(args, "remove", MAX_CARDS)?);
    if add.is_empty() && remove.is_empty() {
        return Err(AppError::bad("Name at least one card to add or remove."));
    }
    if add.len() + remove.len() > MAX_CARDS {
        return Err(AppError::bad(format!("At most {MAX_CARDS} cards in one change.")));
    }
    let known = known_cards(pool, &[add.clone(), remove.clone()].concat()).await?;
    let refs = |names: &[String]| -> Vec<CardRef> { names.iter().map(|n| CardRef { oracle_id: known[n].0.clone(), name: known[n].1.clone() }).collect() };
    let (add, remove) = (refs(&add), refs(&remove));
    let current = crate::decks::load_version_cards(pool, &version).await?;
    let after = edit_list(current.clone(), &add, &remove, &name).map_err(|e| AppError::bad(format!("{e}. Nothing was staged.")))?;
    let open_slots = match args.get("open_slots") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(AppError::bad("open_slots must be true or false")),
    };
    let (new, info) = new_problems(pool, &current, &after, open_slots).await?;
    if !new.is_empty() {
        // Only a list left short can be saved with open slots, so only that refusal says so.
        let hint = if !open_slots && new_problems(pool, &current, &after, true).await?.0.is_empty() {
            " If they took the card out and haven't picked what goes in, call again with open_slots true."
        } else {
            ""
        };
        return Err(AppError::bad(format!("That would break the deck: {}. Nothing was staged.{hint}", new.join("; "))));
    }
    let note = arg::opt_string(args, "note", 500)?;
    let mut detail = String::new();
    if let Some(n) = &note {
        let _ = writeln!(detail, "Why: {n}");
    }
    let _ = write!(detail, "The list after:\n{}", checks(&after, &info));
    stage(st, user, via, args, Staged {
            kind: "edit_deck",
            summary: edit_summary(&name, &add, &remove),
            detail,
            payload: json!({"deck_id": id, "deck": name, "base_version": version, "add": add, "remove": remove, "note": note, "open_slots": open_slots}),
        },
    )
    .await
}

async fn apply_edit_deck(st: &AppState, user: &User, summary: &str, p: &Value) -> AppResult<Value> {
    let pool = &st.pool;
    let deck_id = p["deck_id"].as_str().unwrap_or_default();
    let deck = p["deck"].as_str().unwrap_or("the deck");
    let row: Option<(Option<String>, bool)> =
        sqlx::query_as("SELECT current_version_id, archived FROM decks WHERE id = ? AND owner_id = ?").bind(deck_id).bind(&user.id).fetch_optional(pool).await?;
    let current = match row {
        None | Some((_, true)) => return Err(AppError::Conflict(format!("{deck} isn't in your decks any more."))),
        Some((v, false)) => v,
    };
    if current.as_deref() != p["base_version"].as_str() {
        return Err(AppError::Conflict(format!(
            "{deck} changed after this was suggested, so it wasn't applied. Discard it and ask again for a change to the current list."
        )));
    }
    let add: Vec<CardRef> = serde_json::from_value(p["add"].clone()).map_err(anyhow::Error::from)?;
    let remove: Vec<CardRef> = serde_json::from_value(p["remove"].clone()).map_err(anyhow::Error::from)?;
    let cards = crate::decks::load_version_cards(pool, current.as_deref().unwrap_or_default()).await?;
    let after = edit_list(cards.clone(), &add, &remove, deck).map_err(AppError::Conflict)?;
    let (new, _) = new_problems(pool, &cards, &after, p["open_slots"] == true).await?;
    if !new.is_empty() {
        return Err(AppError::Conflict(format!("Not applied: it would break {deck}: {}.", new.join("; "))));
    }
    st.limits.deck_writes.check_user(user)?;
    let note = format!("Suggested change: {}", p["note"].as_str().unwrap_or(summary));
    crate::decks::insert_version(pool, deck_id, &after, Some(&note)).await?;
    Ok(json!({"label": format!("{deck} has a new version"), "link": format!("/decks/{deck_id}")}))
}

// ── deleting a deck ─────────────────────────────────────────────────────────

/// A deck's live configurations: (id, label).
async fn configurations_of(pool: &SqlitePool, owner: &str, deck: &str) -> AppResult<Vec<(String, String)>> {
    let rows: Vec<(String, String, Option<String>)> =
        sqlx::query_as("SELECT id, name, configuration FROM decks WHERE owner_id = ? AND parent_id = ? AND archived = 0 ORDER BY created_at, id")
            .bind(owner)
            .bind(deck)
            .fetch_all(pool)
            .await?;
    Ok(rows.into_iter().map(|(id, name, label)| (id, label.unwrap_or(name))).collect())
}

pub async fn delete_deck(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let id = deck_id(pool, &user.id, arg::text(args, "deck")?).await?;
    let with_configurations = match args.get("configurations") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(AppError::bad("configurations must be true or false")),
    };
    let (name, parent, label): (String, Option<String>, Option<String>) =
        sqlx::query_as("SELECT d.name, (SELECT p.name FROM decks p WHERE p.id = d.parent_id AND p.archived = 0), d.configuration FROM decks d WHERE d.id = ? AND d.owner_id = ?")
            .bind(&id)
            .bind(&user.id)
            .fetch_one(pool)
            .await?;
    let configs = configurations_of(pool, &user.id, &id).await?;
    let labels = configs.iter().map(|(_, l)| l.as_str()).collect::<Vec<_>>().join(", ");
    let (summary, detail) = match (&parent, configs.is_empty(), with_configurations) {
        (Some(main), _, _) => (
            format!("Delete the {} configuration of {main}", label.as_deref().unwrap_or(&name)),
            format!("{name} leaves their decks; {main} and its other configurations stay."),
        ),
        (None, true, _) => (format!("Delete {name}"), format!("{name} leaves their decks.")),
        (None, false, true) => (
            format!("Delete {name} and its {} configuration{}", configs.len(), if configs.len() == 1 { "" } else { "s" }),
            format!("{name} and its configurations ({labels}) leave their decks."),
        ),
        (None, false, false) => (
            format!("Delete {name}"),
            format!("{name} leaves their decks. Its configurations ({labels}) stay as decks of their own."),
        ),
    };
    let detail = format!("{detail} Its share link stops working; games already played keep their record.");
    let pinned: Vec<&str> = configs.iter().map(|(c, _)| c.as_str()).collect();
    stage(st, user, via, args, Staged {
            kind: "delete_deck",
            summary,
            detail,
            payload: json!({"deck_id": id, "deck": name, "configurations": with_configurations, "configuration_ids": pinned}),
        },
    )
    .await
}

async fn apply_delete_deck(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let pool = &st.pool;
    let deck_id = p["deck_id"].as_str().unwrap_or_default();
    let deck = p["deck"].as_str().unwrap_or("the deck");
    let live: Option<bool> = sqlx::query_scalar("SELECT archived FROM decks WHERE id = ? AND owner_id = ?").bind(deck_id).bind(&user.id).fetch_optional(pool).await?;
    if live != Some(false) {
        return Err(AppError::Conflict(format!("{deck} isn't in your decks any more.")));
    }
    let with_configurations = p["configurations"] == true;
    // Deleting configurations deletes the ones that were named when this was suggested, never one
    // made since (checked in the delete's own transaction).
    let pinned: Vec<String> = p["configuration_ids"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
    st.limits.deck_writes.check_user(user)?;
    let done = crate::decks::delete_pinned(pool, &user.id, deck_id, with_configurations, Some(&pinned)).await.map_err(|e| match e {
        AppError::Conflict(_) => AppError::Conflict(format!("{deck}'s configurations changed after this was suggested, so it wasn't applied. Discard it and ask again.")),
        other => other,
    })?;
    let label = match (done.deleted.len(), done.kept.len()) {
        (1, 0) => format!("Deleted {deck}"),
        (1, 1) => format!("Deleted {deck}; its configuration is now a deck of its own"),
        (1, kept) => format!("Deleted {deck}; its {kept} configurations are now decks of their own"),
        (n, _) => format!("Deleted {deck} and {} configuration{}", n - 1, if n == 2 { "" } else { "s" }),
    };
    Ok(json!({"label": label, "link": "/decks"}))
}

// ── new_configuration ───────────────────────────────────────────────────────

/// A live deck of `root`'s family with this label, if there is one: (id, name). The main deck's
/// own label (the name of its own list) counts, so a "Bracket 3" main deck gets no "Bracket 3" child.
async fn configuration_named(conn: &mut sqlx::SqliteConnection, owner: &str, root: &str, label: &str) -> AppResult<Option<(String, String)>> {
    Ok(sqlx::query_as(
        "SELECT id, name FROM decks WHERE owner_id = ?1 AND (parent_id = ?2 OR id = ?2) AND archived = 0 AND lower(trim(configuration)) = lower(?3) ORDER BY created_at LIMIT 1",
    )
    .bind(owner)
    .bind(root)
    .bind(label)
    .fetch_optional(&mut *conn)
    .await?)
}

/// `new_configuration`: a configuration of one of their decks (a "Bracket 3" build of it), as the
/// deck page's New configuration does (`decks::create_configuration_in`). It starts from the
/// deck's current list, or from a complete list of its own. The list is pinned at staging: the
/// version it copies, or the cards given.
pub async fn new_configuration(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    use super::research::analysis;
    let pool = &st.pool;
    let from = deck_id(pool, &user.id, arg::text(args, "deck")?).await?;
    let label = crate::decks::configuration_label(arg::opt_text(args, "configuration", 60)?)?
        .ok_or_else(|| AppError::bad("Name the configuration (for example \"Bracket 3\"). Nothing was staged."))?;
    let (name, version, root, root_name, visibility, own_takedown): (String, Option<String>, String, String, String, bool) = sqlx::query_as(
        "SELECT d.name, d.current_version_id, p.id, p.name, d.visibility, d.taken_down_at IS NOT NULL AND d.taken_down_at IS NOT p.taken_down_at
           FROM decks d JOIN decks p ON p.id = COALESCE(d.parent_id, d.id) WHERE d.id = ? AND d.owner_id = ?",
    )
    .bind(&from)
    .bind(&user.id)
    .fetch_one(pool)
    .await?;
    if own_takedown {
        return Err(AppError::bad(format!("{} Nothing was staged.", crate::decks::TAKEN_DOWN_COPY)));
    }
    if let Some((id, existing)) = configuration_named(&mut *pool.acquire().await?, &user.id, &root, &label).await? {
        return Err(AppError::bad(format!(
            "{root_name} already has a configuration called {label}: {existing} (id {id}). To change its list, use save_deck with that deck. Nothing was staged."
        )));
    }
    let bracket = match args.get("bracket").filter(|b| !b.is_null()) {
        None => None,
        Some(b) => Some(b.as_i64().filter(|b| (1..=5).contains(b)).ok_or_else(|| AppError::bad("bracket is a whole number from 1 to 5"))?),
    };
    let note = arg::opt_text(args, "note", 1000)?.map(String::from);
    let new_name = format!("{root_name} ({label})");
    let mut detail = String::new();
    if let Some(n) = &note {
        let _ = writeln!(detail, "Why: {n}");
    }
    let _ = writeln!(
        detail,
        "The new deck is {new_name}, a configuration of {root_name} in its folder. Who can see it: as {name} is now ({}); if {name} becomes less visible before applying, it follows, but never more visible than this.",
        crate::sharing::visibility_words(&visibility)
    );
    if let Some(b) = bracket {
        let _ = writeln!(detail, "It is declared Bracket {b}. The declared bracket is their own call; Yama's estimate from the list is separate.");
    }
    let payload = match arg::opt_text(args, "list", 30000)? {
        Some(text) => {
            let first = arg::flag(args, "first_is_commander", true)?;
            let list = analysis::load(st, user, &json!({"list": text, "first_is_commander": first})).await?;
            if !list.unknown.is_empty() {
                return Err(AppError::bad(format!("Unknown names: {}. Nothing was staged.", list.unknown.join(", "))));
            }
            let info = card_info(pool, &list.cards).await?;
            let v = crate::decks::validate(&list.cards, &info);
            if !v.errors.is_empty() || !v.warnings.is_empty() {
                return Err(AppError::bad(format!("The complete list is not validated: {}. Nothing was staged.", [v.errors, v.warnings].concat().join("; "))));
            }
            let _ = write!(detail, "It starts with the list below, and {name}'s chosen printings.\n{}\n{}", checks(&list.cards, &info), analysis::exported(&list.cards));
            json!({"from": from, "deck": name, "root": root, "configuration": label, "name": new_name, "cards": list.cards, "bracket": bracket, "note": note, "visibility": visibility})
        }
        None => {
            let cards = match &version {
                Some(v) => crate::decks::load_version_cards(pool, v).await?,
                None => vec![],
            };
            if cards.is_empty() {
                let _ = writeln!(detail, "{name} has no list yet, so it starts empty.");
            } else {
                let info = card_info(pool, &cards).await?;
                let _ = write!(detail, "It starts as a copy of {name}'s list as it is now (Considering list and chosen printings included):\n{}", checks(&cards, &info));
            }
            json!({"from": from, "deck": name, "root": root, "configuration": label, "name": new_name, "version": version, "bracket": bracket, "note": note, "visibility": visibility})
        }
    };
    stage(st, user, via, args, Staged { kind: "new_configuration", summary: format!("New configuration of {root_name}: {label}"), detail, payload }).await
}

async fn apply_new_configuration(st: &AppState, user: &User, change: &str, p: &Value) -> AppResult<Value> {
    let from = p["from"].as_str().unwrap_or_default();
    let deck = p["deck"].as_str().unwrap_or("the deck");
    let label = crate::decks::configuration_label(p["configuration"].as_str())?.ok_or_else(|| AppError::Conflict("This change names no configuration.".into()))?;
    let cards: Option<Vec<DeckCard>> = match p.get("cards").filter(|c| !c.is_null()) {
        Some(c) => Some(serde_json::from_value(c.clone()).map_err(anyhow::Error::from)?),
        None => None,
    };
    if let Some(cards) = &cards {
        let info = card_info(&st.pool, cards).await?;
        let v = crate::decks::validate(cards, &info);
        if !v.errors.is_empty() || !v.warnings.is_empty() {
            return Err(AppError::Conflict(format!("The list no longer validates: {}", [v.errors, v.warnings].concat().join("; "))));
        }
    }
    st.limits.deck_writes.check_user(user)?;
    let note = format!("Suggested change: {}", p["note"].as_str().unwrap_or("new configuration"));
    // Immediate, as the deck page's: the checks, the new deck and the applied marker are one write.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let live: Option<(Option<String>, String)> = sqlx::query_as(
        "SELECT d.current_version_id, p.id FROM decks d JOIN decks p ON p.id = COALESCE(d.parent_id, d.id)
         WHERE d.id = ? AND d.owner_id = ? AND d.archived = 0 AND p.archived = 0",
    )
    .bind(from)
    .bind(&user.id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((_, root)) = live else {
        return Err(AppError::Conflict(format!("{deck} isn't in your decks any more.")));
    };
    if root != p["root"].as_str().unwrap_or_default() {
        return Err(AppError::Conflict(format!("{deck} became part of another deck after this was suggested, so it wasn't applied. Discard it and ask again.")));
    }
    if let Some((id, existing)) = configuration_named(&mut tx, &user.id, &root, &label).await? {
        return Err(AppError::Conflict(format!("{existing} (id {id}) was made since: it already is the {label} configuration. Discard this one.")));
    }
    let start = match &cards {
        Some(cards) => crate::decks::ConfigurationStart::List(cards),
        // The version that was reviewed, even if the deck has moved on since: versions never change.
        None => crate::decks::ConfigurationStart::Version(p["version"].as_str()),
    };
    let id = crate::decks::create_configuration_in(&mut tx, &user.id, from, &label, start, &note).await?;
    // It takes the deck's visibility as it is now, but never more visible than what was reviewed.
    if let Some(staged) = p["visibility"].as_str().and_then(|v| crate::sharing::visibility(v).ok()) {
        let as_set: String = sqlx::query_scalar("SELECT visibility FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(&mut *tx).await?;
        let seen = crate::sharing::less_visible(staged, &as_set);
        if seen != as_set {
            sqlx::query("UPDATE decks SET visibility = ? WHERE id = ? AND owner_id = ?").bind(seen).bind(&id).bind(&user.id).execute(&mut *tx).await?;
        }
    }
    if let Some(b) = p["bracket"].as_i64().filter(|b| (1..=5).contains(b)) {
        sqlx::query("UPDATE decks SET bracket = ? WHERE id = ? AND owner_id = ?").bind(b).bind(&id).bind(&user.id).execute(&mut *tx).await?;
    }
    let name: String = sqlx::query_scalar("SELECT name FROM decks WHERE id = ?").bind(&id).fetch_one(&mut *tx).await?;
    let result = json!({"label": format!("Made {name}"), "link": format!("/decks/{id}"), "deck_id": id});
    // The deck and the applied marker commit together: a lost reply cannot make it twice.
    let updated = sqlx::query("UPDATE assistant_changes SET status='applied',result=?,error=NULL,decided_at=? WHERE id=? AND owner_id=? AND status='pending'")
        .bind(result.to_string())
        .bind(now())
        .bind(change)
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    if updated.rows_affected() != 1 {
        return Err(AppError::Conflict("The proposal is no longer pending; the configuration was not made.".into()));
    }
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(result)
}

// ── complete deck lists ─────────────────────────────────────────────────────

/// The printings a pasted list names for the cards in it, kept by the web import's rules
/// (`deck_import::read_list`: one printing per card, the first named, and only one Yama has),
/// and what to say about the ones that aren't kept.
async fn named_prints(pool: &SqlitePool, text: &str, cards: &[DeckCard]) -> AppResult<(Vec<DeckPrint>, String)> {
    let mut prints: Vec<DeckPrint> = Vec::new();
    let (mut missing, mut several) = (Vec::new(), Vec::new());
    for list in crate::deck_import::read_list(pool, text, None).await? {
        for c in cards {
            let named: Vec<_> = list.copies.iter().filter(|r| r.oracle_id == c.oracle_id && !r.maybe && r.printing().is_some()).collect();
            missing.extend(named.iter().filter(|r| r.print_missing).filter_map(|r| Some(format!("{} ({})", r.name, r.printing()?))));
            let mut found: Vec<String> = Vec::new();
            for r in named.iter().filter(|r| !r.print_missing) {
                let said = format!("{}{}", r.printing().unwrap_or_default(), r.finish.as_deref().map(|f| format!(" {f}")).unwrap_or_default());
                if !found.contains(&said) {
                    found.push(said);
                }
            }
            if found.len() > 1 {
                several.push(format!("{} ({}, not {})", c.name, found[0], found[1..].join(" or ")));
            }
        }
        for p in list.prints {
            if cards.iter().any(|c| c.oracle_id == p.oracle_id) && !prints.iter().any(|q| q.oracle_id == p.oracle_id) {
                prints.push(p);
            }
        }
    }
    let mut said = String::new();
    several.dedup();
    missing.dedup();
    if !several.is_empty() {
        let _ = writeln!(said, "A deck keeps one printing per card, the first the list names: {}. collect_deck can record the exact copies in the collection.", several.join("; "));
    }
    if !missing.is_empty() {
        let _ = writeln!(said, "Yama has no such printing, so it isn't kept: {}.", missing.join(", "));
    }
    Ok((prints, said))
}

/// Complete-list construction/import/restore uses the existing edit_deck change kind. The
/// payload distinguishes it from add/remove edits, so no migration or second review queue is
/// needed. The list is pinned at staging, never fetched again during Apply.
pub async fn save_deck(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    use super::research::analysis;
    if args.get("version").is_some() {
        return Err(AppError::bad(
            "Inspect the historical version first, then pass its complete list to save_deck.",
        ));
    }
    let text = arg::text_max(args, "list", 30000)?;
    let first = arg::flag(args, "first_is_commander", true)?;
    let list = analysis::load(st, user, &json!({"list":text,"first_is_commander":first})).await?;
    if !list.unknown.is_empty() {
        return Err(AppError::bad(format!(
            "Unknown names: {}. Nothing was staged.",
            list.unknown.join(", ")
        )));
    }
    let info = card_info(&st.pool, &list.cards).await?;
    let validation = crate::decks::validate(&list.cards, &info);
    if !validation.errors.is_empty() || !validation.warnings.is_empty() {
        return Err(AppError::bad(format!(
            "The complete list is not validated: {}. Nothing was staged.",
            [validation.errors, validation.warnings].concat().join("; ")
        )));
    }
    let (target, base, name) = if let Some(deck) = arg::opt_text(args, "deck", 200)? {
        let id = deck_id(&st.pool, &user.id, deck).await?;
        let (name, version): (String, Option<String>) = sqlx::query_as(
            "SELECT name,current_version_id FROM decks WHERE id = ? AND owner_id = ?",
        )
        .bind(&id)
        .bind(&user.id)
        .fetch_one(&st.pool)
        .await?;
        (Some(id), version, name)
    } else {
        (None, None, arg::text_max(args, "name", 200)?.into())
    };
    let note = arg::opt_text(args, "note", 1000)?
        .unwrap_or("Complete list proposed through Yama")
        .to_string();
    let source = arg::opt_text(args, "source_url", 1000)?
        .map(|raw| super::research::deck_url(raw).map(|(_, _, url)| url))
        .transpose()?;
    let (prints, mut print_notes) = named_prints(&st.pool, text, &list.cards).await?;
    if target.is_some() && !prints.is_empty() {
        print_notes.insert_str(0, "The printings the list names are kept with the deck; a card it names none for keeps the deck's.\n");
    }
    let summary = format!(
        "{} {name} with a complete validated list",
        if target.is_some() {
            "Replace"
        } else {
            "Create"
        }
    );
    // A new deck starts as the account's setting for new decks. What is staged says so, in
    // its summary and its detail, and keeps it: applying never makes the deck more visible than
    // the person reviewed, and never more visible than their setting is by then.
    let starts_as = match target {
        Some(_) => None,
        None => Some(crate::sharing::new_deck_visibility(&st.pool, &user.id).await?),
    };
    let detail = format!(
        "Why: {note}\n{}{}\n{}\n{print_notes}{}",
        starts_as
            .as_ref()
            .map(|(v, listed, handle)| format!("Who can see it: {} That is your setting for new decks now; if you make the setting less visible before applying, the deck follows it. The deck's Share button changes it afterwards.\n", crate::sharing::who_can_see(v, *listed, *handle)))
            .unwrap_or_default(),
        source
            .as_deref()
            .map(|s| format!("Source: {s}"))
            .unwrap_or_default(),
        checks(&list.cards, &info),
        analysis::exported_with(&list.cards, &prints)
    );
    let visibility = starts_as.map(|(v, _, _)| v);
    let summary = match &visibility {
        Some(v) => format!("{summary}; it starts {}", crate::sharing::visibility_words(v)),
        None => summary,
    };
    stage(st, user, via, args, Staged {kind:"edit_deck",summary,detail,payload:json!({"complete_list":true,"deck_id":target,"base_version":base,"name":name,"cards":list.cards,"prints":prints,"note":note,"source_url":source,"visibility":visibility})}).await
}

async fn apply_complete_deck(
    st: &AppState,
    user: &User,
    change: &str,
    p: &Value,
) -> AppResult<Value> {
    let cards: Vec<DeckCard> =
        serde_json::from_value(p["cards"].clone()).map_err(anyhow::Error::from)?;
    // Staged before printings were kept (27 Dec 2026): none.
    let prints: Vec<DeckPrint> = match p.get("prints") {
        None => vec![],
        Some(kept) => serde_json::from_value(kept.clone()).map_err(anyhow::Error::from)?,
    };
    let info = card_info(&st.pool, &cards).await?;
    let v = crate::decks::validate(&cards, &info);
    if !v.errors.is_empty() || !v.warnings.is_empty() {
        return Err(AppError::Conflict(format!(
            "The list no longer validates: {}",
            [v.errors, v.warnings].concat().join("; ")
        )));
    }
    st.limits.deck_writes.check_user(user)?;
    let note = format!(
        "Suggested change: {}{}",
        p["note"].as_str().unwrap_or("Complete list"),
        p["source_url"]
            .as_str()
            .map(|s| format!("\nSource: {s}"))
            .unwrap_or_default()
    );
    let mut tx = st.pool.begin().await?;
    let mut made = false;
    let id = if let Some(id) = p["deck_id"].as_str() {
        let row: Option<(Option<String>, bool)> = sqlx::query_as(
            "SELECT current_version_id,archived FROM decks WHERE id = ? AND owner_id = ?",
        )
        .bind(id)
        .bind(&user.id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((version, false)) = row else {
            return Err(AppError::NotFound("deck"));
        };
        if version.as_deref() != p["base_version"].as_str() {
            return Err(AppError::Conflict("The deck changed after this list was staged. Review a new proposal against its current version.".into()));
        }
        crate::decks::insert_version_in(&mut tx, id, &cards, Some(&note)).await?;
        id.to_string()
    } else {
        let id = crate::decks::create_deck_in(
            &mut tx,
            &user.id,
            p["name"].as_str().unwrap_or(""),
            None,
            &cards,
            &note,
        )
        .await?;
        // The deck was made as the setting is now. What was staged and reviewed (`save_deck`)
        // can only make it less visible than that, never more: a person who tightened their
        // setting since isn't overruled by an old proposal. A change staged before the
        // visibility was recorded has none, and starts as the setting.
        if let Some(staged) = p["visibility"].as_str().and_then(|v| crate::sharing::visibility(v).ok()) {
            let as_set: String = sqlx::query_scalar("SELECT visibility FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(&mut *tx).await?;
            let seen = crate::sharing::less_visible(staged, &as_set);
            if seen != as_set {
                sqlx::query("UPDATE decks SET visibility = ? WHERE id = ? AND owner_id = ?").bind(seen).bind(&id).bind(&user.id).execute(&mut *tx).await?;
            }
        }
        made = true;
        id
    };
    crate::deck_import::save_prints_in(&mut tx, &id, &prints).await?;
    // A new deck's label says who can see it, as it was made.
    let label = if made {
        let seen: String = sqlx::query_scalar("SELECT visibility FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(&mut *tx).await?;
        format!("{} saved as {}", p["name"].as_str().unwrap_or("Deck"), crate::sharing::visibility_words(&seen))
    } else {
        format!("{} saved", p["name"].as_str().unwrap_or("Deck"))
    };
    let result = json!({"label":label,"link":format!("/decks/{id}"),"deck_id":id});
    // The deck and the applied marker commit together: a lost reply cannot create it twice.
    let updated=sqlx::query("UPDATE assistant_changes SET status='applied',result=?,error=NULL,decided_at=? WHERE id=? AND owner_id=? AND status='pending'")
        .bind(result.to_string()).bind(now()).bind(change).bind(&user.id).execute(&mut *tx).await?;
    if updated.rows_affected() != 1 {
        return Err(AppError::Conflict(
            "The proposal is no longer pending; the deck was not saved.".into(),
        ));
    }
    tx.commit().await?;
    crate::deck_checks::wake();
    Ok(result)
}

// ── plan changes ────────────────────────────────────────────────────────────

/// The caller's plan deck by key or name: (key, name).
pub(super) async fn plan_deck(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<(String, String)> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT key, name FROM plan_decks WHERE owner_id = ?1 AND status != 'archived'
           AND (key = ?2 OR lower(name) = lower(?2) OR instr(lower(name), lower(?2)) > 0)
         ORDER BY key = ?2 DESC, lower(name) = lower(?2) DESC, key LIMIT 10",
    )
    .bind(owner)
    .bind(wanted)
    .fetch_all(pool)
    .await?;
    match rows.as_slice() {
        [] => Err(AppError::NotFound("plan deck")),
        [one] => Ok(one.clone()),
        [first, ..] if first.0 == wanted || first.1.eq_ignore_ascii_case(wanted) => Ok(first.clone()),
        many => Err(AppError::bad(format!("Several plans match \"{wanted}\": {}. Say which.", many.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>().join(", ")))),
    }
}

/// A live swap in one plan deck, named by the card that goes in and (when several swaps put the
/// same card in) the card that comes out.
struct SwapRef {
    key: String,
    deck_key: String,
    deck: String,
    card_in: String,
    card_out: Option<String>,
}

impl SwapRef {
    fn label(&self) -> String {
        match &self.card_out {
            Some(o) => format!("{} for {}", self.card_in, o),
            None => format!("{} (nothing comes out)", self.card_in),
        }
    }
}

async fn find_swap(pool: &SqlitePool, owner: &str, args: &Value) -> AppResult<SwapRef> {
    let (deck_key, deck) = plan_deck(pool, owner, arg::text(args, "plan")?).await?;
    let card_in = arg::text(args, "card_in")?;
    let card_out = arg::opt_string(args, "card_out", 200)?;
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT s.ext_key, s.in_name, s.out_name FROM plan_swaps s JOIN plan_decks d ON d.id = s.plan_deck_id AND d.owner_id = s.owner_id
         WHERE s.owner_id = ? AND d.key = ? AND s.retired_at IS NULL AND lower(s.in_name) = lower(?)
           AND (? IS NULL OR lower(IFNULL(s.out_name, '')) = lower(?))
         ORDER BY s.stage, s.sort, s.ext_key",
    )
    .bind(owner)
    .bind(&deck_key)
    .bind(card_in)
    .bind(&card_out)
    .bind(&card_out)
    .fetch_all(pool)
    .await?;
    match rows.as_slice() {
        [] => Err(AppError::bad(format!(
            "{deck}'s plan has no swap putting in {card_in}{}. Check the card names with get_plan.",
            card_out.as_deref().map(|o| format!(" for {o}")).unwrap_or_default()
        ))),
        [(key, card_in, card_out)] => Ok(SwapRef { key: key.clone(), deck_key, deck, card_in: card_in.clone(), card_out: card_out.clone() }),
        many => Err(AppError::bad(format!(
            "Several swaps in {deck}'s plan put in {card_in}; give card_out, one of: {}.",
            many.iter().map(|(_, _, o)| o.clone().unwrap_or_else(|| "(none)".into())).collect::<Vec<_>>().join(", ")
        ))),
    }
}

pub async fn propose_swap(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let (deck_key, deck) = plan_deck(pool, &user.id, arg::text(args, "plan")?).await?;
    let card_in = arg::text(args, "card_in")?.to_string();
    let card_out = arg::opt_string(args, "card_out", 200)?;
    let why = arg::opt_string(args, "why", 2000)?;
    let mut names = vec![card_in.clone()];
    names.extend(card_out.clone());
    let known = known_cards(pool, &names).await?;
    let card_in = known[&card_in].1.clone();
    let card_out = card_out.map(|o| known[&o].1.clone());
    let summary = match &card_out {
        Some(o) => format!("Idea for {deck}: {card_in} for {o}"),
        None => format!("Idea for {deck}: add {card_in}"),
    };
    stage(st, user, via, args, Staged {
            kind: "propose_swap",
            summary,
            detail: why.as_deref().map(|w| format!("Why: {w}")).unwrap_or_default(),
            payload: json!({"deck_key": deck_key, "deck": deck, "in": card_in, "out": card_out, "why": why}),
        },
    )
    .await
}

const DECISIONS: [(&str, &str); 3] = [("want", "Want"), ("unsure", "Not sure"), ("no", "No")];

pub async fn answer_review(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let swap = find_swap(&st.pool, &user.id, args).await?;
    let decision = arg::text(args, "decision")?;
    let label = DECISIONS.iter().find(|(d, _)| *d == decision).map(|(_, l)| *l).ok_or_else(|| AppError::bad("decision must be want, unsure or no"))?;
    let note = arg::opt_string(args, "note", 2000)?;
    let cut = arg::opt_string(args, "cut", 300)?;
    let mut detail = String::new();
    if let Some(c) = &cut {
        let _ = writeln!(detail, "Cut {c} instead.");
    }
    if let Some(n) = &note {
        let _ = writeln!(detail, "Note: {n}");
    }
    stage(st, user, via, args, Staged {
            kind: "answer_review",
            summary: format!("Review, {}: {label} for {}", swap.deck, swap.label()),
            detail,
            payload: json!({"swap_key": swap.key, "deck_key": swap.deck_key, "deck": swap.deck, "decision": decision, "note": note, "cut": cut}),
        },
    )
    .await
}

pub async fn mark_bought(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let swap = find_swap(&st.pool, &user.id, args).await?;
    let value = args.get("value").and_then(Value::as_bool).unwrap_or(true);
    let on = arg::opt_string(args, "on", 10)?.unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string());
    if !crate::plan::model::is_date(&on) {
        return Err(AppError::bad(format!("on: \"{on}\" isn't a YYYY-MM-DD date")));
    }
    let qty = args.get("qty").and_then(Value::as_i64).unwrap_or(1);
    if !(1..=100).contains(&qty) {
        return Err(AppError::bad("qty must be from 1 to 100"));
    }
    let price = args.get("price_paid").and_then(Value::as_f64).filter(|p| p.is_finite() && *p >= 0.0);
    let store = arg::opt_string(args, "store", 200)?;
    let summary = if value {
        format!("Bought, {}: {}", swap.deck, swap.label())
    } else {
        format!("Not bought after all, {}: {}", swap.deck, swap.label())
    };
    let mut detail = String::new();
    if value {
        let _ = write!(detail, "On {on}, {qty} cop{}", if qty == 1 { "y" } else { "ies" });
        if let Some(p) = price {
            let _ = write!(detail, ", ${p:.2} paid");
        }
        if let Some(s) = &store {
            let _ = write!(detail, ", from {s}");
        }
        detail.push_str(". A bought mark is their claim; it doesn't record an order or change a list.");
    }
    stage(st, user, via, args, Staged {
            kind: "mark_bought",
            summary,
            detail,
            payload: json!({"swap_key": swap.key, "deck_key": swap.deck_key, "deck": swap.deck, "value": value, "on": on, "qty": qty, "price_paid": price, "store": store}),
        },
    )
    .await
}

pub async fn mark_installed(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let swap = find_swap(&st.pool, &user.id, args).await?;
    let value = args.get("value").and_then(Value::as_bool).unwrap_or(true);
    let summary = if value { format!("Installed, {}: {}", swap.deck, swap.label()) } else { format!("Not installed, {}: {}", swap.deck, swap.label()) };
    stage(st, user, via, args, Staged { kind: "mark_installed", summary, detail: String::new(), payload: json!({"swap_key": swap.key, "deck_key": swap.deck_key, "deck": swap.deck, "value": value}) },
    )
    .await
}

pub async fn swap_in_prints(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let (key, name) = plan_deck(&st.pool, &user.id, arg::text(args, "plan")?).await?;
    let preview = crate::plan::swap_in::run(&st.pool, &user.id, &key, true).await?;
    if preview.done {
        return Ok(preview.text());
    }
    stage(st, user, via, args, Staged {
            kind: "swap_in_prints",
            summary: format!("Swap the prints into {name}: {} proxies, {} cards moved, {} swaps ticked installed", preview.proxies_added, preview.moved, preview.ticks.len()),
            detail: preview.text(),
            payload: json!({"deck_key": key, "deck": name}),
        },
    )
    .await
}

/// Track one build of a note's deck as that deck's plan, or stop tracking (`build` null), directly:
/// plans don't wait for approval (Bryan, 20 Nov 2026: "Can the MCP just update the plans itself
/// instead of having to have a useless UI do it?"). Applied through `plan::notes`, the same code as
/// `POST /api/plan/from-note`, so the build's changes go into the plan now (`versions::settle`).
/// A connection the person limited to staging (Ask Claude, `mcp:stage`) stages it instead, as
/// every tracking was before: "nothing staged is applied" is what they agreed to.
pub async fn track_build(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    use crate::plan::notes::{TrackRequest, find_build, find_deck, note_document, stop, track};
    let pool = &st.pool;
    let note_id = arg::text(args, "note")?.to_string();
    let deck_key = arg::text(args, "deck")?.to_string();
    let build_id = match args.get("build") {
        None | Some(Value::Null) => None,
        Some(Value::String(b)) if !b.trim().is_empty() => Some(b.trim().to_string()),
        _ => return Err(AppError::bad("build is a build id from the note, or null to stop tracking")),
    };
    // What they asked for and where the conversation is: the plan's history keeps them.
    let asked = arg::opt_string(args, "asked", crate::plan::history::ASKED_MAX)?;
    let conversation = arg::opt_string(args, "conversation", crate::plan::history::WHERE_MAX)?;
    let (doc, note_hash) = {
        let mut conn = pool.acquire().await?;
        note_document(&mut conn, &user.id, &note_id).await?
    };
    let title = doc["title"].as_str().unwrap_or(&note_id).to_string();
    let keys = |v: &Value, list: &str, field: &str| -> String {
        v[list].as_array().into_iter().flatten().filter_map(|x| x[field].as_str()).collect::<Vec<_>>().join(", ")
    };
    let deck = find_deck(&doc, &deck_key)
        .ok_or_else(|| AppError::bad(format!("The note \"{title}\" has no deck \"{deck_key}\"; its decks are {}.", keys(&doc, "decks", "key"))))?;
    let deck_name = deck["name"].as_str().unwrap_or(&deck_key).to_string();
    // A plan another one replaced (`archived_at`) isn't the deck's plan either: tracking its
    // build again brings it back.
    let tracked: Option<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT key, CASE WHEN archived_at IS NULL THEN status ELSE 'archived' END, note_build_id, deck_id
         FROM plan_decks WHERE owner_id = ? AND note_id = ? AND note_deck_key = ?",
    )
    .bind(&user.id)
    .bind(&note_id)
    .bind(&deck_key)
    .fetch_optional(pool)
    .await?;
    let active = tracked.as_ref().filter(|t| t.1 != "archived");
    let Some(build_id) = build_id else {
        let Some((key, _, _, _)) = active else {
            let mut out = format!("No build of {deck_name} in \"{title}\" is tracked, so there's nothing to stop.");
            // Stopped already (a retry after a lost reply, or earlier): what they asked still goes
            // in the archived plan's history, once.
            if let Some((key, ..)) = &tracked
                && via.may_apply()
                && let Some(e) = stopped_entry(&note_id, &title, asked, conversation)
            {
                let recorded = match note_plan(pool, &user.id, &note_id, &deck_key).await {
                    Ok(id) => crate::plan::history::record_once(pool, &user.id, crate::plan::history::PlanRef::Id(&id), &e, via.as_str()).await,
                    Err(err) => Err(err),
                };
                match recorded {
                    Ok(r) => {
                        let _ = write!(out, "\nWhat they asked is in the plan's history (plan key {key}, entry {}).", r.id);
                    }
                    Err(err) => {
                        let _ = write!(out, "\nThe plan's history didn't take what they asked ({err}); record it with `record_plan_history`.");
                    }
                }
            }
            return Ok(out);
        };
        if !via.may_apply() {
            return stage_once(st, user, via, args, Staged {
                    kind: "track_build",
                    summary: format!("Stop tracking {deck_name}'s plan"),
                    detail: "Its swaps, marks and answers are kept; tracking a build again brings them back.".into(),
                    payload: json!({"note_id": note_id, "deck_key": deck_key, "build_id": null, "plan_deck_key": key, "deck": deck_name, "title": title,
                                    "asked": asked, "conversation": conversation, "asked_on": Utc::now().format("%Y-%m-%d").to_string()}),
                },
            )
            .await;
        }
        st.limits.deck_writes.check_user(user)?;
        stop(pool, &user.id, key).await?;
        let mut out = format!(
            "Stopped tracking {deck_name}'s plan (plan key {key}): it's archived, and nothing in it is on their shopping list. Its swaps, \
             marks and answers are kept; tracking a build again brings them back."
        );
        if let Some(e) = stopped_entry(&note_id, &title, asked, conversation) {
            let recorded = match note_plan(pool, &user.id, &note_id, &deck_key).await {
                Ok(id) => crate::plan::history::record_once(pool, &user.id, crate::plan::history::PlanRef::Id(&id), &e, via.as_str()).await,
                Err(err) => Err(err),
            };
            if let Err(err) = recorded {
                let _ = write!(out, "\nThe plan's history didn't take what they asked ({err}); record it with `record_plan_history`.");
            }
        }
        return Ok(out);
    };
    let build = find_build(deck, &build_id)
        .ok_or_else(|| AppError::bad(format!("{deck_name} in \"{title}\" has no build \"{build_id}\"; its builds are {}.", keys(deck, "builds", "id"))))?;
    let label = build["label"].as_str().unwrap_or(&build_id).to_string();
    let yama_deck = match args.get("yama_deck").and_then(Value::as_str).map(str::trim).filter(|w| !w.is_empty()) {
        Some(w) => Some(deck_id(pool, &user.id, w).await?),
        None => None,
    };
    // The same build again is nothing to do, unless it asks for another Yama deck: then it relinks.
    if let Some((key, _, Some(current), linked)) = active
        && *current == build_id
        && (yama_deck.is_none() || yama_deck == *linked)
    {
        let mut out = format!("{label} is already {deck_name}'s plan (plan key {key}); the plan didn't change.");
        // What they asked still goes in its history (a plan tracked before track_build took it, or
        // a retry after a lost reply, which finds the same entry). A connection limited to staging
        // writes nothing here: `record_plan_history` is its way to record it.
        if !via.may_apply() && (asked.is_some() || conversation.is_some()) {
            out.push_str("\nRecord what they asked with `record_plan_history`; nothing is staged for a plan that didn't change.");
        } else if let Some(e) = tracked_entry(&note_id, &title, &build_id, &label, asked, conversation) {
            let recorded = match note_plan(pool, &user.id, &note_id, &deck_key).await {
                Ok(id) => crate::plan::history::record_once(pool, &user.id, crate::plan::history::PlanRef::Id(&id), &e, via.as_str()).await,
                Err(err) => Err(err),
            };
            match recorded {
                Ok(r) if r.again => {
                    let _ = write!(out, "\nWhat they asked was already in the plan's history (entry {}).", r.id);
                }
                Ok(r) => {
                    let _ = write!(out, "\nWhat they asked is in the plan's history (entry {}; `get_plan_history`).", r.id);
                }
                Err(err) => {
                    let _ = write!(out, "\nThe plan's history didn't take what they asked ({err}); record it with `record_plan_history`.");
                }
            }
        }
        return Ok(out);
    }
    if !via.may_apply() {
        let summary = match active {
            Some((_, _, Some(current), _)) if *current == build_id => format!("Link {deck_name}'s plan ({label}) to another Yama deck"),
            Some(_) => format!("Switch {deck_name}'s plan to {label}"),
            None => format!("Track {label} as {deck_name}'s plan"),
        };
        let n = build["swaps"].as_array().map_or(0, Vec::len);
        return stage_once(st, user, via, args, Staged {
                kind: "track_build",
                summary,
                detail: format!("From the note \"{title}\": {n} swap{}. Once applied, its changes go straight into the plan.", if n == 1 { "" } else { "s" }),
                // The note as reviewed: applying refuses if it has changed since (plan::notes::track).
                payload: json!({"note_id": note_id, "deck_key": deck_key, "build_id": build_id, "deck_id": yama_deck, "deck": deck_name, "label": label,
                                "note_hash": note_hash, "title": title, "asked": asked, "conversation": conversation,
                                "asked_on": Utc::now().format("%Y-%m-%d").to_string()}),
            },
        )
        .await;
    }
    st.limits.deck_writes.check_user(user)?;
    let req = TrackRequest {
        note_id,
        deck_key,
        build_id,
        deck_id: yama_deck,
        op_id: None,
        // The note as read above: a save in between is refused rather than tracked unseen.
        expected_note_hash: Some(note_hash),
        proposed: true,
    };
    let t = track(pool, &user.id, &req).await?;
    let mut out = format!("{label} is now {}'s plan (plan key {}), from the note \"{title}\": {} swaps.", t.name, t.plan_deck_key, t.swaps);
    if let Some(e) = tracked_entry(&req.note_id, &title, &req.build_id, &label, asked, conversation) {
        // The plan is tracked either way: a history entry that can't be saved is said, not fatal.
        let recorded = match note_plan(pool, &user.id, &req.note_id, &req.deck_key).await {
            Ok(id) => crate::plan::history::record_once(pool, &user.id, crate::plan::history::PlanRef::Id(&id), &e, via.as_str()).await,
            Err(err) => Err(err),
        };
        match recorded {
            Ok(r) => {
                let _ = write!(out, "\nWhat they asked is in the plan's history (entry {}; `get_plan_history`).", r.id);
            }
            Err(err) => {
                let _ = write!(out, "\nThe plan's history didn't take what they asked ({err}); record it with `record_plan_history`.");
            }
        }
    }
    for v in &t.settled {
        let whose = if v.deck_key == t.plan_deck_key { String::new() } else { format!("{}'s plan, ", v.deck) };
        let _ = write!(out, "\n{whose}version {}: {} change{} went in.", v.version, v.kept, if v.kept == 1 { "" } else { "s" });
        if !v.replaced.is_empty() {
            let _ = write!(out, " It replaced the other plan for this deck ({}), now archived.", v.replaced.join(", "));
        }
        if !v.left_out.is_empty() {
            out.push_str("\nLeft out, because the cut clashes (fix the build in the note and save it again):");
            for l in &v.left_out {
                let _ = write!(out, "\n- {l}");
            }
        }
    }
    if t.settled.is_empty() {
        out.push_str("\nNothing new went in: the plan already had these changes.");
    }
    for w in &t.warnings {
        let _ = write!(out, "\nWarning: {w}");
    }
    let _ = write!(out, "\nThe plan's page: {}. Its buys are on their shopping list and its prints on the next print order; nothing is bought until they mark it.", t.link);
    Ok(out)
}

/// The history entry for tracking a note's build, when they said what they asked for or where the
/// conversation is (the version itself already says which note it came from).
/// The plan a note's deck is tracked as, by its row's id: the note's link stays when an import
/// moves the plan to another key (`notes::make_room`), so its history never lands on another plan.
async fn note_plan(pool: &SqlitePool, owner: &str, note_id: &str, deck_key: &str) -> AppResult<String> {
    sqlx::query_scalar("SELECT id FROM plan_decks WHERE owner_id = ? AND note_id = ? AND note_deck_key = ?")
        .bind(owner)
        .bind(note_id)
        .bind(deck_key)
        .fetch_optional(pool)
        .await?
        .ok_or(AppError::NotFound("plan deck"))
}

/// The history entry for stopping a note's plan, when they said what they asked for or where the
/// conversation is: the same words for the stop and for a retry that finds it stopped.
fn stopped_entry(note_id: &str, title: &str, asked: Option<String>, conversation: Option<String>) -> Option<crate::plan::history::Entry> {
    (asked.is_some() || conversation.is_some()).then(|| crate::plan::history::Entry {
        on: Utc::now().format("%Y-%m-%d").to_string(),
        what: format!("Stopped tracking the note \"{title}\"; the plan is archived."),
        asked,
        conversation,
        work: Some(format!("note {note_id}")),
        group: None,
        cards: vec![],
    })
}

/// The same words whether the build became the plan in this call or already was, so a retry
/// after a lost reply finds the entry the first call recorded.
fn tracked_entry(note_id: &str, title: &str, build_id: &str, label: &str, asked: Option<String>, conversation: Option<String>) -> Option<crate::plan::history::Entry> {
    (asked.is_some() || conversation.is_some()).then(|| crate::plan::history::Entry {
        on: Utc::now().format("%Y-%m-%d").to_string(),
        what: format!("Build \"{label}\" from the note \"{title}\" is the plan."),
        asked,
        conversation,
        work: Some(format!("note {note_id}, build {build_id}")),
        group: None,
        cards: vec![],
    })
}

/// A staged `track_build` (from a connection limited to staging, or from before 20 Nov 2026, when
/// every tracking was staged): applied as tracking is now.
async fn apply_track_build(st: &AppState, user: &User, id: &str, p: &Value) -> AppResult<Value> {
    st.limits.deck_writes.check_user(user)?;
    let note_id = p["note_id"].as_str().unwrap_or_default().to_string();
    let deck_key = p["deck_key"].as_str().unwrap_or_default().to_string();
    match p["build_id"].as_str() {
        Some(build_id) => {
            let req = crate::plan::notes::TrackRequest {
                note_id,
                deck_key,
                build_id: build_id.to_string(),
                deck_id: p["deck_id"].as_str().map(String::from),
                op_id: Some(format!("{DEVICE}-{id}")),
                expected_note_hash: p["note_hash"].as_str().map(String::from),
                // A build taken up from a note is the deck's next plan version, settled straight away.
                proposed: true,
            };
            let t = crate::plan::notes::track(&st.pool, &user.id, &req).await?;
            let opt = |k: &str| p[k].as_str().map(String::from);
            let title = opt("title").unwrap_or_else(|| req.note_id.clone());
            let mut unrecorded = String::new();
            if let Some(mut e) = tracked_entry(&req.note_id, &title, &req.build_id, &t.build_label, opt("asked"), opt("conversation")) {
                // The day they asked, not the day it was applied.
                if let Some(on) = opt("asked_on").filter(|d| crate::plan::model::is_date(d)) {
                    e.on = on;
                }
                // Tracked either way; the history entry is a note on it.
                let op = format!("{DEVICE}-{id}");
                let recorded = match note_plan(&st.pool, &user.id, &req.note_id, &req.deck_key).await {
                    Ok(plan) => crate::plan::history::record(&st.pool, &user.id, crate::plan::history::PlanRef::Id(&plan), &e, Some(&op), None, "staged").await,
                    Err(err) => Err(err),
                };
                // Said on the applied change, so it isn't lost: the plan is tracked either way.
                if let Err(err) = recorded {
                    tracing::warn!("plan history for a staged track_build: {err}");
                    unrecorded = format!("; what they asked wasn't recorded in the plan's history ({err})");
                }
            }
            Ok(json!({"label": format!("{} is {}'s plan ({} changes){unrecorded}", t.build_label, t.name, t.swaps), "link": t.link}))
        }
        None => {
            // Found by the note link: an import may have moved the plan to another key since.
            let key: Option<String> = sqlx::query_scalar("SELECT key FROM plan_decks WHERE owner_id = ? AND note_id = ? AND note_deck_key = ?")
                .bind(&user.id)
                .bind(&note_id)
                .bind(&deck_key)
                .fetch_optional(&st.pool)
                .await?;
            let key = key.ok_or(AppError::NotFound("plan deck"))?;
            crate::plan::notes::stop(&st.pool, &user.id, &key).await?;
            let opt = |k: &str| p[k].as_str().map(String::from);
            let mut unrecorded = String::new();
            if opt("asked").is_some() || opt("conversation").is_some() {
                let e = crate::plan::history::Entry {
                    on: opt("asked_on").filter(|d| crate::plan::model::is_date(d)).unwrap_or_else(|| Utc::now().format("%Y-%m-%d").to_string()),
                    what: format!("Stopped tracking the note \"{}\"; the plan is archived.", opt("title").unwrap_or_else(|| note_id.clone())),
                    asked: opt("asked"),
                    conversation: opt("conversation"),
                    work: Some(format!("note {note_id}")),
                    group: None,
                    cards: vec![],
                };
                let op = format!("{DEVICE}-{id}");
                let recorded = match note_plan(&st.pool, &user.id, &note_id, &deck_key).await {
                    Ok(plan) => crate::plan::history::record(&st.pool, &user.id, crate::plan::history::PlanRef::Id(&plan), &e, Some(&op), None, "staged").await,
                    Err(err) => Err(err),
                };
                if let Err(err) = recorded {
                    tracing::warn!("plan history for a staged stop: {err}");
                    unrecorded = format!("; what they asked wasn't recorded in the plan's history ({err})");
                }
            }
            Ok(json!({"label": format!("Stopped tracking {}'s plan{unrecorded}", p["deck"].as_str().unwrap_or("the deck")), "link": "/decks/plans"}))
        }
    }
}

/// The planner op a plan change becomes. Its op id is the change's, so it applies once.
fn plan_op(kind: &str, id: &str, p: &Value) -> Value {
    let at = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    let mut op = json!({"op_id": format!("{DEVICE}-{id}"), "device_id": DEVICE, "at": at});
    let o = op.as_object_mut().expect("an object");
    match kind {
        "propose_swap" => {
            o.insert("kind".into(), json!("idea"));
            o.insert("deck_key".into(), p["deck_key"].clone());
            o.insert("in".into(), p["in"].clone());
            o.insert("out".into(), p["out"].clone());
            o.insert("why".into(), p["why"].clone());
        }
        "answer_review" => {
            o.insert("kind".into(), json!("review"));
            o.insert("swap_key".into(), p["swap_key"].clone());
            o.insert("decision".into(), p["decision"].clone());
            o.insert("note".into(), p["note"].clone());
            o.insert("cut".into(), p["cut"].clone());
        }
        "mark_bought" => {
            o.insert("kind".into(), json!("bought"));
            o.insert("swap_key".into(), p["swap_key"].clone());
            o.insert("value".into(), p["value"].clone());
            o.insert("qty".into(), p["qty"].clone());
            o.insert("price_paid".into(), p["price_paid"].clone());
            o.insert("store_label".into(), p["store"].clone());
            if p["value"].as_bool() == Some(true) {
                o.insert("on".into(), p["on"].clone());
            }
        }
        _ => {
            o.insert("kind".into(), json!("installed"));
            o.insert("swap_key".into(), p["swap_key"].clone());
            o.insert("value".into(), p["value"].clone());
        }
    }
    op
}

async fn apply_plan(st: &AppState, user: &User, kind: &str, id: &str, p: &Value) -> AppResult<Value> {
    let reply = crate::plan::inputs::apply_ops(&st.pool, &user.id, vec![plan_op(kind, id, p)], Utc::now()).await?;
    let r = reply.results.first().ok_or_else(|| anyhow::anyhow!("the planner returned no result"))?;
    if r.status == "rejected" || r.original.as_deref() == Some("rejected") {
        return Err(AppError::Conflict(format!("The planner refused it: {}", r.error.clone().unwrap_or_default())));
    }
    let deck = p["deck"].as_str().unwrap_or("the plan");
    let label = match kind {
        "propose_swap" => format!("Saved as an idea for {deck}"),
        "answer_review" => format!("Answered in {deck}'s review"),
        "mark_bought" => format!("Marked in {deck}'s plan"),
        _ => format!("Marked in {deck}'s plan"),
    };
    Ok(json!({"label": label, "link": crate::plan::page_link(p["deck_key"].as_str().unwrap_or_default())}))
}

// ── lab runs ────────────────────────────────────────────────────────────────

/// One of their decks by name or id, else a precon by name or slug: the lab's list choice and its
/// name.
async fn list_choice(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<(Value, String)> {
    match deck_id(pool, owner, wanted).await {
        Ok(id) => {
            let name: String = sqlx::query_scalar("SELECT name FROM decks WHERE id = ?").bind(&id).fetch_one(pool).await?;
            Ok((json!({"kind": "deck", "id": id}), name))
        }
        Err(AppError::NotFound(_)) => match precon_id(pool, wanted).await {
            Ok((id, name)) => Ok((json!({"kind": "precon", "id": id}), name)),
            Err(AppError::NotFound(_)) => Err(AppError::bad(format!("No deck of theirs and no precon matches \"{wanted}\"."))),
            Err(e) => Err(e),
        },
        Err(e) => Err(e),
    }
}

/// A list from `deck` (their deck or a precon) or `list` (pasted, named by `label`).
async fn list_arg(pool: &SqlitePool, owner: &str, args: &Value, deck: &str, list: &str, label: &str, what: &str) -> AppResult<(Value, String)> {
    match (arg::opt_string(args, deck, 300)?, arg::opt_string(args, list, crate::lab::experiments::MAX_TEXT_BYTES)?) {
        (Some(d), None) => list_choice(pool, owner, &d).await,
        (None, Some(text)) => {
            let label = arg::opt_string(args, label, 120)?.unwrap_or_else(|| "A pasted list".into());
            Ok((json!({"kind": "list", "text": text, "label": label}), label))
        }
        _ => Err(AppError::bad(format!("Give {what}: either {deck} (one of their decks or a precon) or {list} (a whole list), not both."))),
    }
}

/// A game count the caller may choose (as the lab checks it), or the default.
fn games_arg(user: &User, args: &Value, default: Option<u32>) -> AppResult<u32> {
    let games = match args.get("games").filter(|v| !v.is_null()) {
        None => default.unwrap_or(crate::lab::experiments::game_choices(user)[0]),
        Some(v) => v.as_u64().and_then(|g| u32::try_from(g).ok()).ok_or_else(|| AppError::bad("games must be a whole number"))?,
    };
    crate::lab::experiments::check_games(user, games)?;
    Ok(games)
}

/// The fewest games the caller may choose that are at least `wanted`, else the most.
fn games_at_least(user: &User, wanted: usize) -> u32 {
    let wanted = u32::try_from(wanted).unwrap_or(u32::MAX);
    if user.is_admin {
        return (wanted.max(2).div_ceil(2) * 2).min(crate::lab::experiments::ADMIN_MAX_GAMES);
    }
    let choices = crate::lab::experiments::game_choices(user);
    choices.iter().copied().find(|&c| c >= wanted).unwrap_or(choices[choices.len() - 1])
}

fn engine_words(engine: &str, ai: &str, forge_ai: &str) -> String {
    match engine {
        "forge" => format!("on Forge with its {forge_ai} AI"),
        "both" => format!("on phase ({ai} AI) and Forge ({forge_ai} AI) side by side, each playing every pod"),
        _ => format!("on phase with the {ai} AI"),
    }
}

pub async fn start_lab_run(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    crate::lab::experiments::require_allowance(user, &st.cfg.lab_quota)?;
    let pool = &st.pool;
    let mode = arg::opt_string(args, "mode", 20)?.unwrap_or_else(|| "change".into());
    let games = games_arg(user, args, None)?;
    let engine = arg::opt_string(args, "engine", 10)?.unwrap_or_else(|| "phase".into());
    let engines = crate::lab::forge::EngineMode::parse(Some(&engine)).map_err(AppError::bad)?;
    crate::lab::experiments::require_engine(user, engines.forge())?;
    let ai = arg::opt_string(args, "ai", 10)?.unwrap_or_else(|| "Easy".into());
    if !["Easy", "Medium"].contains(&ai.as_str()) && !user.is_admin {
        return Err(AppError::bad("ai must be Easy or Medium"));
    }
    let forge_ai = arg::opt_string(args, "forge_ai", 20)?.unwrap_or_else(|| crate::lab::forge::DEFAULT_PROFILE.into());
    if !crate::lab::forge::FORGE_PROFILES.contains(&forge_ai.as_str()) {
        return Err(AppError::bad(format!("forge_ai must be one of {}", crate::lab::forge::FORGE_PROFILES.join(", "))));
    }
    let (field, against) = match arg::opt_string(args, "opponents", 20)?.as_deref() {
        None | Some("strongest") => (json!({"kind": "precons_top", "n": crate::lab::experiments::DEFAULT_FIELD}), "the strongest precons".to_string()),
        Some("similar") => match arg::opt_string(args, "near", 300)? {
            Some(near) => {
                let (id, name) = precon_id(pool, &near).await?;
                (json!({"kind": "precons_near", "n": crate::lab::experiments::DEFAULT_FIELD, "ids": [id]}), format!("the precons nearest in strength to {name}"))
            }
            None => (json!({"kind": "precons_near", "n": crate::lab::experiments::DEFAULT_FIELD}), "the precons nearest in strength to the list".to_string()),
        },
        Some("all_precons") => (json!({"kind": "precons_all"}), "every precon".to_string()),
        Some("my_decks") => (json!({"kind": "my_decks"}), "their own decks".to_string()),
        Some(other) => return Err(AppError::bad(format!("opponents: \"{other}\" isn't strongest, similar, all_precons or my_decks"))),
    };
    let mut request = json!({"mode": mode, "field": field, "games": games, "difficulty": ai});
    if let Some(runner) = arg::opt_string(args, "runner", 10)? {
        crate::lab::remote::Route::parse(Some(&runner)).map_err(AppError::bad)?;
        if runner != "auto" && !user.is_admin {
            return Err(AppError::bad("runner: only an admin's runs can choose where they play"));
        }
        request["runner"] = json!(runner);
    }
    if engine != "phase" {
        request["engine"] = json!(engine);
        request["forge_ai"] = json!(forge_ai);
    }
    let summary = match mode.as_str() {
        "change" | "solo" => {
            let (base, base_label) = list_arg(pool, &user.id, args, "deck", "list", "label", "the list to start from").await?;
            request["base"] = base;
            let (add, cut) = (arg::names(args, "add", MAX_CARDS)?, arg::names(args, "cut", MAX_CARDS)?);
            if mode == "solo" {
                if !add.is_empty() || !cut.is_empty() {
                    return Err(AppError::bad("A solo run plays the list as it is: leave out add and cut, or use mode change."));
                }
                format!("Lab run, {base_label} as it is")
            } else {
                if add.is_empty() && cut.is_empty() {
                    return Err(AppError::bad("Name at least one card to add or cut (or use mode solo to run the list as it is)."));
                }
                let known = known_cards(pool, &[add.clone(), cut.clone()].concat()).await?;
                let canon = |names: &[String]| -> Vec<String> { names.iter().map(|n| known[n].1.clone()).collect() };
                let (add, cut) = (canon(&add), canon(&cut));
                let mut parts: Vec<String> = add.iter().map(|c| format!("+{c}")).collect();
                parts.extend(cut.iter().map(|c| format!("\u{2212}{c}")));
                request["variant"] = json!({"add": add, "cut": cut});
                format!("Lab run, {base_label}: {}", parts.join(", "))
            }
        }
        "compare" => {
            let (a, a_label) = list_arg(pool, &user.id, args, "deck", "list", "label", "the first list").await?;
            let (b, b_label) = list_arg(pool, &user.id, args, "other", "other_list", "other_label", "the second list").await?;
            request["base"] = a;
            request["other"] = b;
            format!("Lab run, {a_label} against {b_label}")
        }
        "versus" | "tournament" => {
            let names: Vec<String> = match args.get("entrants") {
                Some(Value::Array(a)) => a.iter().map(|v| v.as_str().filter(|n| !n.trim().is_empty() && n.len() <= 300).map(str::trim).map(String::from).ok_or_else(|| AppError::bad("Each named entrant must be a nonempty deck or precon name"))).collect::<AppResult<_>>()?,
                None => vec![],
                _ => return Err(AppError::bad("entrants must be an array of names")),
            };
            let pasted = match args.get("entrant_lists") {
                Some(Value::Array(a)) => a.as_slice(),
                None => &[],
                _ => return Err(AppError::bad("entrant_lists must be an array of labelled lists")),
            };
            let max = if mode == "tournament" { crate::lab::experiments::MAX_TOURNAMENT_ENTRANTS } else { crate::lab::experiments::MAX_ENTRANTS };
            let min = if mode == "tournament" { 1 } else { 2 };
            if !(min..=max).contains(&(names.len() + pasted.len())) {
                return Err(AppError::bad(format!("{mode} needs {min} to {max} entrants")));
            }
            let mut entrants = Vec::new();
            let mut labels = Vec::new();
            for n in &names {
                let (choice, label) = list_choice(pool, &user.id, n).await?;
                entrants.push(choice);
                labels.push(label);
            }
            for input in pasted {
                let text = arg::opt_string(input, "list", crate::lab::experiments::MAX_TEXT_BYTES)?.ok_or_else(|| AppError::bad("Each pasted entrant needs list text"))?;
                let label = arg::opt_string(input, "label", 120)?.filter(|s| !s.trim().is_empty()).ok_or_else(|| AppError::bad("Each pasted entrant needs a label"))?;
                entrants.push(json!({"kind": "list", "text": text, "label": label}));
                labels.push(label);
            }
            let pod = args.get("pod").and_then(Value::as_u64).unwrap_or(4);
            request["entrants"] = json!(entrants);
            request["pod"] = json!(pod);
            if (mode == "tournament" && args.get("opponents").is_none()) || (mode == "versus" && (pod == 2 || entrants.len() >= 4)) {
                request.as_object_mut().map(|o| o.remove("field"));
            }
            if mode == "tournament" { format!("Tournament, {} selected lists", labels.len()) } else { format!("Lab run, head to head: {}", labels.join(", ")) }
        }
        other => return Err(AppError::bad(format!("mode: \"{other}\" isn't change, compare, solo, versus or tournament"))),
    };
    let engines = engine_words(&engine, &ai, &forge_ai);
    let detail = match mode.as_str() {
        "change" => format!("{games} games against {against}, the base list against the changed one in the same pods, {engines}."),
        "compare" => format!("{games} games against {against}, the two lists in the same pods, {engines}."),
        "solo" => format!("{games} games against {against}, {engines}."),
        "tournament" => format!("At least {games} appearances per unique deck per engine in one shared field, randomized four-player pods with balanced seats; total games scale with the final field size. Identical lists are counted once. Optional opponents join the field as scored entrants. {engines}."),
        _ if request.get("field").is_some() => format!("{games} games, with {against} filling empty seats, {engines}."),
        _ => format!("{games} games, {engines}."),
    };
    stage(st, user, via, args, Staged { kind: "start_lab_run", summary, detail, payload: request }).await
}

async fn apply_lab_run(st: &AppState, user: &User, id: &str, p: &Value) -> AppResult<Value> {
    let mut req = p.clone();
    req["op_id"] = json!(format!("{DEVICE}-{id}"));
    let req: crate::lab::experiments::NewExperiment = serde_json::from_value(req).map_err(anyhow::Error::from)?;
    let sim = st.lab.simulator()?;
    let made = crate::lab::experiments::create_with(&st.pool, user, req, sim.as_ref(), &st.cfg.lab_quota, &st.lab.forge_access()).await?;
    st.lab.wake();
    st.lab.wake_forge();
    Ok(json!({"label": format!("Lab run queued: {}", made.item.name), "link": format!("/lab/runs/{}", made.item.id)}))
}

/// One of the caller's experiments as staging needs it.
struct RunInfo {
    name: String,
    status: String,
    mode: String,
    /// Pod templates (games per engine in solo and versus).
    pods: usize,
    engine: String,
    /// Each engine's results so far (phase's half first in a "both" run).
    summaries: Vec<crate::lab::stats::Summary>,
}

async fn run_info(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<RunInfo> {
    type Row = (String, String, Option<String>, i64, Option<String>, Option<String>, Option<String>);
    let row: Option<Row> = sqlx::query_as(
        "SELECT name, status, json_extract(spec, '$.mode'), json_extract(spec, '$.pods'), json_extract(spec, '$.engines.mode'),
                summary, summary_forge
         FROM lab_experiments WHERE id = ? AND owner_id = ?",
    )
    .bind(id)
    .bind(owner)
    .fetch_optional(pool)
    .await?;
    let (name, status, mode, pods, engine, summary, forge) = row.ok_or(AppError::NotFound("experiment"))?;
    let summaries = [summary, forge].into_iter().flatten().filter_map(|t| serde_json::from_str(&t).ok()).collect();
    Ok(RunInfo {
        name,
        status,
        mode: mode.unwrap_or_else(|| "change".into()),
        pods: usize::try_from(pods).unwrap_or(0),
        engine: engine.unwrap_or_else(|| "phase".into()),
        summaries,
    })
}

/// Games one pod takes on one engine.
fn per_pod(mode: &str) -> usize {
    if matches!(mode, "solo" | "versus" | "tournament") { 1 } else { 2 }
}

pub async fn more_lab_games(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    crate::lab::experiments::require_allowance(user, &st.cfg.lab_quota)?;
    let id = arg::text(args, "id")?;
    let run = run_info(&st.pool, &user.id, id).await?;
    // A run on Forge can't be added to or repeated on the short allowance: say so now, not at Apply.
    crate::lab::experiments::require_engine(user, run.engine != "phase")?;
    if matches!(run.mode.as_str(), "versus" | "tournament") {
        return Err(AppError::bad("A head-to-head run can't take more games; use rerun_lab_run."));
    }
    if run.status != "done" {
        return Err(AppError::bad(format!("Only a finished run can take more games; this one is {}.", run.status)));
    }
    // Enough for the run's settle estimate, where it has one (the larger of the two engines').
    let per = per_pod(&run.mode);
    let default = run.summaries.iter().filter_map(crate::lab::stats::pods_to_add).max().map(|n| games_at_least(user, n as usize * per));
    let games = games_arg(user, args, default)?;
    let new_pods = games as usize / per;
    let mut detail = format!(
        "{games} more games{}: {} pods so far, then {new_pods} more that continue the same schedule and pool with them.",
        if run.engine == "both" { " on each engine" } else { "" },
        run.pods
    );
    for sm in &run.summaries {
        if let Some(n) = sm.paired.settle_pods {
            let _ = write!(detail, " If the difference holds, about {n} counted pods would settle it ({} so far).", sm.paired.pods);
        }
    }
    let summary = format!("More lab games, {}: {games} more", run.name);
    stage(st, user, via, args, Staged { kind: "more_lab_games", summary, detail, payload: json!({"experiment": id, "games": games, "seen_pods": run.pods}) }).await
}

async fn apply_more_games(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let id = p["experiment"].as_str().unwrap_or_default();
    let games = p["games"].as_u64().and_then(|g| u32::try_from(g).ok()).unwrap_or(0);
    let seen = p["seen_pods"].as_u64().and_then(|n| usize::try_from(n).ok()).unwrap_or(0);
    let run = run_info(&st.pool, &user.id, id).await?;
    if run.pods != seen {
        return Err(AppError::Conflict(format!("The run has {} pods now, not the {seen} it had when this was staged; stage it again.", run.pods)));
    }
    let sim = st.lab.simulator()?;
    let d = crate::lab::experiments::more_with(&st.pool, user, id, games, seen, sim.as_ref(), &st.cfg.lab_quota, &st.lab.forge_access()).await?;
    st.lab.wake();
    st.lab.wake_forge();
    Ok(json!({"label": format!("{games} more games queued: {}", d.item.name), "link": format!("/lab/runs/{id}")}))
}

pub async fn run_lab_again(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    crate::lab::experiments::require_allowance(user, &st.cfg.lab_quota)?;
    let id = arg::text(args, "id")?;
    let run = run_info(&st.pool, &user.id, id).await?;
    // A run on Forge can't be added to or repeated on the short allowance: say so now, not at Apply.
    crate::lab::experiments::require_engine(user, run.engine != "phase")?;
    let had = if run.mode == "tournament" {
        let target: Option<i64> = sqlx::query_scalar("SELECT json_extract(spec, '$.games_per_deck') FROM lab_experiments WHERE id=? AND owner_id=?")
            .bind(id).bind(&user.id).fetch_one(&st.pool).await?;
        target.unwrap_or(100).max(2) as usize
    } else { run.pods * per_pod(&run.mode) };
    let games = games_arg(user, args, Some(games_at_least(user, had)))?;
    let summary = format!("Lab run again, {}: {games} games", run.name);
    let detail = format!(
        "A new run with the same lists, opponents, engines and AI{}, and a new seed. The first run stays as it is.",
        if run.engine == "both" { format!(" ({games} games on each engine)") } else { String::new() }
    );
    stage(st, user, via, args, Staged { kind: "run_lab_again", summary, detail, payload: json!({"experiment": id, "games": games}) }).await
}

async fn apply_again(st: &AppState, user: &User, change: &str, p: &Value) -> AppResult<Value> {
    let id = p["experiment"].as_str().unwrap_or_default();
    let games = p["games"].as_u64().and_then(|g| u32::try_from(g).ok()).unwrap_or(0);
    let sim = st.lab.simulator()?;
    let op = format!("{DEVICE}-{change}");
    let d = crate::lab::experiments::again_with(&st.pool, user, id, games, Some(&op), sim.as_ref(), &st.cfg.lab_quota, &st.lab.forge_access()).await?;
    st.lab.wake();
    st.lab.wake_forge();
    Ok(json!({"label": format!("Lab run queued: {}", d.item.name), "link": format!("/lab/runs/{}", d.item.id)}))
}

pub async fn cancel_lab_run(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let id = arg::text(args, "id")?;
    let run = run_info(&st.pool, &user.id, id).await?;
    if !matches!(run.status.as_str(), "queued" | "running") {
        return Err(AppError::bad(format!("This run is {}, so there's nothing to cancel.", run.status)));
    }
    let summary = format!("Cancel lab run, {}", run.name);
    let detail = "Games already playing finish and count; no new ones start. The results so far stay.".to_string();
    stage(st, user, via, args, Staged { kind: "cancel_lab_run", summary, detail, payload: json!({"experiment": id}) }).await
}

async fn apply_cancel(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let id = p["experiment"].as_str().unwrap_or_default();
    let lab = &st.lab;
    let d = crate::lab::experiments::cancel(&st.pool, &user.id, id, &|e: &str| lab.playing(e)).await?;
    lab.wake();
    let label = if d.item.status == "cancelled" { format!("Lab run cancelled: {}", d.item.name) } else { format!("{} was already {}", d.item.name, d.item.status) };
    Ok(json!({"label": label, "link": format!("/lab/runs/{id}")}))
}

// ── collection ──────────────────────────────────────────────────────────────

/// The id `container` gives copies in no binder, box or list ("Loose" on the collection page).
/// Queries match it with `COALESCE(i.container_id, '') = ?`; writes turn it back into no container.
const LOOSE: &str = "";

/// Names that mean the copies in no binder, box or list, unless they have a container of that name.
fn means_loose(wanted: &str) -> bool {
    matches!(wanted.trim().to_lowercase().as_str(), "loose" | "unfiled" | "no container" | "not in a container" | "none")
}

/// A container id as stored: `LOOSE` is none.
fn stored(id: &str) -> Option<String> {
    (id != LOOSE).then(|| id.to_string())
}

/// The caller's binder, deck box, box or list by name or path: (id, its path as shown, "Big box ›
/// Bulk Basic › Plains"). A path is "Big box/Bulk Basic/Plains" (or with "›"); a plain name works
/// when only one container has it. "Loose" is their copies in none (id `LOOSE`). Unknown names
/// list theirs; a name several share lists their paths.
async fn container(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<(String, String)> {
    let tree = Tree::load(&mut *pool.acquire().await?, owner).await?;
    container_in(&tree, wanted)
}

/// [`container`] against a tree already loaded.
pub(crate) fn container_in(tree: &Tree, wanted: &str) -> AppResult<(String, String)> {
    let found = sections::find(tree, wanted);
    match found.as_slice() {
        [one] => return Ok((one.id.clone(), tree.shown(&one.id))),
        [] => {}
        many => {
            return Err(AppError::bad(format!(
                "Several of their containers are called \"{wanted}\": {}. Name one by its path (\"{}\") or id.",
                many.iter().take(20).map(|n| format!("{} ({}, id {})", tree.shown(&n.id), n.kind, n.id)).collect::<Vec<_>>().join("; "),
                tree.path(&many[0].id).join("/")
            )));
        }
    }
    if means_loose(wanted) {
        return Ok((LOOSE.to_string(), "Loose (in no binder or box)".to_string()));
    }
    let low = wanted.to_lowercase();
    let near: Vec<&sections::Node> = tree.nodes.iter().filter(|n| n.name.to_lowercase().contains(&low)).collect();
    match near.as_slice() {
        [one] => Ok((one.id.clone(), tree.shown(&one.id))),
        _ => {
            let all = tree.ordered();
            Err(AppError::bad(format!(
                "They have no binder, deck box or list called \"{wanted}\". Theirs: {}. A section is named by its path, such as \"Big box/Bulk Basic\". \"Loose\" names their copies in none.",
                if all.is_empty() { "none yet".into() } else { all.iter().take(60).map(|n| tree.shown(&n.id)).collect::<Vec<_>>().join(", ") }
            )))
        }
    }
}

/// The printing `add_to_collection` adds: which one, the finishes it comes in, and what makes it special.
#[derive(sqlx::FromRow)]
struct AddPrinting {
    scryfall_id: String,
    set_name: String,
    collector_number: String,
    finishes: String,
    #[sqlx(flatten)]
    treatment: crate::cards::treatment::Treatment,
}

pub async fn add_to_collection(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let wanted = arg::text(args, "card")?.to_string();
    let known = known_cards(pool, std::slice::from_ref(&wanted)).await?;
    let (oracle_id, name) = known[&wanted].clone();
    let qty = args.get("qty").and_then(Value::as_i64).unwrap_or(1);
    if !(1..=100).contains(&qty) {
        return Err(AppError::bad("qty must be from 1 to 100"));
    }
    let set = arg::opt_string(args, "set", 10)?;
    let number = arg::opt_string(args, "number", 20)?;
    let printing: Option<AddPrinting> = match &set {
        Some(set) => {
            sqlx::query_as(
                // Tokens share names (Scryfall has many cards called Soldier, and a Tarmogoyf token): a
                // set and number name one printing, so one of any card with this exact name counts,
                // the one the name resolved to first.
                "SELECT p.scryfall_id, p.set_name, p.collector_number, p.finishes, p.promo_types, p.frame_effects, p.border_color, p.full_art FROM printings p
                 WHERE p.oracle_id IN (SELECT o.oracle_id FROM cards o WHERE o.name = (SELECT n.name FROM cards n WHERE n.oracle_id = ?1) COLLATE NOCASE)
                   AND lower(p.set_code) = lower(?2) AND (?3 IS NULL OR p.collector_number = ?3)
                 ORDER BY p.oracle_id = ?1 DESC, p.lang = 'en' DESC, p.collector_number LIMIT 1",
            )
            .bind(&oracle_id)
            .bind(set)
            .bind(&number)
            .fetch_optional(pool)
            .await?
        }
        None => {
            sqlx::query_as(
                "SELECT p.scryfall_id, p.set_name, p.collector_number, p.finishes, p.promo_types, p.frame_effects, p.border_color, p.full_art FROM cards c JOIN printings p ON p.scryfall_id = c.default_printing WHERE c.oracle_id = ?",
            )
            .bind(&oracle_id)
            .fetch_optional(pool)
            .await?
        }
    };
    let AddPrinting { scryfall_id, set_name, collector_number: number, finishes, treatment } = printing.ok_or_else(|| {
        AppError::bad(match &set {
            Some(s) => format!("Yama has no printing of {name} in set \"{s}\"{}.", number.as_deref().map(|n| format!(" numbered {n}")).unwrap_or_default()),
            None => format!("Yama has no printing of {name} to add."),
        })
    })?;
    let place = match arg::opt_string(args, "container", 200)? {
        Some(c) => Some(container(pool, &user.id, &c).await?).filter(|(id, _)| id != LOOSE),
        None => None,
    };
    let proxy = args.get("proxy").and_then(Value::as_bool).unwrap_or(false);
    // The finishes this printing comes in (a surge foil printing only in foil, an etched one only
    // etched). Unknown (an empty list): any. A proxy isn't a real copy of the printing, so it can be
    // any finish, and regular unless said, as the scanner files one.
    let offered: Vec<String> = if proxy { Vec::new() } else { serde_json::from_str(&finishes).unwrap_or_default() };
    let finish = match arg::opt_string(args, "finish", 10)? {
        Some(f) => f,
        // Not named: regular if it comes that way, else its only finish.
        None => ["nonfoil", "foil", "etched"].into_iter().find(|f| offered.is_empty() || offered.iter().any(|o| o == f)).unwrap_or("nonfoil").to_string(),
    };
    if !["nonfoil", "foil", "etched"].contains(&finish.as_str()) {
        return Err(AppError::bad("finish must be nonfoil, foil or etched"));
    }
    if !offered.is_empty() && !offered.contains(&finish) {
        return Err(AppError::bad(format!("{set_name} #{number} doesn't come in {finish}; it comes in {}.", offered.join(", "))));
    }
    let special = treatment.label(Some(&finish)).map(|l| format!(", {l}")).unwrap_or_default();
    let summary = format!(
        "Add {qty} {name}{} ({set_name} #{number}{}{special}) to {}",
        if proxy { " proxy" } else { "" },
        if finish == "nonfoil" { String::new() } else { format!(", {finish}") },
        place.as_ref().map(|(_, n)| n.as_str()).unwrap_or("the collection (not in a binder or box)")
    );
    let payload = json!({
        "scryfall_id": scryfall_id, "name": name, "qty": qty, "proxy": proxy, "finish": finish,
        "container_id": place.as_ref().map(|(id, _)| id), "container": place.as_ref().map(|(_, n)| n),
    });
    stage(st, user, via, args, Staged { kind: "add_to_collection", summary, detail: String::new(), payload }).await
}

/// `record_print_batch`: a finished batch of a done print project, as proxies, staged (or with
/// `dry_run`, only shown). Applying records it through print/batch.rs with the change's id as the
/// batch id, so applying twice adds it once.
pub async fn record_print_batch(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let project = super::print::project_id(pool, &user.id, arg::text(args, "project")?).await?;
    let sets = match args.get("sets").filter(|v| !v.is_null()) {
        None => 1,
        Some(v) => v.as_i64().ok_or_else(|| AppError::bad("sets: a whole number from 1 to 100"))?,
    };
    let version = match args.get("version").filter(|v| !v.is_null()) {
        None => None,
        Some(v) => Some(v.as_i64().ok_or_else(|| AppError::bad("version: a whole number"))?),
    };
    let place = match arg::opt_string(args, "container", 200)? {
        Some(c) => Some(container(pool, &user.id, &c).await?).filter(|(id, _)| id != LOOSE),
        None => None,
    };
    let credits = print_batch_credits(args)?;
    let preview = crate::print::batch::preview(pool, &user.id, &project, sets, &credits, place.as_ref().map(|(id, _)| id.as_str())).await?;
    if let Some(v) = version
        && preview["version"].as_i64() != Some(v)
    {
        return Err(AppError::Conflict(format!("That project is at version {}, not {v}: it changed since it was read. Nothing was staged.", preview["version"])));
    }
    let name = preview["project_name"].as_str().unwrap_or("").to_string();
    let where_ = place.as_ref().map(|(_, n)| n.clone()).unwrap_or_else(|| "the collection (not in a binder or box)".into());
    let copies = preview["copies"].as_i64().unwrap_or(0);
    let summary = format!("Add {copies} proxies from print project \"{name}\" ({sets} {}) to {where_}", if sets == 1 { "set" } else { "sets" });
    let mut detail = String::new();
    for l in preview["lines"].as_array().into_iter().flatten() {
        let which = if l["exact"] == true { "the printing pictured" } else { "Yama's reference printing; the picture names none" };
        let credited = match l["credited"].as_i64() {
            Some(n) if n > 0 => format!("; {n} already in, not added again"),
            _ => String::new(),
        };
        let _ = writeln!(detail, "{} {} ({} #{}, {which}{credited})", l["qty"], l["name"].as_str().unwrap_or(""), l["set"].as_str().unwrap_or("").to_uppercase(), l["number"].as_str().unwrap_or(""));
    }
    let skipped: Vec<String> = preview["skipped"].as_array().into_iter().flatten().map(|s| format!("{} {}", s["qty"], s["name"].as_str().unwrap_or(""))).collect();
    if !skipped.is_empty() {
        let _ = writeln!(detail, "Not recorded, as Yama knows no card for them: {}", skipped.join(", "));
    }
    let before = crate::print::batch::list(pool, &user.id, &project).await?;
    let mut problems = Vec::new();
    if preview["status"] != "done" {
        problems.push(format!("Print project \"{name}\" isn't marked done: mark it done (update_print_project) once the batch is finished."));
    }
    if preview["lines"].as_array().is_none_or(|l| l.is_empty()) {
        problems.push("None of its cards is a card Yama knows, so there is nothing to record.".to_string());
    }
    if !before.is_empty() && !arg::flag(args, "another", false)? {
        let said: Vec<String> = before.iter().map(|b| format!("{}: {}", b["created_at"].as_str().unwrap_or(""), super::print::batch_words(b))).collect();
        problems.push(format!("It already has batches recorded ({}). Stage another only when they say they finished another, with another=true.", said.join("; ")));
    }
    if arg::flag(args, "dry_run", false)? {
        let mut out = format!("Would: {summary}.\n{detail}");
        for p in &problems {
            let _ = writeln!(out, "Before staging: {p}");
        }
        out.push_str("Nothing was staged.");
        return Ok(out);
    }
    if let Some(p) = problems.into_iter().next() {
        return Err(AppError::bad(format!("{p} Nothing was staged.")));
    }
    let payload = json!({
        "project_id": project, "project_name": name, "version": preview["version"], "sets": sets, "seen": before.len(),
        "container_id": place.as_ref().map(|(id, _)| id), "container": place.as_ref().map(|(_, n)| n),
        "already_recorded": credits.iter().map(|c| json!({"card": c.name, "qty": c.qty})).collect::<Vec<_>>(),
    });
    stage(st, user, via, args, Staged { kind: "print_batch", summary, detail, payload }).await
}

/// `already_recorded`: [{card, qty}], copies of the batch they entered by hand already.
fn print_batch_credits(args: &Value) -> AppResult<Vec<crate::print::batch::Credit>> {
    let Some(list) = args.get("already_recorded").filter(|v| !v.is_null()) else { return Ok(Vec::new()) };
    let list = list.as_array().filter(|l| l.len() <= 1000).ok_or_else(|| AppError::bad("already_recorded: a list of {card, qty}"))?;
    list.iter()
        .enumerate()
        .map(|(i, c)| {
            let name = c["card"].as_str().map(str::trim).filter(|n| !n.is_empty() && n.chars().count() <= crate::print::MAX_NAME).ok_or_else(|| AppError::bad(format!("already_recorded[{i}].card: a card's name")))?;
            let qty = c["qty"].as_i64().filter(|q| (1..=10_000).contains(q)).ok_or_else(|| AppError::bad(format!("already_recorded[{i}].qty: a whole number from 1")))?;
            Ok(crate::print::batch::Credit { name: name.to_string(), qty })
        })
        .collect()
}

async fn apply_print_batch(st: &AppState, user: &User, change: &str, p: &Value) -> AppResult<Value> {
    st.limits.collection_writes.check_user(user)?;
    let (receipt, again) = crate::print::batch::record(
        &st.pool,
        &user.id,
        p["project_id"].as_str().unwrap_or_default(),
        change,
        p["sets"].as_i64().unwrap_or(1),
        p["container_id"].as_str(),
        p["version"].as_i64(),
        p["seen"].as_i64().unwrap_or(0),
        &print_batch_credits(p)?,
    )
    .await?;
    let said = if again { "Already done" } else { "Done" };
    Ok(json!({"label": format!("{said}: {}", super::print::batch_words(&receipt)), "link": "/collection", "receipt": receipt["id"]}))
}

/// One row of the caller's collection that a move can take copies from.
#[derive(sqlx::FromRow, Clone)]
struct CopyRow {
    id: String,
    qty: i64,
    scryfall_id: String,
    condition: String,
    finish: String,
    lang: String,
    altered: bool,
    signed: bool,
    misprint: bool,
    proxy: bool,
    set_code: Option<String>,
    collector_number: Option<String>,
    /// The language of the printing it's filed under (not the copy's own, `lang`).
    printing_lang: String,
}

/// The order [`copies_in`] reads a place's rows in, and so the order a move takes them: real
/// copies first, then the biggest row.
fn sort_like_copies_in(rows: &mut [CopyRow]) {
    rows.sort_by(|a, b| a.proxy.cmp(&b.proxy).then(b.qty.cmp(&a.qty)).then(a.id.cmp(&b.id)));
}

impl CopyRow {
    /// The same printing and kind of copy: two such rows in one place are one row.
    fn same_copy(&self, o: &CopyRow) -> bool {
        (&self.scryfall_id, &self.condition, &self.finish, &self.lang, self.altered, self.signed, self.misprint, self.proxy)
            == (&o.scryfall_id, &o.condition, &o.finish, &o.lang, o.altered, o.signed, o.misprint, o.proxy)
    }

    /// "TST #12".
    fn printing(&self) -> String {
        format!("{} #{}", self.set_code.as_deref().unwrap_or("?").to_uppercase(), self.collector_number.as_deref().unwrap_or("?"))
    }

    /// "TST #12, foil, LP, signed, proxy": what tells this row's copies from the card's other copies.
    fn kind(&self) -> String {
        let mut said = self.printing();
        for part in [self.finish.as_str(), self.condition.as_str()] {
            said.push_str(", ");
            said.push_str(part);
        }
        if self.lang != "en" {
            let _ = write!(said, ", {}", self.lang);
        }
        for (so, part) in [(self.altered, "altered"), (self.signed, "signed"), (self.misprint, "misprint"), (self.proxy, "proxy")] {
            if so {
                let _ = write!(said, ", {part}");
            }
        }
        said
    }
}

/// The caller's copies of a card in one container (`LOOSE` for none), real copies first. With
/// `same_name`, a card is every card with its exact name and the same kind (a token is never a
/// playable card's namesake: Tarmogoyf and the Tarmogoyf token stay apart), so a token named like
/// other tokens (Soldier) finds all of theirs. Changes staged before 2026-11-15 carry no `same_name` and still apply to
/// the one card they were staged for ([`same_name`]).
async fn copies_in(conn: &mut sqlx::SqliteConnection, owner: &str, oracle_id: &str, container_id: &str, same_name: bool) -> AppResult<Vec<CopyRow>> {
    Ok(sqlx::query_as(
        "SELECT i.id, i.qty, i.scryfall_id, i.condition, i.finish, i.lang, i.altered, i.signed, i.misprint, i.proxy,
                p.set_code, p.collector_number, p.lang AS printing_lang
         FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id
         WHERE i.owner_id = ?1
           AND (p.oracle_id = ?2 OR (?4 AND p.oracle_id IN (SELECT o.oracle_id FROM cards o JOIN cards n ON n.oracle_id = ?2 WHERE o.name = n.name COLLATE NOCASE AND (IFNULL(o.layout, '') IN ('token', 'double_faced_token', 'emblem')) = (IFNULL(n.layout, '') IN ('token', 'double_faced_token', 'emblem')))))
           AND COALESCE(i.container_id, '') = ?3 AND i.qty > 0
         ORDER BY i.proxy, i.qty DESC, i.id",
    )
    .bind(owner)
    .bind(oracle_id)
    .bind(container_id)
    .bind(same_name)
    .fetch_all(&mut *conn)
    .await?)
}

/// The most moves one `move_cards` call may stage, and the most copies one move may take.
pub const MAX_MOVES: usize = 500;
pub const MAX_MOVE_QTY: i64 = 1_000;

/// Which of a container's copies a move may take: proxies or real copies only, one printing
/// (set, and number), one finish. Left out: any.
#[derive(Default)]
struct MoveFilter {
    proxy: Option<bool>,
    set: Option<String>,
    number: Option<String>,
    finish: Option<String>,
}

impl MoveFilter {
    fn read(m: &Value) -> AppResult<MoveFilter> {
        // Real copies move first; proxy picks only proxies (true) or only real copies (false).
        let proxy = match m.get("proxy") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(b)) => Some(*b),
            Some(_) => return Err(AppError::bad("proxy must be true (only proxies) or false (only real copies)")),
        };
        Ok(MoveFilter { proxy, ..MoveFilter::printing(m, "finish")? })
    }

    /// The printing and the finish alone, the finish given as `finish_arg`: to `edit_copies`,
    /// `finish` and `proxy` are what the copies become.
    fn printing(m: &Value, finish_arg: &str) -> AppResult<MoveFilter> {
        let set = arg::opt_string(m, "set", 10)?;
        let number = arg::opt_string(m, "number", 20)?;
        if number.is_some() && set.is_none() {
            return Err(AppError::bad("number needs its set"));
        }
        let finish = arg::opt_string(m, finish_arg, 10)?;
        if finish.as_deref().is_some_and(|f| !crate::collection::FINISHES.contains(&f)) {
            return Err(AppError::bad(format!("{finish_arg} must be nonfoil, foil or etched")));
        }
        Ok(MoveFilter { proxy: None, set, number, finish })
    }

    fn from_payload(p: &Value) -> MoveFilter {
        let text = |k: &str| p[k].as_str().map(String::from);
        MoveFilter { proxy: p["proxy"].as_bool(), set: text("set"), number: text("number"), finish: text("finish") }
    }

    fn keeps(&self, r: &CopyRow) -> bool {
        self.proxy.is_none_or(|p| p == r.proxy)
            && self.set.as_deref().is_none_or(|s| r.set_code.as_deref().is_some_and(|c| c.eq_ignore_ascii_case(s)))
            && self.number.as_deref().is_none_or(|n| r.collector_number.as_deref().is_some_and(|c| c.eq_ignore_ascii_case(n)))
            && self.finish.as_deref().is_none_or(|f| r.finish == f)
    }

    /// " real copies (CMM #12, foil)": what the filter asks for, after the card's name.
    fn words(&self, qty: i64) -> String {
        let mut out = match (self.proxy, qty) {
            (Some(true), 1) => " proxy".to_string(),
            (Some(true), _) => " proxies".to_string(),
            (Some(false), 1) => " real copy".to_string(),
            (Some(false), _) => " real copies".to_string(),
            (None, _) => String::new(),
        };
        let mut what = Vec::new();
        if let Some(set) = &self.set {
            what.push(match &self.number {
                Some(n) => format!("{} #{n}", set.to_uppercase()),
                None => set.to_uppercase(),
            });
        }
        if let Some(f) = &self.finish {
            what.push(f.clone());
        }
        if !what.is_empty() {
            let _ = write!(out, " ({})", what.join(", "));
        }
        out
    }

    fn payload(&self, into: &mut Value) {
        into["proxy"] = json!(self.proxy);
        for (k, v) in [("set", &self.set), ("number", &self.number), ("finish", &self.finish)] {
            if let Some(v) = v {
                into[k] = json!(v);
            }
        }
    }
}

/// One end of a move: a container by name or path (`from`/`to`), or a deck's swappable spares
/// (`from_deck_spares`/`to_deck_spares`, `decks::spares`): (container id, how to say it, the main
/// deck when it's a deck's spares). A deck that has no spares container yet has none here: going
/// to it, the apply links or makes one ("<deck> swap bag").
async fn move_end(pool: &SqlitePool, tree: &Tree, owner: &str, args: &Value, field: &str, deck_field: &str) -> AppResult<(Option<String>, String, Option<(String, String)>)> {
    match (arg::opt_string(args, field, 300)?, arg::opt_string(args, deck_field, 200)?) {
        (Some(c), None) => {
            let (id, name) = container_in(tree, &c)?;
            Ok((Some(id), name, None))
        }
        (None, Some(d)) => {
            let id = deck_id(pool, owner, &d).await?;
            let mut conn = pool.acquire().await?;
            let (main, deck) = crate::decks::spares::main_deck(&mut conn, owner, &id).await?;
            let linked = crate::decks::spares::linked(&mut conn, owner, &main).await?;
            let said = match &linked {
                Some((_, box_name)) => format!("{deck}'s swappable spares ({box_name}, in its deck box)"),
                None => format!("{deck}'s swappable spares (a new box, {}, linked to the deck)", crate::decks::spares::default_name(&deck)),
            };
            Ok((linked.map(|l| l.0), said, Some((main, deck))))
        }
        (Some(_), Some(_)) => Err(AppError::bad(format!("Give {field} or {deck_field}, not both. Nothing was staged."))),
        (None, None) => Err(AppError::bad(format!("Give {field} (a container by name or path, or \"Loose\") or {deck_field} (a deck's name, for its swappable spares). Nothing was staged."))),
    }
}

/// The fields of one move, every one of which goes inside each move when `moves` is given.
const MOVE_FIELDS: [&str; 12] = ["card", "from", "to", "from_deck_spares", "to_deck_spares", "qty", "set", "number", "finish", "proxy", "swaps_for", "bracket"];

/// `move_cards`: copies of a card from one container to another, or up to [`MAX_MOVES`] such moves
/// at once (`moves`), staged as one change and applied in one transaction: all of them or none.
pub async fn move_cards(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let batch = match args.get("moves") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => {
            // Every field of one move belongs inside each move: one given beside `moves` would
            // otherwise be ignored without a word.
            if MOVE_FIELDS.iter().any(|k| args.get(*k).is_some_and(|c| !c.is_null())) {
                return Err(AppError::bad(
                    "Give either one move (card, from, to) or moves, not both: qty, set, number, finish, proxy, swaps_for and bracket go inside each move. Nothing was staged.",
                ));
            }
            if a.is_empty() || a.len() > MAX_MOVES {
                return Err(AppError::bad(format!("moves holds 1 to {MAX_MOVES} moves. Nothing was staged.")));
            }
            Some(a.iter().collect::<Vec<_>>())
        }
        Some(_) => return Err(AppError::bad("moves must be a list of moves, each with card, from, to and qty")),
    };
    let entries: Vec<&Value> = batch.clone().unwrap_or_else(|| vec![args]);
    let at = |n: usize| if batch.is_some() { format!("Move {}: ", n + 1) } else { String::new() };
    let mut names = Vec::new();
    for (n, m) in entries.iter().enumerate() {
        if !m.is_object() {
            return Err(AppError::bad(format!("{}each move is an object with card, from, to and qty", at(n))));
        }
        names.push(arg::text(m, "card").map_err(|e| AppError::bad(format!("{}{e}", at(n))))?.to_string());
    }
    names.sort();
    names.dedup();
    let known = known_cards(pool, &names).await?;
    let tree = Tree::load(&mut *pool.acquire().await?, &user.id).await?;
    // Each place's copies of each card as the moves before this one leave them, taken in the
    // order the apply takes them (`apply_move`), so a later move can take what an earlier one
    // brought and never what an earlier one took. A deck's spares not made yet are "spares:<deck>".
    let mut held: HashMap<(String, String), Vec<CopyRow>> = HashMap::new();
    let mut moves = Vec::new();
    let mut lines = Vec::new();
    for (n, m) in entries.iter().enumerate() {
        let fail = |msg: String| AppError::bad(format!("{}{msg}", at(n)));
        let (oracle_id, name) = known[arg::text(m, "card")?].clone();
        let qty = m.get("qty").and_then(Value::as_i64).unwrap_or(1);
        if !(1..=MAX_MOVE_QTY).contains(&qty) {
            return Err(fail(format!("qty must be from 1 to {MAX_MOVE_QTY}")));
        }
        let (from_id, from_said, from_deck) = move_end(pool, &tree, &user.id, m, "from", "from_deck_spares").await.map_err(|e| fail(e.to_string()))?;
        let Some(from_id) = from_id else {
            let deck = from_deck.map(|d| d.1).unwrap_or_default();
            return Err(fail(format!("{deck} has no swappable spares yet. Nothing was staged.")));
        };
        let (to_id, to_said, to_deck) = move_end(pool, &tree, &user.id, m, "to", "to_deck_spares").await.map_err(|e| fail(e.to_string()))?;
        if to_id.as_deref() == Some(from_id.as_str()) {
            return Err(fail("from and to are the same place".into()));
        }
        // What the spare swaps for, kept with the deck's spares (only when moving into them).
        let swaps_for = match arg::opt_string(m, "swaps_for", 200)? {
            Some(out) => {
                let k = known_cards(pool, std::slice::from_ref(&out)).await?;
                Some(k[&out].1.clone())
            }
            None => None,
        };
        let bracket = match m.get("bracket") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_i64().filter(|b| (1..=5).contains(b)).ok_or_else(|| fail("bracket must be a Commander bracket from 1 to 5".into()))?),
        };
        if (swaps_for.is_some() || bracket.is_some()) && to_deck.is_none() {
            return Err(fail("swaps_for and bracket go with to_deck_spares: they say what a deck's swappable spare comes in for. Nothing was staged.".into()));
        }
        let filter = MoveFilter::read(m).map_err(|e| fail(e.to_string()))?;
        let from_key = (from_id.clone(), oracle_id.clone());
        if !held.contains_key(&from_key) {
            let rows = copies_in(&mut *pool.acquire().await?, &user.id, &oracle_id, &from_id, true).await?;
            held.insert(from_key.clone(), rows);
        }
        let rows = held.get_mut(&from_key).expect("loaded above");
        let have: i64 = rows.iter().filter(|r| filter.keeps(r)).map(|c| c.qty).sum();
        if have < qty {
            let there = if rows.is_empty() { String::new() } else { format!(" It holds: {}.", rows.iter().map(|r| format!("{} × {}", r.qty, r.kind())).collect::<Vec<_>>().join("; ")) };
            let like = if filter.proxy.is_some() || filter.set.is_some() || filter.finish.is_some() { " like that" } else { "" };
            return Err(fail(format!("{from_said} holds {have} {name}{like}, not {qty}.{there} Nothing was staged.")));
        }
        // Take them as the apply will: the rows in order, whole rows first.
        let mut left = qty;
        let mut taken = Vec::new();
        for r in rows.iter_mut().filter(|r| filter.keeps(r)) {
            if left == 0 {
                break;
            }
            let take = left.min(r.qty);
            left -= take;
            r.qty -= take;
            taken.push(CopyRow { qty: take, ..r.clone() });
        }
        rows.retain(|r| r.qty > 0);
        sort_like_copies_in(rows);
        let to_key = (to_id.clone().unwrap_or_else(|| format!("spares:{}", to_deck.as_ref().map(|d| d.0.as_str()).unwrap_or_default())), oracle_id.clone());
        if !held.contains_key(&to_key) {
            let rows = match &to_id {
                Some(id) => copies_in(&mut *pool.acquire().await?, &user.id, &oracle_id, id, true).await?,
                None => Vec::new(),
            };
            held.insert(to_key.clone(), rows);
        }
        let there = held.get_mut(&to_key).expect("loaded above");
        // Copies that arrive merge into an identical row there, as `apply_op` merges them.
        for t in taken {
            match there.iter_mut().find(|r| r.same_copy(&t)) {
                Some(r) => r.qty += t.qty,
                None => there.push(t),
            }
        }
        sort_like_copies_in(there);
        let swap_said = match (&swaps_for, bracket) {
            (Some(out), Some(b)) => format!(", to come in for {out} at Bracket {b}"),
            (Some(out), None) => format!(", to come in for {out}"),
            (None, Some(b)) => format!(", for Bracket {b}"),
            (None, None) => String::new(),
        };
        lines.push(format!("{qty} {name}{} from {from_said} to {to_said}{swap_said}", filter.words(qty)));
        let mut one = json!({"oracle_id": oracle_id, "name": name, "qty": qty, "from_id": from_id, "from": from_said, "to_id": to_id, "to": to_said,
            "from_deck_spares": from_deck.as_ref().map(|d| &d.0), "to_deck_spares": to_deck.as_ref().map(|d| &d.0), "deck": to_deck.as_ref().map(|d| &d.1), "swaps_for": swaps_for, "bracket": bracket});
        filter.payload(&mut one);
        moves.push(one);
    }
    let (summary, detail, payload) = match batch {
        None => {
            let mut one = moves.pop().unwrap_or_default();
            one["same_name"] = json!(true);
            (format!("Move {}", lines[0]), String::new(), one)
        }
        Some(_) => {
            let copies: i64 = moves.iter().filter_map(|m| m["qty"].as_i64()).sum();
            let shown: Vec<String> = lines.iter().take(60).map(|l| format!("- {l}")).collect();
            let more = if lines.len() > shown.len() { format!("\n- and {} more", lines.len() - shown.len()) } else { String::new() };
            (
                format!("Move {copies} cards in {} moves", moves.len()),
                format!("All of them or none, in one step:\n{}{more}", shown.join("\n")),
                json!({"same_name": true, "moves": moves}),
            )
        }
    };
    stage(st, user, via, args, Staged { kind: "move_cards", summary, detail, payload }).await
}

/// Carry out one staged move inside the apply's transaction: take `qty` copies from `from_id`
/// (real ones first, as staged) and file them in `to_id`. Too few copies left is a Conflict, and
/// the transaction (every move of the change) is dropped.
async fn apply_move(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    owner: &str,
    m: &Value,
    same: bool,
    n: &mut usize,
    change: &str,
) -> AppResult<()> {
    use crate::collection::{Op, OpKind, apply_op};
    let op = |n: usize, op: OpKind| Op { op_id: format!("{DEVICE}-{change}-{n}"), device_id: Some(DEVICE.into()), op };
    let oracle_id = m["oracle_id"].as_str().unwrap_or_default();
    // Into a deck's swappable spares: its container as it is now, linked or made.
    let to_deck = m["to_deck_spares"].as_str();
    let to: String = match to_deck {
        Some(deck) => {
            let (main, name) = crate::decks::spares::main_deck(tx, owner, deck).await?;
            crate::decks::spares::ensure(tx, owner, &main, &name).await?.0
        }
        None => m["to_id"].as_str().unwrap_or_default().to_string(),
    };
    let to = to.as_str();
    // Out of a deck's spares: still that deck's, and still the container staged.
    if let Some(deck) = m["from_deck_spares"].as_str() {
        let (main, name) = crate::decks::spares::main_deck(tx, owner, deck).await?;
        let now = crate::decks::spares::linked(tx, owner, &main).await?.map(|l| l.0);
        if now.as_deref() != m["from_id"].as_str() {
            return Err(AppError::Conflict(format!("{name}'s swappable spares are kept somewhere else now, so nothing was moved.")));
        }
    }
    if to == m["from_id"].as_str().unwrap_or_default() {
        return Err(AppError::Conflict("Those copies are already there.".into()));
    }
    let mut left = m["qty"].as_i64().unwrap_or(1);
    let filter = MoveFilter::from_payload(m);
    let mut rows = copies_in(tx, owner, oracle_id, m["from_id"].as_str().unwrap_or_default(), same).await?;
    rows.retain(|r| filter.keeps(r));
    if rows.iter().map(|r| r.qty).sum::<i64>() < left {
        return Err(AppError::Conflict(format!("{} no longer holds {left} {}. Nothing was moved.", m["from"].as_str().unwrap_or("That place"), m["name"].as_str().unwrap_or("copies"))));
    }
    for r in rows {
        if left == 0 {
            break;
        }
        let take = left.min(r.qty);
        left -= take;
        // Part of a row splits off as the same copies: their currency, note and date added go along.
        let update = OpKind::Update {
            item_id: r.id.clone(),
            condition: None,
            finish: None,
            lang: None,
            container_id: Some(stored(to)),
            purchase_price: None,
            note: None,
            proxy: None,
            altered: None,
            signed: None,
            scryfall_id: None,
            split: (take < r.qty).then_some(take),
            for_ops: vec![],
        };
        apply_op(tx, owner, &op(*n, update)).await?;
        *n += 1;
    }
    if let Some(deck) = to_deck.filter(|_| !m["swaps_for"].is_null() || !m["bracket"].is_null()) {
        let (main, _) = crate::decks::spares::main_deck(tx, owner, deck).await?;
        crate::decks::spares::set_swap(tx, owner, &main, oracle_id, m["swaps_for"].as_str(), m["bracket"].as_i64(), None).await?;
    }
    Ok(())
}

/// Card conditions, as the collection page names them.
const CONDITIONS: [(&str, &str); 5] =
    [("NM", "near mint"), ("LP", "lightly played"), ("MP", "moderately played"), ("HP", "heavily played"), ("DMG", "damaged")];

/// Rows in a container (of one card, or all of them) not yet in a condition: (id, name, qty).
/// Whether a staged collection change reads every card with its card's name: true for changes
/// staged since 2026-11-15, which say so, and false for older ones, staged for one card.
fn same_name(p: &Value) -> bool {
    p["same_name"].as_bool().unwrap_or(false)
}

async fn rows_to_grade(conn: &mut sqlx::SqliteConnection, owner: &str, container_id: &str, oracle_id: Option<&str>, condition: &str, same_name: bool) -> AppResult<Vec<(String, String, i64)>> {
    Ok(sqlx::query_as(
        "SELECT i.id, p.name, i.qty FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id
         WHERE i.owner_id = ?1 AND COALESCE(i.container_id, '') = ?2
           AND (?3 IS NULL OR p.oracle_id = ?3 OR (?5 AND p.oracle_id IN (SELECT o.oracle_id FROM cards o JOIN cards n ON n.oracle_id = ?3 WHERE o.name = n.name COLLATE NOCASE AND (IFNULL(o.layout, '') IN ('token', 'double_faced_token', 'emblem')) = (IFNULL(n.layout, '') IN ('token', 'double_faced_token', 'emblem')))))
           AND i.condition != ?4 AND i.qty > 0
         ORDER BY p.name, i.id",
    )
    .bind(owner)
    .bind(container_id)
    .bind(oracle_id)
    .bind(condition)
    .bind(same_name)
    .fetch_all(&mut *conn)
    .await?)
}

pub async fn set_condition(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let condition = arg::text(args, "condition")?.to_uppercase();
    let Some((_, said)) = CONDITIONS.iter().find(|(c, _)| *c == condition) else {
        return Err(AppError::bad("condition must be NM, LP, MP, HP or DMG"));
    };
    let place = container(pool, &user.id, arg::text(args, "container")?).await?;
    let card = match arg::opt_string(args, "card", 200)? {
        Some(wanted) => Some(known_cards(pool, std::slice::from_ref(&wanted)).await?[&wanted].clone()),
        None => None,
    };
    let rows = rows_to_grade(&mut *pool.acquire().await?, &user.id, &place.0, card.as_ref().map(|(o, _)| o.as_str()), &condition, true).await?;
    if rows.is_empty() {
        return Err(AppError::bad(format!(
            "{} holds no {} that isn't already {said}. Nothing was staged.",
            place.1,
            card.as_ref().map(|(_, n)| n.as_str()).unwrap_or("cards")
        )));
    }
    let mut counts: Vec<(String, i64)> = Vec::new();
    for (_, name, qty) in &rows {
        match counts.last_mut() {
            Some((n, q)) if n == name => *q += qty,
            _ => counts.push((name.clone(), *qty)),
        }
    }
    let total: i64 = counts.iter().map(|(_, q)| q).sum();
    let summary = match &card {
        Some((_, name)) => format!("Mark {total} {name} in {} {said}", place.1),
        None => format!("Mark {total} cards in {} {said}", place.1),
    };
    let detail = counts.iter().map(|(n, q)| format!("{q} {n}")).collect::<Vec<_>>().join(", ");
    let payload = json!({
        "condition": condition, "container_id": place.0, "container": place.1,
        "oracle_id": card.as_ref().map(|(o, _)| o), "same_name": true, "name": card.as_ref().map(|(_, n)| n),
    });
    stage(st, user, via, args, Staged { kind: "set_condition", summary, detail, payload }).await
}

async fn apply_collection(st: &AppState, user: &User, kind: &str, id: &str, p: &Value) -> AppResult<Value> {
    use crate::collection::{CopyKind, Op, OpKind, apply_op};
    let op = |n: usize, op: OpKind| Op { op_id: format!("{DEVICE}-{id}-{n}"), device_id: Some(DEVICE.into()), op };
    let mut tx = st.pool.begin().await?;
    if !first_apply(&mut tx, &user.id, id, kind).await? {
        return Ok(json!({"label": "Already done", "link": "/collection"}));
    }
    if kind == "add_to_collection" {
        let copy = CopyKind { condition: "NM".into(), finish: p["finish"].as_str().unwrap_or("nonfoil").into(), lang: "en".into(), proxy: p["proxy"].as_bool().unwrap_or(false), ..Default::default() };
        let add = OpKind::Add {
            scryfall_id: p["scryfall_id"].as_str().unwrap_or_default().into(),
            qty: p["qty"].as_i64().unwrap_or(1),
            copy,
            container_id: p["container_id"].as_str().map(String::from),
            purchase_price: None,
            purchase_currency: None,
        };
        apply_op(&mut tx, &user.id, &op(0, add)).await?;
    } else if kind == "set_condition" {
        // The rows at apply time: copies added to the box since staging are graded too.
        let condition = p["condition"].as_str().unwrap_or("NM");
        let rows = rows_to_grade(&mut tx, &user.id, p["container_id"].as_str().unwrap_or_default(), p["oracle_id"].as_str(), condition, same_name(p)).await?;
        for (n, (item_id, _, _)) in rows.into_iter().enumerate() {
            let update = OpKind::Update {
                item_id,
                condition: Some(condition.into()),
                finish: None,
                lang: None,
                container_id: None,
                purchase_price: None,
                note: None,
                proxy: None,
                altered: None,
                signed: None,
                scryfall_id: None,
                split: None,
                for_ops: vec![],
            };
            apply_op(&mut tx, &user.id, &op(n, update)).await?;
        }
        tx.commit().await?;
        let said = CONDITIONS.iter().find(|(c, _)| *c == condition).map(|(_, s)| *s).unwrap_or(condition);
        let what = p["name"].as_str().unwrap_or("Cards");
        return Ok(json!({"label": format!("Done: {what} in {} now {said}", p["container"].as_str().unwrap_or("the box")), "link": "/collection"}));
    } else if let Some(moves) = p["moves"].as_array() {
        let mut n = 0;
        for m in moves {
            apply_move(&mut tx, &user.id, m, same_name(p), &mut n, id).await?;
        }
        tx.commit().await?;
        let copies: i64 = moves.iter().filter_map(|m| m["qty"].as_i64()).sum();
        return Ok(json!({"label": format!("Done: moved {copies} cards in {} moves", moves.len()), "link": "/collection"}));
    } else {
        let mut n = 0;
        apply_move(&mut tx, &user.id, p, same_name(p), &mut n, id).await?;
    }
    tx.commit().await?;
    let label = match p["container"].as_str().or(p["to"].as_str()) {
        Some(place) => format!("Done: {} now in {place}", p["name"].as_str().unwrap_or("cards")),
        None => format!("Done: {} added", p["name"].as_str().unwrap_or("cards")),
    };
    Ok(json!({"label": label, "link": "/collection"}))
}

/// Runs the swap-in against the plan, box and deck as they are now; it plans from state, so a
/// change applied twice (or after the person did it on the web) finds nothing left to do.
async fn apply_swap_in(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    st.limits.deck_writes.check_user(user)?;
    let key = p["deck_key"].as_str().unwrap_or_default();
    let done = crate::plan::swap_in::run(&st.pool, &user.id, key, false).await?;
    let label = if done.done {
        format!("{} already held its after-prints list", done.plan_name)
    } else {
        format!("Prints swapped into {}: {} proxies added, {} cards moved", done.plan_name, done.proxies_added, done.moved)
    };
    Ok(json!({"label": label, "link": crate::plan::page_link(&key)}))
}

// ── applying and discarding ─────────────────────────────────────────────────

/// One apply at a time on this server, so two taps (or a tap and `apply_change`) can't both run a
/// change that isn't idempotent on its own (a deck edit).
// ── shopping settings (docs/shopping-design.md) ─────────────────────────────

/// A store of theirs by key or name (case-insensitive), not retired.
pub(super) async fn their_store(pool: &SqlitePool, owner: &str, wanted: &str) -> AppResult<(String, String)> {
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT key, name FROM plan_stores WHERE owner_id = ? AND retired_at IS NULL AND kind != 'printer' ORDER BY sort, key")
        .bind(owner)
        .fetch_all(pool)
        .await?;
    let w = wanted.trim().to_lowercase();
    rows.iter()
        .find(|(k, n)| k.to_lowercase() == w || n.to_lowercase() == w)
        .or_else(|| {
            let hits: Vec<&(String, String)> = rows.iter().filter(|(_, n)| n.to_lowercase().contains(&w)).collect();
            (hits.len() == 1).then(|| hits[0])
        })
        .cloned()
        .ok_or_else(|| {
            let names: Vec<String> = rows.iter().map(|(k, n)| format!("{n} ({k})")).collect();
            AppError::bad(format!("No store \"{wanted}\" in their plan. Their stores: {}.", if names.is_empty() { "none".into() } else { names.join(", ") }))
        })
}


/// The parts of a buy-rule change Claude named, checked for type. Only these are applied, over
/// whatever rule is in force when the person applies it, so a staged change never reverts an edit
/// made in between.
fn rules_changes(args: &Value) -> AppResult<Value> {
    let mut out = serde_json::Map::new();
    for key in ["max_usd", "always_ok_usd", "sealed_max_usd"] {
        if let Some(v) = arg::opt_number(args, key)? {
            out.insert(key.into(), json!(v));
        }
    }
    if let Some(t) = args.get("tiers").filter(|t| !t.is_null()) {
        let tiers: Vec<crate::plan::shopping::Tier> =
            serde_json::from_value(t.clone()).map_err(|_| AppError::bad("tiers must be a list of {market_under: number or null, max_multiple: number}"))?;
        out.insert("tiers".into(), json!(tiers.iter().map(|t| json!({"market_under": t.market_under, "max_multiple": t.max_multiple})).collect::<Vec<_>>()));
    }
    if out.is_empty() {
        return Err(AppError::bad("Name at least one of max_usd, always_ok_usd, tiers or sealed_max_usd. Nothing was staged."));
    }
    Ok(Value::Object(out))
}

/// The rule in force today with the named parts replaced, and what's wrong with it.
async fn rules_with(st: &AppState, user: &User, changes: &Value) -> AppResult<(crate::plan::shopping::LocalBuy, Option<f64>, Vec<String>)> {
    use crate::plan::shopping::{LocalBuy, problems};
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let bundle = crate::plan::bundle::load_bundle(&st.pool, &user.id).await?;
    let empty = vec![];
    let sets = bundle["settings"].as_array().unwrap_or(&empty);
    let set = crate::plan::trip::rules_at(sets, &today);
    let current = crate::plan::trip::local_buy_rule(set).rule.unwrap_or(crate::plan::trip::LocalBuyRule { max_usd: None, always_ok_usd: None, tiers: vec![] });
    let mut lb = LocalBuy::from_rule(&current);
    let mut sealed = set.and_then(|s| s["rules"]["sealed_max_usd"].as_f64());
    if let Some(v) = changes.get("max_usd") {
        lb.max_usd = v.as_f64();
    }
    if let Some(v) = changes.get("always_ok_usd") {
        lb.always_ok_usd = v.as_f64();
    }
    if let Some(v) = changes.get("tiers") {
        lb.tiers = serde_json::from_value(v.clone()).map_err(anyhow::Error::from)?;
    }
    if let Some(v) = changes.get("sealed_max_usd") {
        sealed = v.as_f64();
    }
    let found = problems(&lb, sealed);
    Ok((lb, sealed, found))
}

/// `set_shopping_rules`: a new buy rule and sealed cap, as a rule set from the day they apply it.
/// Only the parts named change, over the rule in force when it's applied.
pub async fn set_shopping_rules(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let changes = rules_changes(args)?;
    let (lb, sealed, found) = rules_with(st, user, &changes).await?;
    if !found.is_empty() {
        return Err(AppError::bad(format!("{} Nothing was staged.", found.join(" "))));
    }
    let note = arg::opt_string(args, "note", 500)?;
    let text = crate::plan::trip::rule_text(&lb.rule());
    let summary = "Change the buy rule".to_string();
    let detail = format!(
        "{text} Sealed precons: {}. Applies from the day it's applied; older checks keep their own day's rules. Only the parts named change; the rest stay as they are then.",
        sealed.map_or_else(|| "no limit".to_string(), |v| format!("at most ${v:.2} a deck before tax"))
    );
    let payload = json!({"changes": changes, "note": note});
    stage(st, user, via, args, Staged { kind: "set_shopping_rules", summary, detail, payload }).await
}

async fn apply_shopping_rules(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let (lb, sealed, found) = rules_with(st, user, &p["changes"]).await?;
    if !found.is_empty() {
        return Err(AppError::Conflict(format!("With the rule in force now, this change doesn't make sense: {}", found.join(" "))));
    }
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let saved = crate::plan::shopping::save_rules(&st.pool, &user.id, &today, &lb, sealed, p["note"].as_str()).await?;
    Ok(json!({"label": format!("New rule set from {today}."), "effective_from": saved["effective_from"]}))
}

/// The parts of a store setting Claude named, checked for type; only these are applied.
fn pref_changes(args: &Value) -> AppResult<Value> {
    use crate::plan::shopping::PREFERENCES;
    let mut out = serde_json::Map::new();
    if let Some(v) = args.get("preference").filter(|v| !v.is_null()) {
        let v = v.as_str().filter(|v| PREFERENCES.contains(v)).ok_or_else(|| AppError::bad("preference must be favorite, ok, maybe or never"))?;
        out.insert("preference".into(), json!(v));
    }
    match args.get("hassle") {
        None => {}
        Some(Value::Null) => {
            out.insert("hassle".into(), Value::Null);
        }
        Some(v) => {
            out.insert("hassle".into(), json!(v.as_i64().ok_or_else(|| AppError::bad("hassle must be a whole number from 1 (easiest to get to)"))?));
        }
    }
    if let Some(v) = arg::opt_number(args, "premium_usd")? {
        out.insert("premium_usd".into(), json!(v.filter(|x| *x > 0.0)));
    }
    if args.get("note").is_some() {
        out.insert("note".into(), json!(arg::opt_string(args, "note", 500)?));
    }
    if out.is_empty() {
        return Err(AppError::bad("Name at least one of preference, hassle, premium_usd or note. Nothing was staged."));
    }
    Ok(Value::Object(out))
}

/// The store's setting now with the named parts replaced.
async fn pref_with(pool: &SqlitePool, owner: &str, key: &str, changes: &Value) -> AppResult<crate::plan::shopping::Pref> {
    let mut p = crate::plan::shopping::get_pref(pool, owner, key).await?;
    if p.preference == "default" {
        p.preference = "favorite".into();
    }
    if let Some(v) = changes.get("preference").and_then(Value::as_str) {
        p.preference = v.into();
    }
    if let Some(v) = changes.get("hassle") {
        p.hassle = v.as_i64();
    }
    if let Some(v) = changes.get("premium_usd") {
        p.premium_usd = v.as_f64();
    }
    if let Some(v) = changes.get("note") {
        p.note = v.as_str().map(String::from);
    }
    p.check()?;
    Ok(p)
}

/// `set_store_preference`: one store's level, place in their order and premium. Only the parts
/// named change, over the setting as it is when they apply it.
pub async fn set_store_preference(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let (key, name) = their_store(&st.pool, &user.id, arg::text(args, "store")?).await?;
    let changes = pref_changes(args)?;
    let p = pref_with(&st.pool, &user.id, &key, &changes).await?;
    let level = crate::plan::trip::preference_text(&p.preference);
    let summary = format!("{name}: {level}");
    let mut parts = vec![format!("{name} ({key}): {level}")];
    if let Some(h) = p.hassle {
        parts.push(format!("place {h} in their order of how easy stores are to get to"));
    }
    if let Some(v) = p.premium_usd {
        parts.push(format!("up to ${v:.2} more a card here"));
    }
    if let Some(n) = &p.note {
        parts.push(format!("note: {n}"));
    }
    let payload = json!({"store": key, "changes": changes});
    stage(st, user, via, args, Staged { kind: "set_store_preference", summary, detail: parts.join("; ") + ".", payload }).await
}

async fn apply_store_preference(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let key = p["store"].as_str().unwrap_or_default();
    // Check the store is still one of theirs before writing anything (an import may have retired it).
    let active: Option<String> = sqlx::query_scalar("SELECT key FROM plan_stores WHERE owner_id = ? AND key = ? AND retired_at IS NULL AND kind != 'printer'")
        .bind(&user.id)
        .bind(key)
        .fetch_optional(&st.pool)
        .await?;
    if active.is_none() {
        return Err(AppError::Conflict(format!("{key} is no longer one of their stores.")));
    }
    let pref = pref_with(&st.pool, &user.id, key, &p["changes"]).await?;
    crate::plan::shopping::set_pref(&st.pool, &user.id, key, &pref).await?;
    if let Some(place) = p["changes"].get("hassle").and_then(Value::as_i64) {
        crate::plan::shopping::place_store(&st.pool, &user.id, key, place).await?;
    }
    Ok(json!({"label": format!("Saved your setting for {key}.")}))
}

/// `check_stores`: read their stores' stock (`plan/stock.rs`) when they apply it, for the cards
/// named (default: every card the trip plans for).
pub async fn check_stores(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    use crate::plan::stock;
    let cards = arg::names(args, "cards", stock::MAX_CARDS)?;
    let mut stores: Vec<(String, String)> = Vec::new();
    if let Some(v) = args.get("stores").filter(|v| !v.is_null()) {
        let list = v.as_array().ok_or_else(|| AppError::bad("stores must be a list of store keys or names"))?;
        for x in list {
            let found = their_store(&st.pool, &user.id, x.as_str().ok_or_else(|| AppError::bad("stores must be a list of store keys or names"))?).await?;
            if !stores.contains(&found) {
                stores.push(found);
            }
        }
    }
    let refresh_catalog = args.get("refresh_catalog").and_then(Value::as_bool).unwrap_or(false);
    let yestcg = args.get("yestcg").and_then(Value::as_bool).unwrap_or(false);
    // Say now which stores Yama can't read, so Claude doesn't stage a check that reads nothing.
    let checkable = stock::checkable(&st.pool, &user.id).await?;
    let readable = |key: &str| checkable.iter().any(|c| c.0 == key && (c.2.is_some() || (yestcg && c.3.is_some())));
    let named: Vec<&(String, String)> = stores.iter().collect();
    // With no stores named, at least one store they'll go to must be readable.
    if named.is_empty() && !checkable.iter().any(|c| c.4 != "never" && readable(&c.0)) {
        return Err(AppError::bad(format!(
            "Yama can't read any of their stores' stock{}. It reads the store websites on its own short list and TCGplayer Pro storefronts. Nothing was staged.",
            if yestcg { "" } else { " (try yestcg: true)" }
        )));
    }
    if let Some((_, name)) = named.iter().find(|(k, _)| !readable(k)) {
        return Err(AppError::bad(format!(
            "Yama can't read {name}'s stock{}. It reads the store websites on its own short list and TCGplayer Pro storefronts; YesTCG covers some others. Nothing was staged.",
            if yestcg { "" } else { " (try yestcg: true)" }
        )));
    }
    // Something must actually be read: a whole catalog, or a card search with cards to look for
    // (the trip's when none are named).
    let cards_now = if cards.is_empty() && refresh_catalog { Vec::new() } else if cards.is_empty() { stock::trip_cards(&crate::plan::bundle::load_bundle(&st.pool, &user.id).await?) } else { cards.clone() };
    let target = |c: &(String, String, Option<(stock::Kind, String)>, Option<String>, String)| {
        matches!(c.2, Some((stock::Kind::Pro, _))) || (refresh_catalog && matches!(c.2, Some((stock::Kind::Shopify, _)))) || (!cards_now.is_empty() && (c.2.is_some() || (yestcg && c.3.is_some())))
    };
    let any = checkable.iter().any(|c| if named.is_empty() { c.4 != "never" && target(c) } else { named.iter().any(|(k, _)| *k == c.0) && target(c) });
    if !any {
        return Err(AppError::bad("Nothing to read: there are no cards to look for (the trip has none and none were named), and none of those stores has a whole catalog Yama can read. Nothing was staged."));
    }
    let which = if named.is_empty() { "every store they'll go to that Yama can read".to_string() } else { named.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(", ") };
    let what = if cards.is_empty() { "every card the trip plans for".to_string() } else if cards.len() == 1 { cards[0].clone() } else { format!("{} cards", cards.len()) };
    let summary = format!("Check stock: {which}");
    let detail = format!(
        "Reads {which} for {what}{} when applied, in the background, as dated snapshots. The trip then uses the newest answer for each card. At most {} store reads a day.",
        if yestcg { ", also through YesTCG's search" } else { "" },
        stock::DAILY_SNAPSHOTS
    );
    let detail = if refresh_catalog { format!("{detail} Rebuilds complete public Shopify catalogs; other stores use their normal stock checks. No cart or purchase changes.") } else { detail };
    let payload = json!({"stores": (!stores.is_empty()).then(|| stores.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>()), "cards": (refresh_catalog || !cards.is_empty()).then_some(&cards), "yestcg": yestcg, "refresh_catalog":refresh_catalog});
    stage(st, user, via, args, Staged { kind: "check_stores", summary, detail, payload }).await
}

async fn apply_check_stores(st: &AppState, user: &User, change: &str, p: &Value) -> AppResult<Value> {
    let body = crate::plan::stock::CheckBody {
        stores: p["stores"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()),
        cards: p["cards"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()),
        yestcg: p["yestcg"] == true,
        refresh_catalog: p["refresh_catalog"] == true,
    };
    // The snapshots carry the change's id, so applying it again (after a crash between the two
    // writes) reads nothing.
    let started = crate::plan::stock::start(st, &user.id, &body, "assistant", Some(change)).await?;
    let n = started["snapshots"].as_array().map_or(0, Vec::len);
    if n == 0 {
        return Err(AppError::Conflict("None of those stores can be read now.".into()));
    }
    Ok(json!({"label": format!("Reading {n} {} now; the Trip page shows each when it's done.", if n == 1 { "store" } else { "stores" }), "snapshots": started["snapshots"]}))
}

/// `add_wish`: a card or sealed product on their shopping list (`plan/wants.rs`), when they apply it.
pub async fn add_wish(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let mut w = crate::plan::wants::NewWant {
        kind: arg::opt_string(args, "kind", 10)?,
        name: arg::text(args, "name")?.to_string(),
        qty: match args.get("qty").filter(|v| !v.is_null()) {
            None => None,
            Some(v) => Some(v.as_i64().ok_or_else(|| AppError::bad("qty must be a whole number from 1 to 99"))?),
        },
        priority: arg::opt_string(args, "priority", 10)?,
        deck_id: None,
        deck_name: None,
        why: arg::opt_string(args, "why", 500)?,
    };
    // A deck by name: one of their Yama decks when it matches, else a label (a deck not in Yama yet).
    if let Some(d) = arg::opt_string(args, "deck", 200)? {
        let by_id: Option<String> = sqlx::query_scalar("SELECT id FROM decks WHERE owner_id = ? AND archived = 0 AND id = ?").bind(&user.id).bind(&d).fetch_optional(&st.pool).await?;
        // Two decks with the name is refused (with their ids), so the wish never lands on the wrong one.
        let found = match by_id {
            Some(id) => Some(id),
            None => crate::decks::find_by_name(&st.pool, &user.id, &d).await.map_err(|e| match e {
                AppError::Conflict(m) => AppError::bad(format!("{m} Or give the deck's id. Nothing was staged.")),
                other => other,
            })?.map(|(id, _)| id),
        };
        match found {
            Some(id) => w.deck_id = Some(id),
            None => w.deck_name = Some(d),
        }
    }
    let (kind, name, qty, priority, _, deck_name, why) = crate::plan::wants::check(&st.pool, &user.id, &w).await?;
    let summary = format!("Add {}{name} to their shopping list", if qty > 1 { format!("{qty}× ") } else { String::new() });
    let mut parts = vec![if kind == "sealed" { "A sealed product".to_string() } else { "A card".to_string() }];
    parts.push(if priority == "need" { "to buy (it can decide which stores they visit)".into() } else { "only along the way, from a store already on the trip".into() });
    if let Some(d) = &deck_name {
        parts.push(format!("for {d}{}", if w.deck_id.is_none() { " (not a Yama deck; kept as a label)" } else { "" }));
    }
    if let Some(y) = &why {
        parts.push(format!("why: {y}"));
    }
    let payload = json!({"kind": kind, "name": name, "qty": qty, "priority": priority, "deck_id": w.deck_id, "deck_name": w.deck_name, "why": why});
    stage(st, user, via, args, Staged { kind: "add_wish", summary, detail: parts.join(", ") + ".", payload }).await
}

async fn apply_add_wish(st: &AppState, user: &User, change: &str, p: &Value) -> AppResult<Value> {
    let text = |k: &str| p[k].as_str().map(String::from);
    let w = crate::plan::wants::NewWant {
        kind: text("kind"),
        name: text("name").unwrap_or_default(),
        qty: p["qty"].as_i64(),
        priority: text("priority"),
        deck_id: text("deck_id"),
        deck_name: text("deck_name"),
        why: text("why"),
    };
    // The want takes the change's id, so applying it again (after a crash between the two writes)
    // adds nothing.
    let saved = crate::plan::wants::add(&st.pool, &user.id, &w, "assistant", Some(change)).await.map_err(|e| match e {
        AppError::NotFound(_) => AppError::Conflict("That deck is gone.".into()),
        other => other,
    })?;
    Ok(json!({"label": format!("Added {} to your shopping list.", saved["name"].as_str().unwrap_or_default()), "id": saved["id"]}))
}

// ── what the app does that had no tool (2026-11-11) ─────────────────────────

/// Why a container can't be the box for a deck's own cards, if it can't: another live deck's
/// cards are in it, or a live deck's swappable spares (as the deck's settings page refuses).
async fn box_taken(conn: &mut sqlx::SqliteConnection, owner: &str, deck: &str, container_id: &str) -> AppResult<Option<String>> {
    let holder: Option<(String, bool)> = sqlx::query_as(
        "SELECT name, spares_container_id IS ?3 FROM decks
         WHERE owner_id = ?1 AND archived = 0 AND ((container_id = ?3 AND id != ?2) OR spares_container_id = ?3)
         ORDER BY spares_container_id IS ?3, name LIMIT 1",
    )
    .bind(owner)
    .bind(deck)
    .bind(container_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(holder.map(|(name, spares)| if spares { format!("it holds {name}'s swappable spares") } else { format!("it is {name}'s box") }))
}

/// `update_deck`: a deck's name, its declared bracket, the box its cards are in, or several.
pub async fn update_deck(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let id = deck_id(pool, &user.id, arg::text(args, "deck")?).await?;
    let (name, bracket, linked): (String, Option<i64>, Option<String>) =
        sqlx::query_as("SELECT name, bracket, container_id FROM decks WHERE id = ? AND owner_id = ?").bind(&id).bind(&user.id).fetch_one(pool).await?;
    let new_name = match arg::opt_text(args, "name", arg::TEXT)? {
        Some(wanted) => Some(crate::decks::deck_name(wanted)?).filter(|wanted| *wanted != name),
        None => None,
    };
    let new_bracket = match args.get("bracket") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(b) => Some(Some(b.as_i64().filter(|b| (1..=5).contains(b)).ok_or_else(|| AppError::bad("bracket is a whole number from 1 to 5, or null to clear it"))?)),
    }
    .filter(|wanted| *wanted != bracket);
    // (id, its name as shown, what it is and holds), or none to unlink.
    let mut conn = pool.acquire().await?;
    let tree = Tree::load(&mut conn, &user.id).await?;
    let new_box = match args.get("box") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(_) => {
            let (box_id, shown) = container_in(&tree, arg::text_max(args, "box", 300)?)?;
            if box_id == LOOSE {
                return Err(AppError::bad("Loose copies aren't in a box. Name a binder, box or list, or give null to unlink the deck from its box. Nothing was staged."));
            }
            Some(Some((box_id, shown)))
        }
    }
    .filter(|wanted| wanted.as_ref().map(|(box_id, _)| box_id.as_str()) != linked.as_deref());
    let mut parts = Vec::new();
    if let Some(wanted) = &new_name {
        parts.push(format!("Rename {name} to {wanted}"));
    }
    match new_bracket {
        Some(Some(b)) => parts.push(format!("{} Bracket {b}", if parts.is_empty() { format!("Declare {name}") } else { "declare it".into() })),
        Some(None) => parts.push(if parts.is_empty() { format!("Clear {name}'s declared bracket") } else { "clear its declared bracket".into() }),
        None => {}
    }
    let mut box_detail = String::new();
    if let Some(wanted) = &new_box {
        let was = linked.as_deref().map(|b| if tree.get(b).is_some() { tree.shown(b) } else { "a box that is gone".to_string() });
        let whose = if parts.is_empty() { name.as_str() } else { "it" };
        let now = was.as_ref().map_or_else(|| "The deck is linked to no box now.".to_string(), |b| format!("The deck is linked to {b} now; that stays in the collection as it is."));
        match wanted {
            Some((box_id, shown)) => {
                if let Some(why) = box_taken(&mut conn, &user.id, &id, box_id).await? {
                    return Err(AppError::bad(format!("{shown} can't be {name}'s box: {why}. Nothing was staged.")));
                }
                let copies: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(qty), 0) FROM collection_items WHERE owner_id = ? AND container_id = ?").bind(&user.id).bind(box_id).fetch_one(&mut *conn).await?;
                let kind = tree.get(box_id).and_then(|n| CONTAINER_KINDS.iter().find(|(k, _)| *k == n.kind)).map_or("container", |(_, said)| *said);
                parts.push(format!("{} {whose} to its box, {shown}", if parts.is_empty() { "Link" } else { "link" }));
                box_detail = format!("{shown} is a {kind} with {}. {now} ", if copies == 1 { "1 copy".to_string() } else { format!("{copies} copies") });
            }
            None => {
                parts.push(format!("{} {whose} from its box, {}", if parts.is_empty() { "Unlink" } else { "unlink" }, was.unwrap_or_default()));
            }
        }
        box_detail.push_str("Only the link changes: the box keeps its cards and the deck keeps its list.");
    }
    drop(conn);
    if parts.is_empty() {
        return Err(AppError::bad(format!("Give a new name, a bracket (1 to 5, or null to clear it), a box (or null to unlink it), or several. {name} already has what was sent. Nothing was staged.")));
    }
    let detail = match bracket {
        Some(b) if new_bracket.is_some() => format!("It is declared Bracket {b} now. The declared bracket is their own call; Yama's estimate from the list is separate."),
        None if new_bracket.is_some() => "No bracket is declared now. The declared bracket is their own call; Yama's estimate from the list is separate.".to_string(),
        _ => String::new(),
    };
    let detail = [detail, box_detail].into_iter().filter(|d| !d.is_empty()).collect::<Vec<_>>().join("\n");
    let set_box = new_box.is_some();
    let (box_id, shown) = new_box.flatten().unzip();
    let payload = json!({
        "deck_id": id, "deck": name, "name": new_name, "set_bracket": new_bracket.is_some(), "bracket": new_bracket.flatten(),
        "set_box": set_box, "box_id": box_id, "box": shown, "box_was": linked,
    });
    stage(st, user, via, args, Staged { kind: "update_deck", summary: parts.join(" and "), detail, payload }).await
}

async fn apply_update_deck(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let deck_id = p["deck_id"].as_str().unwrap_or_default();
    let deck = p["deck"].as_str().unwrap_or("the deck");
    st.limits.deck_writes.check_user(user)?;
    // The fields this change leaves alone are read inside the write, so it can't put back a name,
    // a bracket or a box they changed in Yama meanwhile.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let live: Option<(String, Option<i64>, Option<String>)> =
        sqlx::query_as("SELECT name, bracket, container_id FROM decks WHERE id = ? AND owner_id = ? AND archived = 0").bind(deck_id).bind(&user.id).fetch_optional(&mut *tx).await?;
    let Some((name, bracket, linked)) = live else {
        return Err(AppError::Conflict(format!("{deck} isn't in your decks any more.")));
    };
    let linked = if p["set_box"] == true {
        let (wanted, was) = (p["box_id"].as_str(), p["box_was"].as_str());
        let stale = |why: String| AppError::Conflict(format!("{why}, so it wasn't applied. Discard it and ask again."));
        // Already as asked is fine: an earlier attempt that lost its answer did it.
        if linked.as_deref() != was && linked.as_deref() != wanted {
            return Err(stale(format!("{name}'s box changed after this was suggested")));
        }
        if let Some(box_id) = wanted {
            let shown = p["box"].as_str().unwrap_or("That box");
            let mine: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM containers WHERE id = ? AND owner_id = ?)").bind(box_id).bind(&user.id).fetch_one(&mut *tx).await?;
            if !mine {
                return Err(stale(format!("{shown} isn't there any more")));
            }
            if let Some(why) = box_taken(&mut tx, &user.id, deck_id, box_id).await? {
                return Err(stale(format!("{shown} can't be {name}'s box now ({why})")));
            }
        }
        wanted.map(String::from)
    } else {
        linked
    };
    let name = match p["name"].as_str() {
        Some(wanted) => crate::decks::deck_name(wanted)?,
        None => name,
    };
    let bracket = if p["set_bracket"] == true { p["bracket"].as_i64().filter(|b| (1..=5).contains(b)) } else { bracket };
    sqlx::query("UPDATE decks SET name = ?, bracket = ?, container_id = ?, updated_at = ? WHERE id = ? AND owner_id = ?").bind(&name).bind(bracket).bind(linked).bind(now()).bind(deck_id).bind(&user.id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"label": format!("Updated {name}"), "link": format!("/decks/{deck_id}")}))
}

/// `remove_wish`: one want off their shopping list, by its name (or id).
pub async fn remove_wish(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let wanted = arg::text(args, "wish")?;
    let all = crate::plan::wants::list(&st.pool, &user.id).await?;
    let text = |want: &Value, key: &str| want[key].as_str().unwrap_or_default().to_string();
    let found: Vec<&Value> = match all.iter().find(|want| want["id"].as_str() == Some(wanted)) {
        Some(by_id) => vec![by_id],
        None => all.iter().filter(|want| want["name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(wanted))).collect(),
    };
    let label = |want: &Value| match want["deck_name"].as_str() {
        Some(deck) => format!("{} for {deck}", text(want, "name")),
        None => text(want, "name"),
    };
    let want = match found.as_slice() {
        [] => return Err(AppError::bad(format!("Nothing they added to their shopping list is called \"{wanted}\". `get_shopping_list` shows what they added. Nothing was staged."))),
        [one] => *one,
        many => {
            let which = many.iter().copied().map(|want| format!("{} (wish {})", label(want), text(want, "id"))).collect::<Vec<_>>().join("; ");
            return Err(AppError::bad(format!("{} wishes are called \"{wanted}\": {which}. Give the id of the one to remove. Nothing was staged.", many.len())));
        }
    };
    let qty = want["qty"].as_i64().unwrap_or(1);
    let summary = format!("Take {}{} off their shopping list", if qty > 1 { format!("{qty}× ") } else { String::new() }, label(want));
    let detail = "Only the wish goes. A card an approved plan buys stays on the list.".to_string();
    stage(st, user, via, args, Staged { kind: "remove_wish", summary, detail, payload: json!({"want_id": want["id"], "name": want["name"]}) }).await
}

async fn apply_remove_wish(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let name = p["name"].as_str().unwrap_or("That wish");
    crate::plan::wants::remove(&st.pool, &user.id, p["want_id"].as_str().unwrap_or_default()).await.map_err(|e| match e {
        AppError::NotFound(_) => AppError::Conflict(format!("{name} is already off your shopping list.")),
        other => other,
    })?;
    Ok(json!({"label": format!("Took {name} off your shopping list.")}))
}

/// What the app calls each kind of container.
const CONTAINER_KINDS: [(&str, &str); 4] = [("binder", "binder"), ("deck", "deck box"), ("box", "box"), ("list", "list")];

/// `create_container`: a new binder, deck box, box or list, at the top level or as a section of
/// one they have (`parent`, by name or path). A section takes its parent's kind unless told.
pub async fn create_container(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let name = crate::collection::container_name(arg::text(args, "name")?)?;
    let tree = Tree::load(&mut *st.pool.acquire().await?, &user.id).await?;
    let parent = match arg::opt_text(args, "parent", 300)? {
        Some(p) => {
            let (id, shown) = container_in(&tree, p)?;
            if id == LOOSE {
                return Err(AppError::bad("parent is a binder, box or list they have; leave it out for the top level. Nothing was staged."));
            }
            sections::check_parent(&tree, None, &id)?;
            Some((id, shown))
        }
        None => None,
    };
    let kind = match (arg::opt_text(args, "kind", 20)?, &parent) {
        (Some(k), _) => k.to_lowercase(),
        (None, Some((id, _))) => tree.get(id).map(|n| crate::collection::section_kind(&n.kind).to_string()).unwrap_or_default(),
        (None, None) => return Err(AppError::bad("kind is binder, deck, box or list (it can be left out for a section, which takes its parent's)")),
    };
    let Some(&(kind, said)) = CONTAINER_KINDS.iter().find(|(k, _)| *k == kind) else {
        return Err(AppError::bad("kind is binder, deck, box or list"));
    };
    let parent_id = parent.as_ref().map(|(id, _)| id.as_str());
    if tree.children(parent_id).any(|n| n.kind == kind && n.name == name) {
        let place = parent.as_ref().map(|(_, p)| format!(" in {p}")).unwrap_or_default();
        return Err(AppError::bad(format!("They already have a {said} called {name}{place}. Nothing was staged.")));
    }
    let summary = match &parent {
        Some((_, p)) => format!("Make a {said} called {name} in {p}"),
        None => format!("Make a {said} called {name}"),
    };
    let payload = json!({"kind": kind, "said": said, "name": name, "parent_id": parent_id, "parent": parent.as_ref().map(|(_, p)| p)});
    stage(st, user, via, args, Staged { kind: "create_container", summary, detail: "It starts empty.".into(), payload }).await
}

async fn apply_create_container(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    let name = crate::collection::container_name(p["name"].as_str().unwrap_or_default())?;
    let kind = p["kind"].as_str().filter(|k| crate::collection::KINDS.contains(k)).ok_or_else(|| AppError::bad("kind is binder, deck, box or list"))?;
    st.limits.collection_writes.check_user(user)?;
    let parent = p["parent_id"].as_str();
    crate::collection::insert_container(&st.pool, &user.id, Some(kind), &name, parent).await.map_err(|e| match e {
        AppError::NotFound(_) => AppError::Conflict(format!("{} isn't there any more, so {name} wasn't made.", p["parent"].as_str().unwrap_or("The container it was to go in"))),
        other => other,
    })?;
    let place = p["parent"].as_str().map(|p| format!(" in {p}")).unwrap_or_default();
    Ok(json!({"label": format!("Made the {} {name}{place}", p["said"].as_str().unwrap_or(kind)), "link": "/collection"}))
}

/// `update_container`: rename one of their containers, move it (with its cards and sections) into
/// another as a section (`parent`), or back to the top level (`top_level`).
pub async fn update_container(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let tree = Tree::load(&mut *st.pool.acquire().await?, &user.id).await?;
    let (id, shown) = container_in(&tree, arg::text(args, "container")?)?;
    if id == LOOSE {
        return Err(AppError::bad("Loose copies aren't a container; name a binder, box or list. Nothing was staged."));
    }
    let me = tree.get(&id).cloned().ok_or(AppError::NotFound("container"))?;
    let name = arg::opt_text(args, "name", 300)?.map(crate::collection::container_name).transpose()?;
    let top = arg::flag(args, "top_level", false)?;
    let parent = match (arg::opt_text(args, "parent", 300)?, top) {
        (Some(_), true) => return Err(AppError::bad("Give parent or top_level, not both. Nothing was staged.")),
        (Some(p), false) => {
            let (pid, pshown) = container_in(&tree, p)?;
            if pid == LOOSE {
                return Err(AppError::bad("parent is a binder, box or list they have; use top_level for the top. Nothing was staged."));
            }
            sections::check_parent(&tree, Some(&id), &pid)?;
            Some(Some((pid, pshown)))
        }
        (None, true) => Some(None),
        (None, false) => None,
    };
    if name.is_none() && parent.is_none() {
        return Err(AppError::bad("Say what changes: name, parent or top_level. Nothing was staged."));
    }
    let new_parent = match &parent {
        Some(p) => p.as_ref().map(|(pid, _)| pid.clone()),
        None => me.parent_id.clone(),
    };
    let new_name = name.clone().unwrap_or_else(|| me.name.clone());
    if tree.children(new_parent.as_deref()).any(|n| n.id != id && n.kind == me.kind && n.name == new_name) {
        let place = new_parent.as_deref().map(|p| format!(" in {}", tree.shown(p))).unwrap_or_default();
        return Err(AppError::bad(format!("They already have a {} called {new_name}{place}. Nothing was staged.", me.kind)));
    }
    let (mut parts, mut done) = (Vec::new(), Vec::new());
    if let Some(n) = name.as_ref().filter(|n| **n != me.name) {
        parts.push(format!("rename it {n}"));
        done.push(format!("renamed {n}"));
    }
    match &parent {
        Some(Some((_, p))) => {
            parts.push(format!("move it into {p}"));
            done.push(format!("now in {p}"));
        }
        Some(None) => {
            parts.push("move it to the top level".into());
            done.push("now at the top level".into());
        }
        None => {}
    }
    if parts.is_empty() {
        return Err(AppError::bad(format!("{shown} already has that name and place. Nothing was staged.")));
    }
    let summary = format!("{shown}: {}", parts.join(" and "));
    let payload = json!({
        "id": id, "was": shown, "name": name, "done": done.join(", "),
        "move": parent.is_some(), "parent_id": parent.as_ref().and_then(|p| p.as_ref().map(|(pid, _)| pid)),
        "parent": parent.as_ref().and_then(|p| p.as_ref().map(|(_, ps)| ps)),
    });
    let detail = if tree.children(Some(&id)).next().is_some() || parent.is_some() { "Its cards and sections go with it.".to_string() } else { String::new() };
    stage(st, user, via, args, Staged { kind: "update_container", summary, detail, payload }).await
}

async fn apply_update_container(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    st.limits.collection_writes.check_user(user)?;
    let id = p["id"].as_str().unwrap_or_default();
    let name = p["name"].as_str().map(crate::collection::container_name).transpose()?;
    let parent = p["move"].as_bool().unwrap_or(false).then(|| p["parent_id"].as_str());
    crate::collection::update_container(&st.pool, &user.id, id, name.as_deref(), parent).await.map_err(|e| match e {
        AppError::NotFound(_) => AppError::Conflict(format!("{} or the container it was to go in isn't there any more. Nothing changed.", p["was"].as_str().unwrap_or("That container"))),
        other => other,
    })?;
    Ok(json!({"label": format!("Done: {} {}", p["was"].as_str().unwrap_or("the container"), p["done"].as_str().unwrap_or("changed")), "link": "/collection"}))
}

/// `delete_container`: delete one of their binders, boxes, lists or sections that is empty: no
/// cards and no sections. A deck box is refused, and so is a name that only nearly matches. The
/// change is checked again when applied (`collection::Contents::MustBeEmpty`, in the delete's own
/// transaction), so it never unfiles a card.
pub async fn delete_container(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let mut conn = st.pool.acquire().await?;
    let tree = Tree::load(&mut conn, &user.id).await?;
    let wanted = arg::text(args, "container")?;
    let (id, shown) = container_in(&tree, wanted)?;
    if id == LOOSE {
        return Err(AppError::bad("Loose copies aren't a container; name a binder, box or list. Nothing was staged."));
    }
    // A name that only nearly matches ("Bulk" for "Bulk Basic") is fine for a move, not for a delete.
    if sections::find(&tree, wanted).is_empty() {
        return Err(AppError::bad(format!(
            "They have no container called \"{wanted}\"; the nearest is {shown}. To delete it, name it exactly: its name, path or id. Nothing was staged."
        )));
    }
    let me = tree.get(&id).cloned().ok_or(AppError::NotFound("container"))?;
    if me.kind == "deck" {
        return Err(AppError::bad(format!("{shown} is a deck box. delete_container leaves deck boxes alone; they can delete one on Yama's Collection page. Nothing was staged.")));
    }
    let inside: Vec<String> = tree.children(Some(&id)).map(|n| n.name.clone()).collect();
    if !inside.is_empty() {
        return Err(AppError::bad(format!(
            "{shown} still has {} ({}). Move or delete {} first. Nothing was staged.",
            if inside.len() == 1 { "a section".to_string() } else { format!("{} sections", inside.len()) },
            inside.join(", "),
            if inside.len() == 1 { "it" } else { "them" }
        )));
    }
    let (rows, copies): (i64, i64) = sqlx::query_as("SELECT COUNT(*), COALESCE(SUM(qty), 0) FROM collection_items WHERE container_id = ? AND owner_id = ?")
        .bind(&id)
        .bind(&user.id)
        .fetch_one(&mut *conn)
        .await?;
    if rows > 0 {
        return Err(AppError::bad(format!(
            "{shown} still holds {}. Move {} out first (move_cards), then delete it. Nothing was staged.",
            if copies == 1 { "a card".to_string() } else { format!("{copies} cards") },
            if copies == 1 { "it" } else { "them" }
        )));
    }
    // A deck can point to a box as its own or as its swappable spares; the delete clears that.
    let decks: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM decks WHERE owner_id = ? AND archived = 0 AND (container_id = ? OR spares_container_id = ?) ORDER BY name",
    )
    .bind(&user.id)
    .bind(&id)
    .bind(&id)
    .fetch_all(&mut *conn)
    .await?;
    drop(conn);
    let said = CONTAINER_KINDS.iter().find(|(k, _)| *k == me.kind).map_or("container", |(_, s)| *s);
    let summary = format!("Delete the empty {said} {shown}");
    let mut detail = "It holds no cards and no sections, so nothing is unfiled.".to_string();
    if !decks.is_empty() {
        detail.push_str(&format!(" It stops being the box of {}.", decks.join(", ")));
    }
    stage(st, user, via, args, Staged { kind: "delete_container", summary, detail, payload: json!({"id": id, "was": shown, "said": said}) }).await
}

async fn apply_delete_container(st: &AppState, user: &User, p: &Value) -> AppResult<Value> {
    st.limits.collection_writes.check_user(user)?;
    let id = p["id"].as_str().unwrap_or_default();
    let was = p["was"].as_str().unwrap_or("That container");
    let gone = crate::collection::delete_container_for_owner(&st.pool, &user.id, id, crate::collection::Contents::MustBeEmpty).await.map_err(|e| match e {
        AppError::Conflict(why) => AppError::Conflict(format!("{was} wasn't deleted. {why}")),
        other => other,
    })?;
    if !gone {
        return Err(AppError::Conflict(format!("{was} isn't there any more. Nothing changed.")));
    }
    Ok(json!({"label": format!("Done: {was} deleted"), "link": "/collection"}))
}

/// `remove_from_collection`: copies of a card leave one of their binders, boxes or lists for
/// good. The change names the exact rows and how many go from each: when the copies there are
/// not all alike (another printing, finish, condition, a proxy), the call has to say which.
pub async fn remove_from_collection(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let wanted = arg::text(args, "card")?.to_string();
    let known = known_cards(pool, std::slice::from_ref(&wanted)).await?;
    let (oracle_id, name) = known[&wanted].clone();
    let qty = arg::int(args, "qty", 1, 1, 100)?;
    let from = container(pool, &user.id, arg::text(args, "from")?).await?;
    let (set, number) = (arg::opt_string(args, "set", 10)?, arg::opt_string(args, "number", 20)?);
    let finish = match arg::opt_text(args, "finish", 20)? {
        Some(f) if !FINISHES.iter().any(|(k, _)| *k == f) => return Err(AppError::bad("finish is nonfoil, foil or etched")),
        f => f,
    };
    let proxy = match args.get("proxy") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(AppError::bad("proxy must be true or false")),
    };
    let rows = copies_in(&mut *pool.acquire().await?, &user.id, &oracle_id, &from.0, true).await?;
    if rows.is_empty() {
        return Err(AppError::bad(format!("{} holds no {name}. Nothing was staged.", from.1)));
    }
    let there = rows.iter().map(|r| format!("{} × {}", r.qty, r.kind())).collect::<Vec<_>>().join("; ");
    let same = |have: &Option<String>, want: &Option<String>| want.as_deref().is_none_or(|w| have.as_deref().is_some_and(|h| h.eq_ignore_ascii_case(w)));
    let meant: Vec<&CopyRow> =
        rows.iter().filter(|r| same(&r.set_code, &set) && same(&r.collector_number, &number) && finish.is_none_or(|f| f == r.finish) && proxy.is_none_or(|p| p == r.proxy)).collect();
    let able: i64 = meant.iter().map(|r| r.qty).sum();
    if able < qty {
        return Err(AppError::bad(format!("{} holds {able} {name} like that, not {qty}. It holds: {there}. Nothing was staged.", from.1)));
    }
    if meant.len() > 1 && qty < able {
        return Err(AppError::bad(format!(
            "{}'s {name} are not all alike: {there}. Say which {} with set and number, finish or proxy. Nothing was staged.",
            from.1,
            if qty == 1 { "one goes" } else { "ones go" }
        )));
    }
    // One kind of copy, or every copy meant: the rows and how many leave each are pinned here.
    let mut left = qty;
    let mut going = Vec::new();
    let mut said = Vec::new();
    for r in meant {
        let take = left.min(r.qty);
        if take == 0 {
            break;
        }
        left -= take;
        going.push(json!({"id": r.id, "qty": take}));
        said.push(format!("{take} × {}", r.kind()));
    }
    let summary = format!("Remove {qty} {name} from {}", from.1);
    let detail = format!(
        "Leaving their collection for good (sold, traded, lost or entered by mistake): {}. {} of the {} {name} there stay. To put copies somewhere else, move them instead.",
        said.join("; "),
        rows.iter().map(|r| r.qty).sum::<i64>() - qty,
        rows.iter().map(|r| r.qty).sum::<i64>(),
    );
    let payload = json!({"name": name, "qty": qty, "from_id": from.0, "from": from.1, "rows": going});
    stage(st, user, via, args, Staged { kind: "remove_from_collection", summary, detail, payload }).await
}

/// Takes the pinned copies out of the pinned rows. A row that has gone, moved or holds fewer
/// than was pinned means the collection changed since: nothing is removed.
async fn apply_remove_copies(st: &AppState, user: &User, id: &str, p: &Value) -> AppResult<Value> {
    use crate::collection::{Op, OpKind, apply_op};
    let (name, place) = (p["name"].as_str().unwrap_or("copies"), p["from"].as_str().unwrap_or("That place"));
    let label = format!("Removed {name} from {place}");
    st.limits.collection_writes.check_user(user)?;
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if !first_apply(&mut tx, &user.id, id, "remove_from_collection").await? {
        return Ok(json!({"label": label, "link": "/collection"}));
    }
    for (n, row) in p["rows"].as_array().into_iter().flatten().enumerate() {
        let (item, take) = (row["id"].as_str().unwrap_or_default(), row["qty"].as_i64().unwrap_or(0));
        let held: Option<i64> = sqlx::query_scalar("SELECT qty FROM collection_items WHERE id = ? AND owner_id = ? AND COALESCE(container_id, '') = ?")
            .bind(item)
            .bind(&user.id)
            .bind(p["from_id"].as_str().unwrap_or_default())
            .fetch_optional(&mut *tx)
            .await?;
        if take <= 0 || held.is_none_or(|held| held < take) {
            return Err(AppError::Conflict(format!("{place}'s {name} changed after this was suggested, so nothing was removed. Discard it and ask again.")));
        }
        let op = Op { op_id: format!("{DEVICE}-{id}-{n}"), device_id: Some(DEVICE.into()), op: OpKind::Adjust { item_id: item.into(), delta: -take } };
        apply_op(&mut tx, &user.id, &op).await?;
    }
    tx.commit().await?;
    Ok(json!({"label": label, "link": "/collection"}))
}

/// The words for a finish, as the collection page says them.
const FINISHES: [(&str, &str); 3] = [("nonfoil", "nonfoil"), ("foil", "foil"), ("etched", "etched foil")];

/// Whether a finish or proxy edit would change this row.
fn edit_changes(row: &CopyRow, finish: Option<&str>, proxy: Option<bool>) -> bool {
    finish.is_some_and(|f| f != row.finish) || proxy.is_some_and(|p| p != row.proxy)
}

/// The copies `qty` takes from rows in the order given, counted under `said`: what an edit to
/// some of a place's copies changes.
fn taken(rows: &[CopyRow], qty: i64, said: fn(&CopyRow) -> String) -> Vec<(String, i64)> {
    let mut left = qty;
    let mut out: Vec<(String, i64)> = Vec::new();
    for r in rows {
        let take = left.min(r.qty);
        if take == 0 {
            break;
        }
        left -= take;
        let words = said(r);
        match out.iter_mut().find(|(w, _)| *w == words) {
            Some((_, n)) => *n += take,
            None => out.push((words, take)),
        }
    }
    out
}

/// [`taken`] by printing (its id: two can share a set and number) and kind, in one order: the
/// copies the change was staged for, which the apply checks.
fn copies_taken(rows: &[CopyRow], qty: i64) -> Vec<(String, i64)> {
    let mut out = taken(rows, qty, |r| format!("{} {}", r.scryfall_id, r.kind()));
    out.sort();
    out
}

/// Whether the edit makes some of `rows` the same as copies in `others`, which it leaves alone. A
/// place keeps identical copies as one row, so a note or price given with it would be theirs too.
fn joins_others(rows: &[CopyRow], others: &[CopyRow], finish: Option<&str>, proxy: Option<bool>) -> bool {
    rows.iter().any(|r| {
        let edited = CopyRow { finish: finish.unwrap_or(&r.finish).to_string(), proxy: proxy.unwrap_or(r.proxy), ..r.clone() };
        others.iter().any(|o| o.same_copy(&edited))
    })
}

/// `edit_copies`: the finish or proxy mark of some or all copies of a card in one place, or a
/// note or price paid for all of them. The collection keeps one note and one price for a row of
/// identical copies, so those two can't be set on only some. `set`, `number` and `current_finish`
/// say which copies, as `move_cards` does (27 Dec 2026: two printings of a card in one box, one
/// of them foil); without them the change names the copies it takes.
pub async fn edit_copies(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let wanted = arg::text(args, "card")?.to_string();
    let known = known_cards(pool, std::slice::from_ref(&wanted)).await?;
    let (oracle_id, name) = known[&wanted].clone();
    let place = container(pool, &user.id, arg::text(args, "container")?).await?;
    let mut parts = Vec::new();
    let finish = match arg::opt_text(args, "finish", 20)? {
        None => None,
        Some(f) => {
            let &(finish, said) = FINISHES.iter().find(|(k, _)| *k == f).ok_or_else(|| AppError::bad("finish is nonfoil, foil or etched"))?;
            parts.push(said.to_string());
            Some(finish)
        }
    };
    let proxy = match args.get("proxy") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => {
            parts.push(if *b { "a proxy".into() } else { "a real card, not a proxy".into() });
            Some(*b)
        }
        Some(_) => return Err(AppError::bad("proxy must be true or false")),
    };
    let note = match args.get("note") {
        None => None,
        Some(Value::Null) => {
            parts.push("no note".into());
            Some(None)
        }
        Some(_) => match arg::opt_string(args, "note", 500)? {
            Some(text) => {
                parts.push(format!("note \"{text}\""));
                Some(Some(text))
            }
            None => {
                parts.push("no note".into());
                Some(None)
            }
        },
    };
    let price = arg::opt_number(args, "price_paid")?;
    match price {
        Some(Some(usd)) if !(0.0..=1_000_000.0).contains(&usd) => return Err(AppError::bad("price_paid is an amount from 0 to 1,000,000, or null to clear it")),
        Some(Some(usd)) => parts.push(format!("paid {usd:.2} each")),
        Some(None) => parts.push("no price paid".into()),
        None => {}
    }
    if parts.is_empty() {
        return Err(AppError::bad("Give what to change: finish, proxy, note or price_paid. For condition use set_condition; to move copies use move_cards. Nothing was staged."));
    }
    // Which copies: `finish` is what they become, so the finish they have now is `current_finish`.
    let only = MoveFilter::printing(args, "current_finish")?;
    let rows = copies_in(&mut *pool.acquire().await?, &user.id, &oracle_id, &place.0, true).await?;
    let all: i64 = rows.iter().map(|r| r.qty).sum();
    if all == 0 {
        return Err(AppError::bad(format!("{} holds no {name}. Nothing was staged.", place.1)));
    }
    let like = only.words(2);
    if !rows.iter().any(|r| only.keeps(r)) {
        let there = rows.iter().map(|r| format!("{} × {}", r.qty, r.kind())).collect::<Vec<_>>().join("; ");
        return Err(AppError::bad(format!("{} holds no {name}{like}. It holds: {there}. Nothing was staged.", place.1)));
    }
    let (mut rows, others): (Vec<CopyRow>, Vec<CopyRow>) = rows.into_iter().partition(|r| only.keeps(r));
    let have: i64 = rows.iter().map(|r| r.qty).sum();
    // A note or a price is for every copy there; a finish or proxy edit takes copies it changes.
    let whole = note.is_some() || price.is_some();
    if !whole {
        rows.retain(|r| edit_changes(r, finish, proxy));
    }
    let able: i64 = rows.iter().map(|r| r.qty).sum();
    if able == 0 {
        return Err(AppError::bad(format!("Every {name}{like} in {} is already {}. Nothing was staged.", place.1, parts.join(", "))));
    }
    let qty = match args.get("qty").filter(|q| !q.is_null()) {
        None => able,
        Some(_) => arg::int(args, "qty", able, 1, 100)?,
    };
    if whole && qty != have {
        return Err(AppError::bad(format!(
            "A note and the price paid are kept for a card's identical copies together, so they can't be set on only some of them. Leave qty out to set them on all {have} {name}{like} in {}, or change only finish or proxy on some. Nothing was staged.",
            place.1
        )));
    }
    if qty > able {
        return Err(AppError::bad(format!("{} holds {able} {name}{like} that this would change, not {qty}. Nothing was staged.", place.1)));
    }
    if whole && joins_others(&rows, &others, finish, proxy) {
        return Err(AppError::bad(format!(
            "Changed so, these copies would be the same as other {name} in {}, and identical copies keep one note and one price together. Change the finish or proxy mark first, then set the note or price on all of them. Nothing was staged.",
            place.1
        )));
    }
    // The change names its printing: the one its copies are, or, taking copies that aren't all
    // alike without being told which, each of those it takes.
    let printings = taken(&rows, qty, CopyRow::printing);
    let which = match (printings.as_slice(), &only.finish) {
        ([(printing, _)], None) => format!(" ({printing})"),
        ([(printing, _)], Some(f)) => format!(" ({printing}, {f})"),
        _ => only.words(qty),
    };
    let summary = format!("Mark {qty} {name}{which} in {}: {}", place.1, parts.join(", "));
    let mut detail = Vec::new();
    let kinds = taken(&rows, able, CopyRow::kind);
    if kinds.len() > 1 {
        let named = taken(&rows, qty, CopyRow::kind).into_iter().map(|(kind, n)| format!("{n} × {kind}")).collect::<Vec<_>>().join("; ");
        detail.push(if qty < able {
            let others = kinds.into_iter().map(|(kind, n)| format!("{n} × {kind}")).collect::<Vec<_>>().join("; ");
            format!("It takes {named}, of the {able} it could: {others}. For others, give their set, number or current_finish.")
        } else {
            format!("It takes {named}.")
        });
    }
    if qty < all {
        detail.push(format!("{} holds {all}; the other {} as {}.", place.1, if all - qty == 1 { "one stays".to_string() } else { format!("{} stay", all - qty) }, if all - qty == 1 { "it is" } else { "they are" }));
    }
    let detail = detail.join(" ");
    let mut which = json!({});
    only.payload(&mut which);
    let payload = json!({
        "oracle_id": oracle_id, "same_name": true, "name": name, "qty": qty, "container_id": place.0, "container": place.1,
        "only": which, "takes": copies_taken(&rows, qty),
        "finish": finish, "proxy": proxy, "set_note": note.is_some(), "note": note.flatten(), "set_price": price.is_some(), "price_paid": price.flatten(),
    });
    stage(st, user, via, args, Staged { kind: "edit_copies", summary, detail, payload }).await
}

/// Marks a change as applied to the collection, inside the transaction that applies it. False
/// when an earlier attempt already did: the change's own status is written after that commit,
/// so after a crash between the two it is applied again, and the rows a second attempt would
/// find are no longer the ones the first one changed.
async fn first_apply(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>, owner: &str, change: &str, kind: &str) -> AppResult<bool> {
    let marked = sqlx::query("INSERT INTO applied_ops (op_id, owner_id, device_id, kind, payload, applied_at) VALUES (?, ?, ?, ?, '{}', ?) ON CONFLICT(owner_id, op_id) DO NOTHING")
        .bind(format!("{DEVICE}-{change}"))
        .bind(owner)
        .bind(DEVICE)
        .bind(kind)
        .bind(now())
        .execute(&mut **tx)
        .await?;
    Ok(marked.rows_affected() == 1)
}

/// Applies `edit_copies` to the rows as they are now, through the collection ops the app sends.
async fn apply_edit_copies(st: &AppState, user: &User, id: &str, p: &Value) -> AppResult<Value> {
    use crate::collection::{Op, OpKind, apply_op};
    let op = |n: usize, op: OpKind| Op { op_id: format!("{DEVICE}-{id}-{n}"), device_id: Some(DEVICE.into()), op };
    let (name, place) = (p["name"].as_str().unwrap_or("copies"), p["container"].as_str().unwrap_or("That place"));
    let label = format!("Done: {name} in {place} updated");
    let (finish, proxy) = (p["finish"].as_str(), p["proxy"].as_bool());
    let whole = p["set_note"] == true || p["set_price"] == true;
    // Which copies; a change staged before 27 Dec 2026 names none and takes them as it did then.
    let only = MoveFilter::from_payload(&p["only"]);
    let mut left = p["qty"].as_i64().unwrap_or(1);
    st.limits.collection_writes.check_user(user)?;
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if !first_apply(&mut tx, &user.id, id, "edit_copies").await? {
        return Ok(json!({"label": label, "link": "/collection"}));
    }
    let rows = copies_in(&mut tx, &user.id, p["oracle_id"].as_str().unwrap_or_default(), p["container_id"].as_str().unwrap_or_default(), same_name(p)).await?;
    let (mut rows, others): (Vec<CopyRow>, Vec<CopyRow>) = rows.into_iter().partition(|r| only.keeps(r));
    if !whole {
        rows.retain(|r| edit_changes(r, finish, proxy));
    }
    let there: i64 = rows.iter().map(|r| r.qty).sum();
    if there < left || (whole && there != left) {
        return Err(AppError::Conflict(format!("{place}'s {name} changed after this was suggested ({there} to change now, not {left}), so it wasn't applied. Discard it and ask again.")));
    }
    // The copies it was staged for are the ones it changes.
    if p.get("takes").is_some_and(|named| *named != json!(copies_taken(&rows, left))) || (whole && joins_others(&rows, &others, finish, proxy)) {
        return Err(AppError::Conflict(format!("The copies of {name} in {place} changed after this was suggested, and it would change others than it named, so it wasn't applied. Discard it and ask again.")));
    }
    for (n, r) in rows.into_iter().enumerate() {
        if left == 0 {
            break;
        }
        let take = left.min(r.qty);
        left -= take;
        let change = OpKind::Update {
            item_id: r.id,
            condition: None,
            finish: finish.map(String::from),
            lang: None,
            container_id: None,
            purchase_price: (p["set_price"] == true).then(|| p["price_paid"].as_f64()),
            note: (p["set_note"] == true).then(|| p["note"].as_str().map(String::from)),
            proxy,
            altered: None,
            signed: None,
            scryfall_id: None,
            // Fewer than the row holds: those copies split off into a row of their own.
            split: (take < r.qty).then_some(take),
            for_ops: vec![],
        };
        apply_op(&mut tx, &user.id, &op(n, change)).await?;
    }
    tx.commit().await?;
    Ok(json!({"label": label, "link": "/collection"}))
}

/// The most printing changes one `change_printing` call may stage.
pub const MAX_PRINTING_CHANGES: usize = 500;

/// A printing in Yama's card data, found by its set code and collector number: `card`'s own when
/// one is there (test and promo sets reuse numbers across cards), then the English one.
/// (scryfall id, oracle id, "SET #number").
async fn printing_by_number(pool: &SqlitePool, set: &str, number: &str, card: &str) -> AppResult<Option<(String, String, String)>> {
    let found: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT scryfall_id, oracle_id, set_code, collector_number FROM printings
         WHERE set_code = ?1 COLLATE NOCASE AND collector_number = ?2 COLLATE NOCASE
         ORDER BY oracle_id = ?3 DESC, lang = 'en' DESC, scryfall_id LIMIT 1",
    )
    .bind(set)
    .bind(number)
    .bind(card)
    .fetch_optional(pool)
    .await?;
    Ok(found.map(|(id, oracle, set, number)| (id, oracle, format!("{} #{number}", set.to_uppercase()))))
}

/// What a copy filed under a printing has to be: the finishes the printing comes in (none known:
/// any) and its language.
struct PrintingMakes {
    finishes: Vec<String>,
    lang: String,
}

impl PrintingMakes {
    async fn of(conn: &mut sqlx::SqliteConnection, scryfall_id: &str) -> AppResult<PrintingMakes> {
        let (finishes, lang): (String, String) =
            sqlx::query_as("SELECT finishes, lang FROM printings WHERE scryfall_id = ?").bind(scryfall_id).fetch_optional(&mut *conn).await?.unwrap_or_else(|| ("[]".into(), "en".into()));
        Ok(PrintingMakes { finishes: serde_json::from_str(&finishes).unwrap_or_default(), lang })
    }

    /// Whether a copy in this finish can be filed under it. A proxy isn't a real copy of the
    /// printing, so it can be any finish (as `add_to_collection` and the scanner file one); a real
    /// copy only in a finish the printing comes in, or its price and picture are of nothing.
    fn takes(&self, proxy: bool, finish: &str) -> bool {
        proxy || self.finishes.is_empty() || self.finishes.iter().any(|f| f == finish)
    }

    /// The language a copy filed under it is in: a printing in another language than English is
    /// in Yama's card data only when that is its only language (`default_cards`), so a real copy of
    /// it is in that language, as the collection page's printing change sets it; and a real copy
    /// leaving such a printing in its language was in it only for that printing, so it takes this
    /// one's. Otherwise the copy keeps its own: a language is a mark on the copy, not another
    /// printing. A proxy always keeps its own.
    fn lang_for(&self, r: &CopyRow) -> String {
        let was_the_printings = r.printing_lang != "en" && r.lang == r.printing_lang;
        if !r.proxy && (self.lang != "en" || was_the_printings) { self.lang.clone() } else { r.lang.clone() }
    }

    fn said(&self) -> String {
        self.finishes.join(", ")
    }
}

/// The fields of one correction, every one of which goes inside each correction when
/// `corrections` is given.
const CORRECTION_FIELDS: [&str; 9] = ["card", "container", "to_set", "to_number", "set", "number", "finish", "proxy", "qty"];

/// `change_printing`: copies of a card in one place filed under another printing of the same card,
/// or up to [`MAX_PRINTING_CHANGES`] such changes at once (`corrections`), staged as one change and
/// applied in one transaction: all of them or none. Asked for on 28 Nov 2026, when 442 scanned
/// proxies had printings their frames don't show and the only way to fix one was remove and add
/// again. Every copy keeps the rest of what it is: finish, condition, proxy mark, note, price paid
/// and place, and its language but for what follows. Which copies, as `move_cards` says it: `set` and `number` (the printing
/// they're filed under now), `finish`, `proxy`; `qty` defaults to every copy that would change.
/// A real copy goes only to a printing that comes in its finish, and a real copy's language
/// follows a printing that has only one other than English ([`PrintingMakes::lang_for`]); a
/// proxy can be any finish and keeps its language (29 Nov 2026).
pub async fn change_printing(st: &AppState, user: &User, via: &Via, args: &Value) -> AppResult<String> {
    let pool = &st.pool;
    let batch = match args.get("corrections") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => {
            // Every field of one correction belongs inside each correction: one given beside
            // `corrections` (a set or qty meant for all of them) would otherwise be ignored.
            if CORRECTION_FIELDS.iter().any(|k| args.get(*k).is_some_and(|c| !c.is_null())) {
                return Err(AppError::bad(
                    "Give either one correction (card, container, to_set, to_number) or corrections, not both: set, number, finish, proxy and qty go inside each correction. Nothing was staged.",
                ));
            }
            if a.is_empty() || a.len() > MAX_PRINTING_CHANGES {
                return Err(AppError::bad(format!("corrections holds 1 to {MAX_PRINTING_CHANGES} corrections. Nothing was staged.")));
            }
            Some(a.iter().collect::<Vec<_>>())
        }
        Some(_) => return Err(AppError::bad("corrections must be a list, each with card, container, to_set and to_number")),
    };
    let entries: Vec<&Value> = batch.clone().unwrap_or_else(|| vec![args]);
    let at = |n: usize| if batch.is_some() { format!("Correction {}: ", n + 1) } else { String::new() };
    let mut names = Vec::new();
    for (n, m) in entries.iter().enumerate() {
        if !m.is_object() {
            return Err(AppError::bad(format!("{}each correction is an object with card, container, to_set and to_number", at(n))));
        }
        names.push(arg::text(m, "card").map_err(|e| AppError::bad(format!("{}{e}", at(n))))?.to_string());
    }
    names.sort();
    names.dedup();
    let known = known_cards(pool, &names).await?;
    let tree = Tree::load(&mut *pool.acquire().await?, &user.id).await?;
    // Each place's copies of each card as the corrections before this one leave them, so a later
    // correction can take copies an earlier one changed, and never more than are there. Only the
    // card's own copies, not other cards of its name (tokens): a printing belongs to one card.
    let mut held: HashMap<(String, String), Vec<CopyRow>> = HashMap::new();
    let mut out = Vec::new();
    let mut lines = Vec::new();
    for (n, m) in entries.iter().enumerate() {
        let fail = |msg: String| AppError::bad(format!("{}{msg}", at(n)));
        let (oracle_id, name) = known[arg::text(m, "card")?].clone();
        let (container_id, place) = container_in(&tree, arg::text(m, "container").map_err(|e| fail(e.to_string()))?).map_err(|e| fail(e.to_string()))?;
        let to_set = arg::opt_string(m, "to_set", 10).map_err(|e| fail(e.to_string()))?;
        let to_number = arg::opt_string(m, "to_number", 20).map_err(|e| fail(e.to_string()))?;
        let (Some(to_set), Some(to_number)) = (to_set, to_number) else {
            return Err(fail("Give the printing to file them under: to_set (its set code, such as \"3ed\") and to_number (its collector number). Nothing was staged.".into()));
        };
        let Some((to_id, to_oracle, to_said)) = printing_by_number(pool, &to_set, &to_number, &oracle_id).await? else {
            return Err(fail(format!("Yama's card data has no printing {} #{to_number}. Nothing was staged.", to_set.to_uppercase())));
        };
        if to_oracle != oracle_id {
            return Err(fail(format!("{to_said} isn't a printing of {name}. Nothing was staged.")));
        }
        let filter = MoveFilter::read(m).map_err(|e| fail(e.to_string()))?;
        let key = (container_id.clone(), oracle_id.clone());
        if !held.contains_key(&key) {
            let rows = copies_in(&mut *pool.acquire().await?, &user.id, &oracle_id, &container_id, false).await?;
            held.insert(key.clone(), rows);
        }
        let rows = held.get_mut(&key).expect("loaded above");
        let changes = |r: &CopyRow| filter.keeps(r) && r.scryfall_id != to_id;
        let able: i64 = rows.iter().filter(|r| changes(r)).map(|r| r.qty).sum();
        if able == 0 {
            let there = if rows.is_empty() { String::new() } else { format!(" It holds: {}.", rows.iter().map(|r| format!("{} × {}", r.qty, r.kind())).collect::<Vec<_>>().join("; ")) };
            let like = if filter.proxy.is_some() || filter.set.is_some() || filter.finish.is_some() { " like that" } else { "" };
            return Err(fail(format!("{place} holds no {name}{like} that isn't {to_said} already.{there} Nothing was staged.")));
        }
        let qty = match m.get("qty").filter(|q| !q.is_null()) {
            None => able,
            Some(q) => q.as_i64().filter(|q| (1..=MAX_MOVE_QTY).contains(q)).ok_or_else(|| fail(format!("qty must be from 1 to {MAX_MOVE_QTY}")))?,
        };
        if qty > able {
            let there = format!(" It holds: {}.", rows.iter().map(|r| format!("{} × {}", r.qty, r.kind())).collect::<Vec<_>>().join("; "));
            return Err(fail(format!("{place} holds {able} {name}{} that this would change, not {qty}.{there} Nothing was staged.", filter.words(able))));
        }
        // Take them as the apply will, and file them under the new printing.
        let makes = PrintingMakes::of(&mut *pool.acquire().await?, &to_id).await?;
        let (to_code, to_num) = to_said.split_once(" #").map(|(s, n)| (s.to_lowercase(), n.to_string())).unwrap_or_default();
        let mut left = qty;
        let mut taken = Vec::new();
        let mut was = Vec::new();
        // The copies the summary names, by the printing they're under and the kind of copy (what
        // `same_copy` compares: finish, condition, language, proxy, altered, signed, misprint):
        // the apply changes only copies like those, so a copy added there meanwhile is never
        // changed instead. Not by row: an earlier correction's split here is a new row when it's
        // applied, and the simulation's merges are the apply's.
        let mut from: Vec<CopyRow> = Vec::new();
        for r in rows.iter_mut().filter(|r| changes(r)) {
            if left == 0 {
                break;
            }
            if !makes.takes(r.proxy, &r.finish) {
                let how = if filter.finish.is_some() { "Set the copies' finish first" } else { "Give finish to change only the copies that come that way, or set the copies' finish first" };
                return Err(fail(format!(
                    "{to_said} doesn't come in {}, so a real {} copy can't be filed under it (it comes in {}). {how}. Nothing was staged.",
                    r.finish,
                    r.finish,
                    makes.said()
                )));
            }
            let take = left.min(r.qty);
            left -= take;
            r.qty -= take;
            was.push(format!("{} #{}", r.set_code.as_deref().unwrap_or("?").to_uppercase(), r.collector_number.as_deref().unwrap_or("?")));
            match from.iter_mut().find(|f| f.same_copy(r)) {
                Some(f) => f.qty += take,
                None => from.push(CopyRow { qty: take, ..r.clone() }),
            }
            let lang = makes.lang_for(r);
            taken.push(CopyRow {
                qty: take,
                scryfall_id: to_id.clone(),
                set_code: Some(to_code.clone()),
                collector_number: Some(to_num.clone()),
                printing_lang: makes.lang.clone(),
                lang,
                ..r.clone()
            });
        }
        rows.retain(|r| r.qty > 0);
        for t in taken {
            match rows.iter_mut().find(|r| r.same_copy(&t)) {
                Some(r) => r.qty += t.qty,
                None => rows.push(t),
            }
        }
        sort_like_copies_in(rows);
        was.dedup();
        lines.push(format!("{qty} {name}{} in {place}: {} to {to_said}", filter.words(qty), was.join(", ")));
        let from: Vec<Value> = from
            .into_iter()
            .map(|f| {
                json!({"scryfall_id": f.scryfall_id, "proxy": f.proxy, "finish": f.finish, "condition": f.condition, "lang": f.lang,
                    "altered": f.altered, "signed": f.signed, "misprint": f.misprint, "qty": f.qty})
            })
            .collect();
        let mut one = json!({"oracle_id": oracle_id, "name": name, "qty": qty, "container_id": container_id, "container": place, "to_id": to_id, "to": to_said, "from": from});
        filter.payload(&mut one);
        out.push(one);
    }
    let (summary, detail, payload) = match batch {
        None => {
            (format!("Change the printing of {}", lines[0]), String::new(), out.pop().unwrap_or_default())
        }
        Some(_) => {
            let copies: i64 = out.iter().filter_map(|m| m["qty"].as_i64()).sum();
            let shown: Vec<String> = lines.iter().take(60).map(|l| format!("- {l}")).collect();
            let more = if lines.len() > shown.len() { format!("\n- and {} more", lines.len() - shown.len()) } else { String::new() };
            (
                format!("Change the printing of {copies} cards in {} corrections", out.len()),
                format!("All of them or none, in one step. Each copy keeps its finish, condition, proxy mark, note, price and place:\n{}{more}", shown.join("\n")),
                json!({"corrections": out}),
            )
        }
    };
    stage(st, user, via, args, Staged { kind: "change_printing", summary, detail, payload }).await
}

/// Applies `change_printing` to the rows as they are now, through the collection ops the app sends
/// (an update with another printing, splitting a row when only some of its copies change).
async fn apply_change_printing(st: &AppState, user: &User, id: &str, p: &Value) -> AppResult<Value> {
    use crate::collection::{Op, OpKind, apply_op};
    let op = |n: usize, op: OpKind| Op { op_id: format!("{DEVICE}-{id}-{n}"), device_id: Some(DEVICE.into()), op };
    let one = [p.clone()];
    let entries: &[Value] = p["corrections"].as_array().map(Vec::as_slice).unwrap_or(&one);
    let copies: i64 = entries.iter().filter_map(|m| m["qty"].as_i64()).sum();
    let label = match entries {
        [m] => format!("Done: {} in {} now {}", m["name"].as_str().unwrap_or("copies"), m["container"].as_str().unwrap_or("that place"), m["to"].as_str().unwrap_or("another printing")),
        _ => format!("Done: the printing of {copies} cards changed"),
    };
    st.limits.collection_writes.check_user(user)?;
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if !first_apply(&mut tx, &user.id, id, "change_printing").await? {
        return Ok(json!({"label": label, "link": "/collection"}));
    }
    let mut n = 0;
    for m in entries {
        let (name, place) = (m["name"].as_str().unwrap_or("copies"), m["container"].as_str().unwrap_or("That place"));
        let (to, to_said) = (m["to_id"].as_str().unwrap_or_default(), m["to"].as_str().unwrap_or("that printing"));
        let changed = |there: i64, left: i64| {
            AppError::Conflict(format!("{place}'s {name} changed after this was suggested ({there} to change now, not {left}), so nothing was changed. Discard it and ask again."))
        };
        let filter = MoveFilter::from_payload(m);
        let makes = PrintingMakes::of(&mut tx, to).await?;
        let mut rows = copies_in(&mut tx, &user.id, m["oracle_id"].as_str().unwrap_or_default(), m["container_id"].as_str().unwrap_or_default(), false).await?;
        rows.retain(|r| filter.keeps(r) && r.scryfall_id != to);
        // The copies staged, by printing and kind of copy, as many of each as staged (changes
        // staged before 29 Nov 2026 name none: any that match, in order).
        let picked: Vec<(CopyRow, i64)> = match m["from"].as_array() {
            Some(from) => {
                let mut picked = Vec::new();
                for f in from {
                    let text = |k: &str| f[k].as_str().unwrap_or_default();
                    let flag = |k: &str| f[k].as_bool().unwrap_or(false);
                    let mut left = f["qty"].as_i64().unwrap_or(0);
                    let these: Vec<&CopyRow> = rows
                        .iter()
                        .filter(|r| {
                            (r.scryfall_id.as_str(), r.finish.as_str(), r.condition.as_str(), r.lang.as_str()) == (text("scryfall_id"), text("finish"), text("condition"), text("lang"))
                                && (r.proxy, r.altered, r.signed, r.misprint) == (flag("proxy"), flag("altered"), flag("signed"), flag("misprint"))
                        })
                        .collect();
                    let there: i64 = these.iter().map(|r| r.qty).sum();
                    if there < left {
                        return Err(changed(there, left));
                    }
                    for r in these {
                        if left == 0 {
                            break;
                        }
                        let take = left.min(r.qty);
                        left -= take;
                        picked.push((r.clone(), take));
                    }
                }
                picked
            }
            None => {
                let mut left = m["qty"].as_i64().unwrap_or(1);
                let there: i64 = rows.iter().map(|r| r.qty).sum();
                if there < left {
                    return Err(changed(there, left));
                }
                let mut picked = Vec::new();
                for r in &rows {
                    if left == 0 {
                        break;
                    }
                    let take = left.min(r.qty);
                    left -= take;
                    picked.push((r.clone(), take));
                }
                picked
            }
        };
        for (r, take) in picked {
            // The printing's finishes as they are now: a real copy only in one it comes in.
            if !makes.takes(r.proxy, &r.finish) {
                return Err(AppError::Conflict(format!(
                    "{to_said} doesn't come in {} now, so {place}'s real {} {name} can't be filed under it and nothing was changed. Discard it and ask again.",
                    r.finish, r.finish
                )));
            }
            // The language rule came with `from` (29 Nov 2026): a change staged before it keeps
            // every copy's language, as its summary said.
            let lang = Some(makes.lang_for(&r)).filter(|l| *l != r.lang && m["from"].is_array());
            let change = OpKind::Update {
                item_id: r.id,
                condition: None,
                finish: None,
                lang,
                container_id: None,
                purchase_price: None,
                note: None,
                proxy: None,
                altered: None,
                signed: None,
                scryfall_id: Some(to.to_string()),
                split: (take < r.qty).then_some(take),
                for_ops: vec![],
            };
            apply_op(&mut tx, &user.id, &op(n, change)).await?;
            n += 1;
        }
    }
    tx.commit().await?;
    Ok(json!({"label": label, "link": "/collection"}))
}

/// One apply or discard at a time for each account, so the same change can't be applied twice
/// at once (a double click, the page and `apply_change` together). Accounts don't wait on each
/// other: before 2026-11-11 one lock covered everyone, so a slow apply (a lab run, a store read)
/// held up every other account's.
async fn owner_lock(owner: &str) -> tokio::sync::OwnedMutexGuard<()> {
    type Locks = std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>;
    static LOCKS: std::sync::OnceLock<Locks> = std::sync::OnceLock::new();
    let lock = {
        let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
        // Forget the accounts nobody is applying for, so the map stays small.
        if locks.len() >= 256 {
            locks.retain(|_, l| std::sync::Arc::strong_count(l) > 1);
        }
        locks.entry(owner.to_string()).or_default().clone()
    };
    lock.lock_owned().await
}

/// Apply a pending change. A failure is kept on the change (it stays pending) and returned, so the
/// page shows the reason; a server fault is logged and shown in general terms.
pub async fn apply(st: &AppState, user: &User, id: &str) -> AppResult<ChangeView> {
    let _one = owner_lock(&user.id).await;
    let row = load(&st.pool, &user.id, id).await?;
    if row.status != "pending" {
        return Err(AppError::Conflict(format!("This change was already {}.", row.status)));
    }
    let p: Value = serde_json::from_str(&row.payload).map_err(anyhow::Error::from)?;
    let done = match super::registry::applier(&row.kind) {
        Some(apply) => apply(st, user, Pending { id: &row.id, summary: &row.summary }, &p).await,
        // No tool stages it since plans stopped waiting for approval (20 Nov 2026).
        None if row.kind == "approve_plan" => {
            Err(AppError::Conflict("Plans don't wait for approval any more: its changes are already in the plan. Discard this one.".into()))
        }
        None => Err(AppError::Other(anyhow::anyhow!("unknown change kind {}", row.kind))),
    };
    let at = now();
    match done {
        Ok(result) => {
            sqlx::query("UPDATE assistant_changes SET status = 'applied', error = NULL, result = ?, decided_at = ? WHERE id = ? AND owner_id = ?")
                .bind(result.to_string())
                .bind(&at)
                .bind(id)
                .bind(&user.id)
                .execute(&st.pool)
                .await?;
            tracing::info!(kind = %row.kind, "assistant change applied");
        }
        Err(e) => {
            let message = match &e {
                AppError::Db(_) | AppError::Other(_) => {
                    tracing::error!(error = ?e, kind = %row.kind, "assistant change failed");
                    "Yama couldn't apply it (a server error). Try again later.".to_string()
                }
                other => other.to_string(),
            };
            sqlx::query("UPDATE assistant_changes SET error = ? WHERE id = ? AND owner_id = ?").bind(&message).bind(id).bind(&user.id).execute(&st.pool).await?;
        }
    }
    load_view(&st.pool, &user.id, id).await
}

pub async fn discard(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<ChangeView> {
    let _one = owner_lock(owner).await;
    let row = load(pool, owner, id).await?;
    if row.status != "pending" {
        return Err(AppError::Conflict(format!("This change was already {}.", row.status)));
    }
    sqlx::query("UPDATE assistant_changes SET status = 'discarded', decided_at = ? WHERE id = ? AND owner_id = ? AND status = 'pending'")
        .bind(now())
        .bind(id)
        .bind(owner)
        .execute(pool)
        .await?;
    load_view(pool, owner, id).await
}

// ── what each staging tool stores, and how it is applied ────────────────────

/// One `Staging` per staging tool, for its entry in the tool table (`tools::TOOLS`): the kind
/// stored in `assistant_changes` and the function that applies it. Applying looks the kind up
/// there (`registry::applier`), so a tool can't stage a kind nothing applies.
pub(super) mod staging {
    use super::*;

    /// `edit_deck` and `save_deck` both store an `edit_deck` change; a complete list says so.
    pub const IMPORT_MYTHIC_GAME: Staging = Staging { kind: "import_mythic_game", apply: |st, user, _, p| Box::pin(crate::bridges::mythic::staged::apply(st, user, p)) };
    pub const EDIT_DECK: Staging = Staging {
        kind: "edit_deck",
        apply: |st, user, change, p| {
            Box::pin(async move { if p["complete_list"] == true { apply_complete_deck(st, user, change.id, p).await } else { apply_edit_deck(st, user, change.summary, p).await } })
        },
    };
    pub const DELETE_DECK: Staging = Staging { kind: "delete_deck", apply: |st, user, _, p| Box::pin(apply_delete_deck(st, user, p)) };
    pub const NEW_CONFIGURATION: Staging = Staging { kind: "new_configuration", apply: |st, user, change, p| Box::pin(apply_new_configuration(st, user, change.id, p)) };
    pub const PROPOSE_SWAP: Staging = Staging { kind: "propose_swap", apply: |st, user, change, p| Box::pin(apply_plan(st, user, "propose_swap", change.id, p)) };
    pub const ANSWER_REVIEW: Staging = Staging { kind: "answer_review", apply: |st, user, change, p| Box::pin(apply_plan(st, user, "answer_review", change.id, p)) };
    pub const MARK_BOUGHT: Staging = Staging { kind: "mark_bought", apply: |st, user, change, p| Box::pin(apply_plan(st, user, "mark_bought", change.id, p)) };
    pub const MARK_INSTALLED: Staging = Staging { kind: "mark_installed", apply: |st, user, change, p| Box::pin(apply_plan(st, user, "mark_installed", change.id, p)) };
    /// Not a staging tool's: `track_build` writes directly, and stages only for a connection that
    /// may not apply (`registry::ALSO_STAGED`).
    pub const TRACK_BUILD: Staging = Staging { kind: "track_build", apply: |st, user, change, p| Box::pin(apply_track_build(st, user, change.id, p)) };
    pub const SWAP_IN_PRINTS: Staging = Staging { kind: "swap_in_prints", apply: |st, user, _, p| Box::pin(apply_swap_in(st, user, p)) };
    pub const START_LAB_RUN: Staging = Staging { kind: "start_lab_run", apply: |st, user, change, p| Box::pin(apply_lab_run(st, user, change.id, p)) };
    pub const MORE_LAB_GAMES: Staging = Staging { kind: "more_lab_games", apply: |st, user, _, p| Box::pin(apply_more_games(st, user, p)) };
    pub const RUN_LAB_AGAIN: Staging = Staging { kind: "run_lab_again", apply: |st, user, change, p| Box::pin(apply_again(st, user, change.id, p)) };
    pub const CANCEL_LAB_RUN: Staging = Staging { kind: "cancel_lab_run", apply: |st, user, _, p| Box::pin(apply_cancel(st, user, p)) };
    pub const ADD_TO_COLLECTION: Staging = Staging { kind: "add_to_collection", apply: |st, user, change, p| Box::pin(apply_collection(st, user, "add_to_collection", change.id, p)) };
    pub const COLLECT_DECK: Staging = Staging { kind: "collect_deck", apply: |st, user, change, p| Box::pin(collect::apply(st, user, change.id, p)) };
    pub const MOVE_CARDS: Staging = Staging { kind: "move_cards", apply: |st, user, change, p| Box::pin(apply_collection(st, user, "move_cards", change.id, p)) };
    pub const RECORD_PRINT_BATCH: Staging = Staging { kind: "print_batch", apply: |st, user, change, p| Box::pin(apply_print_batch(st, user, change.id, p)) };
    pub const SET_CONDITION: Staging = Staging { kind: "set_condition", apply: |st, user, change, p| Box::pin(apply_collection(st, user, "set_condition", change.id, p)) };
    pub const SET_SHOPPING_RULES: Staging = Staging { kind: "set_shopping_rules", apply: |st, user, _, p| Box::pin(apply_shopping_rules(st, user, p)) };
    pub const SET_STORE_PREFERENCE: Staging = Staging { kind: "set_store_preference", apply: |st, user, _, p| Box::pin(apply_store_preference(st, user, p)) };
    pub const CHECK_STORES: Staging = Staging { kind: "check_stores", apply: |st, user, change, p| Box::pin(apply_check_stores(st, user, change.id, p)) };
    pub const ADD_WISH: Staging = Staging { kind: "add_wish", apply: |st, user, change, p| Box::pin(apply_add_wish(st, user, change.id, p)) };
    pub const UPDATE_DECK: Staging = Staging { kind: "update_deck", apply: |st, user, _, p| Box::pin(apply_update_deck(st, user, p)) };
    pub const REMOVE_WISH: Staging = Staging { kind: "remove_wish", apply: |st, user, _, p| Box::pin(apply_remove_wish(st, user, p)) };
    pub const ASSIGN_GAMES: Staging = Staging { kind: "assign_games_to_playgroup", apply: |st, user, change, p| Box::pin(assign_games::apply(st, user, change.id, p)) };
    pub const SPLIT_PLAYGROUP: Staging = Staging { kind: "split_playgroup", apply: |st, user, change, p| Box::pin(playgroups::apply(st, user, change.id, p)) };
    pub const CREATE_CONTAINER: Staging = Staging { kind: "create_container", apply: |st, user, _, p| Box::pin(apply_create_container(st, user, p)) };
    pub const UPDATE_CONTAINER: Staging = Staging { kind: "update_container", apply: |st, user, _, p| Box::pin(apply_update_container(st, user, p)) };
    pub const DELETE_CONTAINER: Staging = Staging { kind: "delete_container", apply: |st, user, _, p| Box::pin(apply_delete_container(st, user, p)) };
    pub const REMOVE_FROM_COLLECTION: Staging = Staging { kind: "remove_from_collection", apply: |st, user, change, p| Box::pin(apply_remove_copies(st, user, change.id, p)) };
    pub const EDIT_COPIES: Staging = Staging { kind: "edit_copies", apply: |st, user, change, p| Box::pin(apply_edit_copies(st, user, change.id, p)) };
    pub const CHANGE_PRINTING: Staging = Staging { kind: "change_printing", apply: |st, user, change, p| Box::pin(apply_change_printing(st, user, change.id, p)) };
}

// ── routes (the pages, signed in) ───────────────────────────────────────────

#[derive(Deserialize)]
struct ListQuery {
    /// "all" for decided ones too; pending only by default.
    status: Option<String>,
    conversation: Option<String>,
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Query(q): Query<ListQuery>) -> AppResult<Json<Vec<ChangeView>>> {
    // A conversation's changes are shown whatever became of them.
    let pending_only = q.status.as_deref() != Some("all") && q.conversation.is_none();
    Ok(Json(list(&st.pool, &user.id, pending_only, q.conversation.as_deref()).await?))
}

async fn apply_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<ChangeView>> {
    Ok(Json(apply(&st, &user, &id).await?))
}

async fn discard_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<ChangeView>> {
    Ok(Json(discard(&st.pool, &user.id, &id).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(id: &str, name: &str, board: Board) -> DeckCard {
        DeckCard { oracle_id: id.into(), name: name.into(), qty: 1, board }
    }

    fn r(id: &str, name: &str) -> CardRef {
        CardRef { oracle_id: id.into(), name: name.into() }
    }

    #[test]
    fn an_edit_takes_one_copy_out_and_puts_one_in() {
        let list = vec![card("c", "Commander", Board::Commander), card("a", "Alpha", Board::Main), card("f", "Forest", Board::Main)];
        let mut forests = list.clone();
        forests[2].qty = 3;
        let after = edit_list(forests, &[r("b", "Beta"), r("f", "Forest")], &[r("a", "Alpha"), r("f", "Forest")], "Deck").unwrap();
        assert!(!after.iter().any(|c| c.oracle_id == "a"));
        assert_eq!(after.iter().find(|c| c.oracle_id == "f").unwrap().qty, 3);
        assert_eq!(after.iter().find(|c| c.oracle_id == "b").unwrap().board, Board::Main);

        assert_eq!(edit_list(list.clone(), &[], &[r("x", "Gone")], "Deck").unwrap_err(), "Gone isn't in Deck");
        assert!(edit_list(list, &[], &[r("c", "Commander")], "Deck").unwrap_err().contains("is the commander"));
    }

    #[tokio::test]
    async fn applying_waits_only_for_the_same_account() {
        use std::time::Duration;
        let held = owner_lock("account-a").await;
        // Another account goes straight through; the same account waits its turn.
        tokio::time::timeout(Duration::from_secs(5), owner_lock("account-b")).await.expect("another account isn't held up");
        assert!(tokio::time::timeout(Duration::from_millis(50), owner_lock("account-a")).await.is_err(), "the same account waits");
        drop(held);
        tokio::time::timeout(Duration::from_secs(5), owner_lock("account-a")).await.expect("and gets it when the first is done");
    }

    /// A change still waiting stays in the "all" list however many newer ones were decided since;
    /// a conversation's changes keep the order they were staged in.
    #[tokio::test]
    async fn waiting_changes_come_before_a_hundred_newer_decided_ones() {
        let (_app, pool) = crate::testutil::app().await;
        let (owner, _) = crate::testutil::user(&pool, "bryan@example.com").await;
        let add = |id: String, status: &'static str, at: String, conversation: Option<&'static str>| {
            let (pool, owner) = (pool.clone(), owner.clone());
            async move {
                sqlx::query(
                    "INSERT INTO assistant_changes (id, owner_id, kind, summary, payload, via, conversation_id, status, created_at)
                     VALUES (?, ?, 'set_condition', 'A change', '{}', 'key', ?, ?, ?)",
                )
                .bind(id)
                .bind(owner)
                .bind(conversation)
                .bind(status)
                .bind(at)
                .execute(&pool)
                .await
                .unwrap();
            }
        };
        add("old-waiting".into(), "pending", "2026-11-01T00:00:00Z".into(), None).await;
        for n in 0..100 {
            add(format!("decided-{n}"), "applied", format!("2026-11-02T00:00:{:02}Z", n % 60), None).await;
        }
        let all = list(&pool, &owner, false, None).await.unwrap();
        assert_eq!(all.len(), 100);
        assert_eq!(all[0].id, "old-waiting", "the waiting change leads");
        assert!(all[1..].iter().all(|c| c.status == "applied"));
        let waiting = list(&pool, &owner, true, None).await.unwrap();
        assert_eq!(waiting.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["old-waiting"]);

        add("talk-waiting".into(), "pending", "2026-11-03T00:00:00Z".into(), Some("talk")).await;
        add("talk-applied".into(), "applied", "2026-11-03T00:00:01Z".into(), Some("talk")).await;
        let talk = list(&pool, &owner, false, Some("talk")).await.unwrap();
        assert_eq!(talk.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["talk-applied", "talk-waiting"], "newest first within a conversation");
    }

    #[test]
    fn op_ids_are_plain_tokens() {
        assert_eq!(op_id(&json!({})).unwrap(), None);
        assert_eq!(op_id(&json!({"op_id": null})).unwrap(), None);
        assert_eq!(op_id(&json!({"op_id": "0f8fad5b-d9cb-469f-a165-70867728950e"})).unwrap(), Some("0f8fad5b-d9cb-469f-a165-70867728950e"));
        for bad in [json!("short"), json!("has a space in it"), json!(12345678), json!("x".repeat(65))] {
            assert!(op_id(&json!({"op_id": bad})).is_err(), "{bad}");
        }
    }

    #[test]
    fn plan_ops_carry_the_change_id() {
        let p = json!({"swap_key": "k", "deck_key": "d", "value": true, "on": "2026-10-22", "qty": 1, "price_paid": null, "store": "Pat's"});
        let op = plan_op("mark_bought", "abc", &p);
        assert_eq!(op["op_id"], "claude-abc");
        assert_eq!(op["kind"], "bought");
        assert_eq!(op["store_label"], "Pat's");
        let op = plan_op("mark_bought", "abc", &json!({"swap_key": "k", "value": false, "on": "2026-10-22"}));
        assert!(op.get("on").is_none(), "an unmark sends no date");
    }
}
