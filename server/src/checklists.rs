//! Swap and sort checklists (docs/features.md, "Checklists").
//!
//! Bryan, 4 Dec 2026: "we need a way of handling the swaps of cards natively in Yama so I can have
//! my laptop out and be doing it ... show them quickly and easily and mark them off as they're
//! done. Mark things you don't want to do. Mark things that are missing, etc."
//!
//! A checklist is one sheet of physical card work: a sort, a pull, a swap. An assistant writes one
//! (`make_checklist`, mcp/checklists.rs), or the swap sheet or the app does (`POST
//! /api/checklists`). Its steps are what the person ticks: one card moving from somewhere to
//! somewhere, or a swap (one card out of a deck, one in). Each step carries a mark: open, done,
//! skipped (they don't want to do it) or missing (they can't find it), and their own short note.
//!
//! - **Marks never move a card.** An assistant reads them (`get_checklist`) and stages
//!   `move_cards` for the done ones, which the person applies as usual.
//! - **Offline first.** Marks are ops with client-made ids (`POST /api/checklists/{id}/marks`):
//!   last writer wins by the op's time (to the millisecond), then its id; a step keeps the ids of
//!   its last [`RECENT_OPS`] ops with its mark, so the same op sent again (a lost reply's retry) is
//!   a duplicate even after another device has marked the step since, and an older one is stale. An
//!   outbox can be sent again and again. The history is per step and capped, so ticks can't grow
//!   the database past the checklist's own size (Codex security review, 4 Dec 2026).
//! - **A tick is for one action.** Each step has a `uid`; replacing a checklist keeps it (and the
//!   mark) only when the step still does the same thing (the same cards, printings, quantities,
//!   from and to). A tick sent with an old `uid` is refused, so an offline tick made before a
//!   replace can't mark a different move done.
//! - **Owner only.** Every query binds the owner; another account's checklist is a 404. They go
//!   with the account (admin/delete.rs).
//! - Cards are stored as written. Their Oracle id, a small image and their color (the pile they
//!   sort to) are found on read: the image is that printing's when the set and number match one,
//!   else the card's own.
//! - Paper stays first-class (Bryan, same day: "the ability to print like the styles that the other
//!   one was using"): the page prints commander-decks' sheet layout, so a card keeps its frame
//!   ("borderless", "surge foil") and a checklist has a version, up by one each time its steps are
//!   replaced, for the printed footer.

#[cfg(test)]
mod tests;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::{new_id, now};
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, Sqlite, SqlitePool, Transaction};
use std::collections::{HashMap, HashSet};

pub const MAX_TITLE: usize = 200;
pub const MAX_INTRO: usize = 8000;
pub const MAX_WORK: usize = 500;
pub const MAX_SECTION: usize = 200;
pub const MAX_WHY: usize = 1000;
pub const MAX_NOTE: usize = 500;
pub const MAX_STEP_ID: usize = 64;
pub const MAX_STEPS: usize = 2000;
/// Checklists an account may keep, archived ones included.
pub const MAX_CHECKLISTS: i64 = 200;
/// Steps an account may keep across all its checklists, so one account can't fill the shared
/// database (Codex security review, 4 Dec 2026). A real sheet is 50 to 500 rows.
pub const MAX_ACCOUNT_STEPS: i64 = 10_000;
pub const MAX_CARD_TEXT: usize = 300;
pub const MAX_SET: usize = 10;
pub const MAX_NUMBER: usize = 20;
pub const MAX_QTY: i64 = 100;
/// A frame or treatment: "borderless, showcase", "surge foil".
pub const MAX_FRAME: usize = 100;
/// Mark ops in one request.
pub const MAX_MARKS: usize = 500;
/// The op ids a step remembers: a retry comes back long before this many other ticks land on the
/// same step.
pub const RECENT_OPS: usize = 8;
/// The longest op id a client may send (a UUID is 36).
const MAX_OP_ID: usize = 100;
/// A mark's time more than this far ahead of the server's clock counts as now.
const FUTURE_SLACK_MINUTES: i64 = 5;
/// The largest request body: 2,000 steps with full cards are about 2 MB.
const MAX_BODY: usize = 4 << 20;

pub const STATUSES: [&str; 4] = ["open", "done", "skipped", "missing"];
pub const FINISHES: [&str; 3] = ["nonfoil", "foil", "etched"];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/checklists", get(list_route).post(create_route))
        .route("/api/checklists/{id}", get(get_route).patch(patch_route).delete(delete_route))
        .route("/api/checklists/{id}/marks", post(marks_route))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

// ── what a checklist holds ──────────────────────────────────────────────────

/// One card of a step, as stored (the `cards` JSON) and as sent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Card {
    /// move, out or in.
    pub role: String,
    /// The Oracle name.
    pub card: String,
    /// The name as printed, when it differs (a flavor name).
    #[serde(default)]
    pub printed: Option<String>,
    #[serde(default)]
    pub set: Option<String>,
    #[serde(default)]
    pub number: Option<String>,
    #[serde(default)]
    pub finish: Option<String>,
    /// A distinctive frame or treatment, as written ("borderless", "showcase", "surge foil").
    #[serde(default)]
    pub frame: Option<String>,
    #[serde(default)]
    pub proxy: Option<bool>,
    #[serde(default = "one")]
    pub qty: i64,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
}

fn one() -> i64 {
    1
}

/// A step as written: its id (made up when not given), where it sits on the sheet, why, and
/// its one or two cards.
#[derive(Clone, Debug, PartialEq)]
pub struct StepIn {
    pub id: String,
    pub section: String,
    pub why: String,
    pub cards: Vec<Card>,
}

/// A checklist as written, before it is stored.
#[derive(Clone, Debug)]
pub struct NewChecklist {
    pub title: String,
    pub intro: String,
    pub work: Option<String>,
    pub steps: Vec<StepIn>,
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::bad(msg)
}

/// An optional text field of `v`, trimmed; blank is absent. `at` starts a refusal ("step 3: ").
fn text_field(v: &Value, key: &str, max: usize, at: &str) -> AppResult<Option<String>> {
    match v.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                Ok(None)
            } else if t.chars().count() > max {
                Err(bad(format!("{at}{key} is too long: at most {max} characters")))
            } else {
                Ok(Some(t.to_string()))
            }
        }
        Some(_) => Err(bad(format!("{at}{key} must be text"))),
    }
}

/// An id that may be sent as text or a whole number.
fn id_field(v: &Value, key: &str, max: usize, at: &str) -> AppResult<Option<String>> {
    match v.get(key) {
        Some(Value::Number(n)) if n.is_u64() || n.is_i64() => Ok(Some(n.to_string())),
        _ => text_field(v, key, max, at),
    }
}

fn parse_card(v: &Value, at: &str) -> AppResult<Card> {
    if !v.is_object() {
        return Err(bad(format!("{at}a card is an object with at least its name in card")));
    }
    let role = text_field(v, "role", 10, at)?.map(|r| r.to_ascii_lowercase()).unwrap_or_else(|| "move".into());
    if !["move", "out", "in"].contains(&role.as_str()) {
        return Err(bad(format!("{at}role is move, out or in")));
    }
    let card = text_field(v, "card", MAX_CARD_TEXT, at)?.ok_or_else(|| bad(format!("{at}card (the card's Oracle name) is missing")))?;
    let printed = text_field(v, "printed", MAX_CARD_TEXT, at)?.filter(|p| !p.eq_ignore_ascii_case(&card));
    let set = text_field(v, "set", MAX_SET, at)?;
    let number = text_field(v, "number", MAX_NUMBER, at)?;
    let finish = match text_field(v, "finish", 20, at)? {
        None => None,
        Some(f) => {
            let f = f.to_ascii_lowercase();
            if !FINISHES.contains(&f.as_str()) {
                return Err(bad(format!("{at}finish is nonfoil, foil or etched")));
            }
            Some(f)
        }
    };
    let proxy = match v.get("proxy") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(bad(format!("{at}proxy must be true or false"))),
    };
    let qty = match v.get("qty") {
        None | Some(Value::Null) => 1,
        Some(q) => q.as_i64().filter(|n| (1..=MAX_QTY).contains(n)).ok_or_else(|| bad(format!("{at}qty must be a whole number from 1 to {MAX_QTY}")))?,
    };
    Ok(Card {
        role,
        card,
        printed,
        set,
        number,
        finish,
        frame: text_field(v, "frame", MAX_FRAME, at)?,
        proxy,
        qty,
        from: text_field(v, "from", MAX_CARD_TEXT, at)?,
        to: text_field(v, "to", MAX_CARD_TEXT, at)?,
    })
}

/// The steps of a checklist as sent: 1 to [`MAX_STEPS`], each with one card (moving, or a lone out
/// or in) or two (one out and one in). A step without an id gets its place on the sheet ("1",
/// "2", ...), or the next free one.
pub fn parse_steps(v: Option<&Value>) -> AppResult<Vec<StepIn>> {
    let list = match v {
        None | Some(Value::Null) => return Err(bad("steps is missing: a checklist needs at least one step")),
        Some(Value::Array(list)) => list,
        Some(_) => return Err(bad("steps must be a list of steps")),
    };
    if list.is_empty() {
        return Err(bad("a checklist needs at least one step"));
    }
    if list.len() > MAX_STEPS {
        return Err(bad(format!("a checklist has at most {MAX_STEPS} steps; this one has {}. Split the work into more than one checklist.", list.len())));
    }
    let mut steps = Vec::with_capacity(list.len());
    let mut given: Vec<Option<String>> = Vec::with_capacity(list.len());
    for (i, s) in list.iter().enumerate() {
        let at = format!("step {}: ", i + 1);
        if !s.is_object() {
            return Err(bad(format!("{at}a step is an object with its cards")));
        }
        let id = id_field(s, "id", MAX_STEP_ID, &at)?;
        let cards = match s.get("cards") {
            Some(Value::Array(cards)) if (1..=2).contains(&cards.len()) => cards,
            Some(Value::Array(_)) => return Err(bad(format!("{at}a step has one card (moving) or two (one out, one in)"))),
            None | Some(Value::Null) => return Err(bad(format!("{at}cards is missing"))),
            Some(_) => return Err(bad(format!("{at}cards must be a list of cards"))),
        };
        let cards = cards.iter().enumerate().map(|(j, c)| parse_card(c, &format!("step {}, card {}: ", i + 1, j + 1))).collect::<AppResult<Vec<Card>>>()?;
        if cards.len() == 2 {
            let roles: HashSet<&str> = cards.iter().map(|c| c.role.as_str()).collect();
            if roles != HashSet::from(["out", "in"]) {
                return Err(bad(format!("{at}a step with two cards is a swap: one card with role out and one with role in")));
            }
        }
        given.push(id);
        steps.push(StepIn {
            id: String::new(),
            section: text_field(s, "section", MAX_SECTION, &at)?.unwrap_or_default(),
            why: text_field(s, "why", MAX_WHY, &at)?.unwrap_or_default(),
            cards,
        });
    }
    let mut taken = HashSet::new();
    for id in given.iter().flatten() {
        if !taken.insert(id.clone()) {
            return Err(bad(format!("step id {id} is used twice; each step's id is its own")));
        }
    }
    for (i, (step, id)) in steps.iter_mut().zip(given).enumerate() {
        step.id = match id {
            Some(id) => id,
            None => {
                let mut candidate = (i + 1).to_string();
                let mut k = 2;
                while taken.contains(&candidate) {
                    candidate = format!("{}-{k}", i + 1);
                    k += 1;
                }
                taken.insert(candidate.clone());
                candidate
            }
        };
    }
    Ok(steps)
}

/// A checklist's title, intro, work and steps from a request or a tool's arguments.
pub fn parse_new(v: &Value) -> AppResult<NewChecklist> {
    if !v.is_object() {
        return Err(bad("a checklist is an object with a title and steps"));
    }
    Ok(NewChecklist {
        title: text_field(v, "title", MAX_TITLE, "")?.ok_or_else(|| bad("title is missing: a checklist needs a title"))?,
        intro: text_field(v, "intro", MAX_INTRO, "")?.unwrap_or_default(),
        work: text_field(v, "work", MAX_WORK, "")?,
        steps: parse_steps(v.get("steps"))?,
    })
}

// ── storing ─────────────────────────────────────────────────────────────────

/// The mark a step carries.
#[derive(Clone, Debug, Default, PartialEq)]
struct Mark {
    status: String,
    note: String,
    marked_at: Option<String>,
    marked_op: Option<String>,
    /// The step's action id ([`Step::uid`]); empty for a new step, which gets a fresh one.
    uid: String,
    /// The ids of the step's last [`RECENT_OPS`] ops, oldest first.
    recent: Vec<String>,
    /// Who made the mark: None for the person, "assistant" for `mark_checklist`.
    by: Option<String>,
}

fn recent_of(json: &str) -> Vec<String> {
    serde_json::from_str(json).unwrap_or_default()
}

async fn insert_steps(tx: &mut Transaction<'_, Sqlite>, checklist: &str, owner: &str, steps: &[StepIn], kept: &HashMap<String, Mark>) -> AppResult<()> {
    for (pos, s) in steps.iter().enumerate() {
        let mark = kept.get(&s.id).cloned().unwrap_or_else(|| Mark { status: "open".into(), ..Mark::default() });
        let uid = if mark.uid.is_empty() { new_id() } else { mark.uid.clone() };
        let cards = serde_json::to_string(&s.cards).map_err(anyhow::Error::from)?;
        let recent = serde_json::to_string(&mark.recent).map_err(anyhow::Error::from)?;
        sqlx::query(
            "INSERT INTO checklist_steps (checklist_id, owner_id, id, uid, pos, section, why, cards, status, note, marked_at, marked_op, recent_ops, marked_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(checklist)
        .bind(owner)
        .bind(&s.id)
        .bind(uid)
        .bind(pos as i64)
        .bind(&s.section)
        .bind(&s.why)
        .bind(cards)
        .bind(&mark.status)
        .bind(&mark.note)
        .bind(&mark.marked_at)
        .bind(&mark.marked_op)
        .bind(recent)
        .bind(&mark.by)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Refuse a write that would take the account past [`MAX_ACCOUNT_STEPS`]: the steps its other
/// checklists hold (all but `replacing`) plus the new ones.
async fn check_room(tx: &mut Transaction<'_, Sqlite>, owner: &str, replacing: Option<&str>, adding: usize) -> AppResult<()> {
    let kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklist_steps WHERE owner_id = ? AND checklist_id IS NOT ?")
        .bind(owner)
        .bind(replacing)
        .fetch_one(&mut **tx)
        .await?;
    if kept + adding as i64 > MAX_ACCOUNT_STEPS {
        return Err(bad(format!(
            "Your checklists hold {kept} steps, and Yama keeps at most {MAX_ACCOUNT_STEPS} for an account; this one has {adding}. Delete finished checklists, then make it again."
        )));
    }
    Ok(())
}

/// The checklist an op id made, if any.
pub async fn by_op(pool: &SqlitePool, owner: &str, op_id: &str) -> AppResult<Option<String>> {
    Ok(sqlx::query_scalar("SELECT id FROM checklists WHERE owner_id = ? AND op_id = ?").bind(owner).bind(op_id).fetch_optional(pool).await?)
}

/// Store a new checklist; returns its id, and whether it was there already (made by the same
/// `op_id` before). Refused past [`MAX_CHECKLISTS`].
pub async fn create(pool: &SqlitePool, owner: &str, new: &NewChecklist, source: &str, op_id: Option<&str>) -> AppResult<(String, bool)> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(op) = op_id {
        let made: Option<String> = sqlx::query_scalar("SELECT id FROM checklists WHERE owner_id = ? AND op_id = ?").bind(owner).bind(op).fetch_optional(&mut *tx).await?;
        if let Some(id) = made {
            return Ok((id, true));
        }
    }
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM checklists WHERE owner_id = ?").bind(owner).fetch_one(&mut *tx).await?;
    check_room(&mut tx, owner, None, new.steps.len()).await?;
    if count >= MAX_CHECKLISTS {
        return Err(bad(format!(
            "There are already {count} checklists on this account, the most Yama keeps. Delete ones that are finished with, then make this one again."
        )));
    }
    let id = new_id();
    let at = now();
    sqlx::query(
        "INSERT INTO checklists (id, owner_id, title, intro, source, work, op_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(owner)
    .bind(&new.title)
    .bind(&new.intro)
    .bind(source)
    .bind(&new.work)
    .bind(op_id)
    .bind(&at)
    .bind(&at)
    .execute(&mut *tx)
    .await?;
    insert_steps(&mut tx, &id, owner, &new.steps, &HashMap::new()).await?;
    tx.commit().await?;
    Ok((id, false))
}

/// What a step does, for whether a replaced step is the same one: each card's role, name, printing,
/// finish, proxy, quantity and its from and to, in any order and case. How it is described (the
/// printed name, frame, section, reason) may change without changing the action.
fn action_of(cards: &[Card]) -> Vec<String> {
    let low = |o: &Option<String>| o.as_deref().map(|t| t.trim().to_lowercase()).unwrap_or_default();
    let mut action: Vec<String> = cards
        .iter()
        .map(|c| {
            serde_json::to_string(&json!([
                c.role,
                c.card.trim().to_lowercase(),
                low(&c.set),
                low(&c.number),
                low(&c.finish),
                c.proxy,
                c.qty,
                low(&c.from),
                low(&c.to)
            ]))
            .unwrap_or_default()
        })
        .collect();
    action.sort();
    action
}

/// Replace a checklist's title, intro, steps (and work, when given), and raise its version. A step
/// keeps its mark and its `uid` when its id stays and it does the same thing ([`action_of`]); every
/// other step starts open with a new `uid`. Returns how many steps kept their marks (open ones not
/// counted).
pub async fn replace(pool: &SqlitePool, owner: &str, id: &str, new: &NewChecklist) -> AppResult<usize> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM checklists WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    if exists.is_none() {
        return Err(AppError::NotFound("checklist"));
    }
    check_room(&mut tx, owner, Some(id), new.steps.len()).await?;
    #[allow(clippy::type_complexity)]
    let old: Vec<(String, String, String, String, Option<String>, Option<String>, String, String, Option<String>)> =
        sqlx::query_as("SELECT id, cards, status, note, marked_at, marked_op, uid, recent_ops, marked_by FROM checklist_steps WHERE checklist_id = ? AND owner_id = ?")
            .bind(id)
            .bind(owner)
            .fetch_all(&mut *tx)
            .await?;
    let old: HashMap<String, (Vec<String>, Mark)> = old
        .into_iter()
        .map(|(step, cards, status, note, marked_at, marked_op, uid, recent, by)| {
            let cards: Vec<Card> = serde_json::from_str(&cards).unwrap_or_default();
            (step, (action_of(&cards), Mark { status, note, marked_at, marked_op, uid, recent: recent_of(&recent), by }))
        })
        .collect();
    let mut kept = HashMap::new();
    for s in &new.steps {
        if let Some((action, mark)) = old.get(&s.id)
            && *action == action_of(&s.cards)
        {
            kept.insert(s.id.clone(), mark.clone());
        }
    }
    sqlx::query("DELETE FROM checklist_steps WHERE checklist_id = ? AND owner_id = ?").bind(id).bind(owner).execute(&mut *tx).await?;
    insert_steps(&mut tx, id, owner, &new.steps, &kept).await?;
    sqlx::query("UPDATE checklists SET title = ?, intro = ?, work = COALESCE(?, work), version = version + 1, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(&new.title)
        .bind(&new.intro)
        .bind(&new.work)
        .bind(now())
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(kept.values().filter(|m| m.status != "open" || !m.note.is_empty()).count())
}

// ── reading ─────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, sqlx::FromRow)]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub source: String,
    pub work: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub version: i64,
    pub total: i64,
    pub open: i64,
    pub done: i64,
    pub skipped: i64,
    pub missing: i64,
}

impl Summary {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "title": self.title, "source": self.source, "work": self.work,
            "created_at": self.created_at, "updated_at": self.updated_at, "archived_at": self.archived_at,
            "version": self.version,
            "counts": {"total": self.total, "open": self.open, "done": self.done, "skipped": self.skipped, "missing": self.missing},
        })
    }
}

const SUMMARY_SELECT: &str = "SELECT c.id, c.title, c.source, c.work, c.created_at, c.updated_at, c.archived_at, c.version,
        COUNT(s.id) AS total,
        COALESCE(SUM(s.status = 'open'), 0) AS open,
        COALESCE(SUM(s.status = 'done'), 0) AS done,
        COALESCE(SUM(s.status = 'skipped'), 0) AS skipped,
        COALESCE(SUM(s.status = 'missing'), 0) AS missing
   FROM checklists c LEFT JOIN checklist_steps s ON s.checklist_id = c.id AND s.owner_id = c.owner_id
  WHERE c.owner_id = ?";

/// The account's checklists, newest change first, archived ones too.
pub async fn summaries(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Summary>> {
    Ok(sqlx::query_as(AssertSqlSafe(format!("{SUMMARY_SELECT} GROUP BY c.id ORDER BY c.updated_at DESC, c.created_at DESC, c.id")))
        .bind(owner)
        .fetch_all(pool)
        .await?)
}

/// One of the account's checklists, with its counts.
pub async fn summary(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Option<Summary>> {
    Ok(sqlx::query_as(AssertSqlSafe(format!("{SUMMARY_SELECT} AND c.id = ? GROUP BY c.id")))
        .bind(owner)
        .bind(id)
        .fetch_optional(pool)
        .await?)
}

#[derive(Clone, Debug, sqlx::FromRow)]
pub struct Head {
    pub id: String,
    pub title: String,
    pub intro: String,
    pub source: String,
    pub work: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
    pub version: i64,
}

/// A step as read, with its mark and its cards' Oracle ids and images.
#[derive(Clone, Debug)]
pub struct Step {
    pub id: String,
    /// This action's own id: a tick carries it, so it can't land on a step a replace changed.
    pub uid: String,
    pub pos: i64,
    pub section: String,
    pub why: String,
    pub cards: Vec<(Card, Found)>,
    pub status: String,
    pub note: String,
    pub marked_at: Option<String>,
    /// Who made the mark: None for the person, "assistant" for `mark_checklist`.
    pub marked_by: Option<String>,
}

/// What Yama's card data says about a card on a checklist.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Found {
    pub oracle_id: Option<String>,
    pub image: Option<String>,
    /// The pile it sorts to ([`pile_color`]).
    pub color: Option<String>,
}

/// The color a card sorts by, as Bryan's sheets write it: a land is "Land", or "Land (G/U)" with
/// the colors it makes (its color identity); any other card is its colors in WUBRG order ("W",
/// "B/U"), or "C" when it has none. A double-faced card with no colors of its own goes by its
/// identity. `type_line` is the front face's when the card has two.
pub fn pile_color(type_line: &str, colors: &str, identity: &str) -> String {
    let wubrg = |s: &str| "WUBRG".chars().filter(|c| s.contains(*c)).map(String::from).collect::<Vec<_>>().join("/");
    let front = type_line.split(" // ").next().unwrap_or_default();
    if front.split_whitespace().any(|w| w == "Land") {
        let made = wubrg(identity);
        return if made.is_empty() { "Land".into() } else { format!("Land ({made})") };
    }
    let own = if colors.is_empty() { wubrg(identity) } else { wubrg(colors) };
    if own.is_empty() { "C".into() } else { own }
}

impl Step {
    pub fn to_json(&self) -> Value {
        let cards: Vec<Value> = self
            .cards
            .iter()
            .map(|(c, f)| {
                let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
                v["oracle_id"] = json!(f.oracle_id);
                v["image"] = json!(f.image);
                v["color"] = json!(f.color);
                v
            })
            .collect();
        json!({"id": self.id, "uid": self.uid, "pos": self.pos, "section": self.section, "why": self.why, "cards": cards,
               "status": self.status, "note": self.note, "marked_at": self.marked_at, "marked_by": self.marked_by})
    }
}

pub async fn head(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Option<Head>> {
    Ok(sqlx::query_as("SELECT id, title, intro, source, work, created_at, updated_at, archived_at, version FROM checklists WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner)
        .fetch_optional(pool)
        .await?)
}

/// A checklist's steps in order, with their cards found in Yama's card data.
pub async fn steps(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Vec<Step>> {
    #[allow(clippy::type_complexity)]
    let rows: Vec<(String, String, i64, String, String, String, String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT id, uid, pos, section, why, cards, status, note, marked_at, marked_by FROM checklist_steps WHERE checklist_id = ? AND owner_id = ? ORDER BY pos, id",
    )
    .bind(id)
    .bind(owner)
    .fetch_all(pool)
    .await?;
    let parsed: Vec<Vec<Card>> = rows.iter().map(|r| serde_json::from_str(&r.5).unwrap_or_default()).collect();
    let found = find_cards(pool, parsed.iter().flatten()).await?;
    Ok(rows
        .into_iter()
        .zip(parsed)
        .map(|((id, uid, pos, section, why, _, status, note, marked_at, marked_by), cards)| Step {
            id,
            uid,
            pos,
            section,
            why,
            cards: cards
                .into_iter()
                .map(|c| {
                    let f = found.get(&card_key(&c)).cloned().unwrap_or_default();
                    (c, f)
                })
                .collect(),
            status,
            note,
            marked_at,
            marked_by,
        })
        .collect())
}

/// How a card is looked up: its name (ASCII case folded, as card names are matched), set and number.
type CardKey = (String, Option<(String, String)>);

fn card_key(c: &Card) -> CardKey {
    let printing = match (&c.set, &c.number) {
        (Some(s), Some(n)) => Some((s.trim().to_lowercase(), n.trim().to_string())),
        _ => None,
    };
    (c.card.trim().to_ascii_lowercase(), printing)
}

/// Each card's Oracle id and small image, in two queries for the whole checklist: names (any face,
/// any case; real cards before tokens, a card's own name before another's face, then the more
/// played) and printings by set and number (English first). A printing counts when it is of the
/// named card, or when the name isn't known.
async fn find_cards<'a>(pool: &SqlitePool, cards: impl Iterator<Item = &'a Card>) -> AppResult<HashMap<CardKey, Found>> {
    let keys: HashSet<CardKey> = cards.map(card_key).collect();
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let names: Vec<&str> = keys.iter().map(|k| k.0.as_str()).collect::<HashSet<_>>().into_iter().collect();
    let rows: Vec<(String, String, Option<String>, String, String, String)> = sqlx::query_as(
        "SELECT n.name, c.oracle_id, c.image_small, c.type_line, c.colors, c.color_identity FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id
          WHERE n.name IN (SELECT value FROM json_each(?))
          ORDER BY IFNULL(c.layout,'') IN ('token','double_faced_token','art_series'), c.name = n.name COLLATE NOCASE DESC,
                   IFNULL(c.edhrec_rank, 1000000000), c.oracle_id",
    )
    .bind(serde_json::to_string(&names).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?;
    let mut by_name: HashMap<String, (String, Option<String>, String)> = HashMap::new();
    for (name, oracle, image, type_line, colors, identity) in rows {
        by_name.entry(name.to_ascii_lowercase()).or_insert((oracle, image, pile_color(&type_line, &colors, &identity)));
    }
    let pairs: Vec<(&str, &str)> = keys.iter().filter_map(|k| k.1.as_ref().map(|(s, n)| (s.as_str(), n.as_str()))).collect::<HashSet<_>>().into_iter().collect();
    let mut by_printing: HashMap<(String, String), Vec<(String, Option<String>)>> = HashMap::new();
    if !pairs.is_empty() {
        let rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT p.set_code, p.collector_number, p.oracle_id, p.image_small FROM json_each(?) j
               JOIN printings p ON p.set_code = json_extract(j.value, '$[0]') AND p.collector_number = json_extract(j.value, '$[1]')
              ORDER BY (p.lang = 'en') DESC, p.scryfall_id",
        )
        .bind(serde_json::to_string(&pairs).map_err(anyhow::Error::from)?)
        .fetch_all(pool)
        .await?;
        for (set, number, oracle, image) in rows {
            by_printing.entry((set, number)).or_default().push((oracle, image));
        }
    }
    Ok(keys
        .into_iter()
        .map(|key| {
            let named = by_name.get(&key.0);
            let printings = key.1.as_ref().and_then(|p| by_printing.get(p));
            let printing = printings.and_then(|rows| match named {
                Some((oracle, _, _)) => rows.iter().find(|(o, _)| o == oracle),
                None => rows.first(),
            });
            let found = match (named, printing) {
                (Some((oracle, image, color)), Some((_, p_image))) => {
                    Found { oracle_id: Some(oracle.clone()), image: p_image.clone().or_else(|| image.clone()), color: Some(color.clone()) }
                }
                (Some((oracle, image, color)), None) => Found { oracle_id: Some(oracle.clone()), image: image.clone(), color: Some(color.clone()) },
                // Known only by its printing: the picture, but no color without its card.
                (None, Some((oracle, image))) => Found { oracle_id: Some(oracle.clone()), image: image.clone(), color: None },
                (None, None) => Found::default(),
            };
            (key, found)
        })
        .collect())
}

/// A whole checklist as the web app reads it.
pub async fn read(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Value> {
    let h = head(pool, owner, id).await?.ok_or(AppError::NotFound("checklist"))?;
    let steps: Vec<Value> = steps(pool, owner, id).await?.iter().map(Step::to_json).collect();
    Ok(json!({
        "id": h.id, "title": h.title, "intro": h.intro, "source": h.source, "work": h.work,
        "created_at": h.created_at, "updated_at": h.updated_at, "archived_at": h.archived_at, "version": h.version, "steps": steps,
    }))
}

// ── marks ───────────────────────────────────────────────────────────────────

/// What one mark op did.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct MarkResult {
    pub op_id: Option<String>,
    /// applied, duplicate, stale or rejected.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct MarkOp {
    op_id: String,
    step: String,
    /// The step's `uid` when the tick was made; a step a replace has changed since refuses it.
    uid: Option<String>,
    status: String,
    note: String,
    at: DateTime<Utc>,
}

fn parse_op(v: &Value, now: DateTime<Utc>) -> Result<MarkOp, String> {
    if !v.is_object() {
        return Err("a mark op is an object".into());
    }
    let field = |key: &str, max: usize| id_field(v, key, max, "").map_err(|e| e.to_string());
    let op_id = field("op_id", MAX_OP_ID)?.ok_or("op_id is missing")?;
    let step = field("step", MAX_STEP_ID)?.ok_or("step is missing")?;
    let status = text_field(v, "status", 20, "").map_err(|e| e.to_string())?.ok_or("status is missing")?;
    if !STATUSES.contains(&status.as_str()) {
        return Err("status is open, done, skipped or missing".into());
    }
    let note = text_field(v, "note", MAX_NOTE, "").map_err(|e| e.to_string())?.unwrap_or_default();
    let at = text_field(v, "at", 64, "").map_err(|e| e.to_string())?.ok_or("at is missing")?;
    let at = DateTime::parse_from_rfc3339(&at).map_err(|_| "at must be an RFC 3339 time, such as 2026-12-04T18:30:00Z".to_string())?.with_timezone(&Utc);
    let at = if at > now + Duration::minutes(FUTURE_SLACK_MINUTES) { now } else { at };
    // Compared as stored: to the millisecond, so a finer time can't beat a mark it truly follows.
    let at = DateTime::from_timestamp_millis(at.timestamp_millis()).unwrap_or(at);
    let uid = field("uid", MAX_OP_ID)?;
    Ok(MarkOp { op_id, step, uid, status, note, at })
}

/// Apply mark ops to one of the owner's checklists. Last writer wins by `at` (to the millisecond),
/// then by op id (the greater wins a tie); an op older than the step's mark is stale and changes
/// nothing; an op the step has seen (its mark's op, or one of its last [`RECENT_OPS`]) is a
/// duplicate, so a late retry can't win twice; an op for a step the checklist doesn't have, or for a step a
/// replace has changed since (its `uid`), or one that doesn't parse, is rejected while the others
/// still apply. `by` is who made them: None for the person, "assistant" for `mark_checklist`; a
/// mark that wins records it. Returns each op's result and the marks now on every step the ops
/// named that exists. NotFound for another account's checklist.
pub async fn apply_marks(pool: &SqlitePool, owner: &str, id: &str, ops: &[Value], by: Option<&str>) -> AppResult<(Vec<MarkResult>, Vec<Value>)> {
    if ops.is_empty() {
        return Err(bad("ops is empty: send at least one mark"));
    }
    if ops.len() > MAX_MARKS {
        return Err(bad(format!("at most {MAX_MARKS} marks at a time; send the rest in another request")));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM checklists WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    if exists.is_none() {
        return Err(AppError::NotFound("checklist"));
    }
    let out = apply_in(&mut tx, owner, id, ops, by).await?;
    tx.commit().await?;
    Ok(out)
}

/// [`apply_marks`] inside a transaction that has checked the checklist is the owner's.
async fn apply_in(tx: &mut Transaction<'_, Sqlite>, owner: &str, id: &str, ops: &[Value], by: Option<&str>) -> AppResult<(Vec<MarkResult>, Vec<Value>)> {
    let clock = Utc::now();
    let parsed: Vec<(Option<String>, Result<MarkOp, String>)> = ops
        .iter()
        .map(|v| {
            let op_id = v.get("op_id").and_then(|o| match o {
                Value::String(s) => Some(s.chars().take(MAX_OP_ID).collect()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            });
            (op_id, parse_op(v, clock))
        })
        .collect();
    let named: Vec<&str> = parsed.iter().filter_map(|(_, op)| op.as_ref().ok().map(|o| o.step.as_str())).collect();
    #[allow(clippy::type_complexity)]
    let rows: Vec<(String, String, String, Option<String>, Option<String>, String, String, Option<String>)> = sqlx::query_as(
        "SELECT id, status, note, marked_at, marked_op, uid, recent_ops, marked_by FROM checklist_steps
          WHERE checklist_id = ? AND owner_id = ? AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(id)
    .bind(owner)
    .bind(serde_json::to_string(&named).map_err(anyhow::Error::from)?)
    .fetch_all(&mut **tx)
    .await?;
    let mut marks: HashMap<String, Mark> = rows
        .into_iter()
        .map(|(step, status, note, marked_at, marked_op, uid, recent, by)| (step, Mark { status, note, marked_at, marked_op, uid, recent: recent_of(&recent), by }))
        .collect();
    let mut touched: Vec<String> = Vec::new();
    let mut changed: Vec<String> = Vec::new();
    let mut order: Vec<String> = Vec::new();
    let mut results = Vec::with_capacity(parsed.len());
    for (op_id, op) in parsed {
        let op = match op {
            Ok(op) => op,
            Err(error) => {
                results.push(MarkResult { op_id, status: "rejected", error: Some(error) });
                continue;
            }
        };
        let Some(mark) = marks.get_mut(&op.step) else {
            results.push(MarkResult { op_id: Some(op.op_id), status: "rejected", error: Some(format!("this checklist has no step {}", op.step)) });
            continue;
        };
        if !order.contains(&op.step) {
            order.push(op.step.clone());
        }
        // An op this step has seen counts once, whatever has happened since.
        if mark.recent.contains(&op.op_id) || mark.marked_op.as_deref() == Some(op.op_id.as_str()) {
            results.push(MarkResult { op_id: Some(op.op_id), status: "duplicate", error: None });
            continue;
        }
        if let Some(uid) = &op.uid
            && *uid != mark.uid
        {
            results.push(MarkResult {
                op_id: Some(op.op_id),
                status: "rejected",
                error: Some(format!("step {} changed since it was ticked: tick it again", op.step)),
            });
            continue;
        }
        mark.recent.push(op.op_id.clone());
        if mark.recent.len() > RECENT_OPS {
            mark.recent.remove(0);
        }
        if !touched.contains(&op.step) {
            touched.push(op.step.clone());
        }
        let stored = mark.marked_at.as_deref().and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|t| t.with_timezone(&Utc));
        let newer = match stored {
            None => true,
            Some(t) => (op.at, op.op_id.as_str()) > (t, mark.marked_op.as_deref().unwrap_or("")),
        };
        if !newer {
            results.push(MarkResult { op_id: Some(op.op_id), status: "stale", error: None });
            continue;
        }
        mark.status = op.status;
        mark.note = op.note;
        mark.marked_at = Some(op.at.to_rfc3339_opts(SecondsFormat::Millis, true));
        mark.marked_op = Some(op.op_id.clone());
        mark.by = by.map(str::to_string);
        if !changed.contains(&op.step) {
            changed.push(op.step);
        }
        results.push(MarkResult { op_id: Some(op.op_id), status: "applied", error: None });
    }
    for step in &touched {
        let m = &marks[step];
        sqlx::query(
            "UPDATE checklist_steps SET status = ?, note = ?, marked_at = ?, marked_op = ?, recent_ops = ?, marked_by = ? WHERE checklist_id = ? AND owner_id = ? AND id = ?",
        )
        .bind(&m.status)
        .bind(&m.note)
        .bind(&m.marked_at)
        .bind(&m.marked_op)
        .bind(serde_json::to_string(&m.recent).map_err(anyhow::Error::from)?)
        .bind(&m.by)
        .bind(id)
        .bind(owner)
        .bind(step)
        .execute(&mut **tx)
        .await?;
    }
    let at = now();
    if !changed.is_empty() {
        sqlx::query("UPDATE checklists SET updated_at = ? WHERE id = ? AND owner_id = ?").bind(&at).bind(id).bind(owner).execute(&mut **tx).await?;
    }
    let steps = order
        .iter()
        .map(|step| {
            let m = &marks[step];
            let mut v = json!({"id": step, "uid": m.uid, "status": m.status, "note": m.note, "marked_at": m.marked_at});
            // Left out for the person's own (most) marks.
            if let Some(by) = &m.by {
                v["marked_by"] = json!(by);
            }
            v
        })
        .collect();
    Ok((results, steps))
}

/// Which of a checklist's steps an assistant marks (`mark_checklist`).
pub enum Chosen<'a> {
    /// These steps, by id.
    Steps(&'a [String]),
    /// Every step still open.
    AllOpen,
}

/// What [`assistant_marks`] did.
#[derive(Debug, PartialEq)]
pub struct Marked {
    /// Steps whose mark it set.
    pub applied: Vec<String>,
    /// Steps it named that already carried exactly that mark and note (nothing to do).
    pub unchanged: Vec<String>,
    /// Steps whose tick is timed after now (a device clock running ahead): the tick stands.
    pub kept: Vec<String>,
}

/// Mark steps of one of the owner's checklists for them, as an assistant: the person said the
/// physical work is finished. Each step gets the mark through the same last-writer-wins path as
/// a tick, timed now and recorded as the assistant's, so it survives a replace just as a tick
/// does and a tick made after it wins. `note` replaces the step's note; None keeps it. Refused
/// whole, before anything changes, when a named step isn't on the checklist. NotFound for another
/// account's checklist.
pub async fn assistant_marks(pool: &SqlitePool, owner: &str, id: &str, chosen: Chosen<'_>, status: &str, note: Option<&str>) -> AppResult<Marked> {
    if !STATUSES.contains(&status) {
        return Err(bad("mark is open, done, skipped or missing"));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM checklists WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    if exists.is_none() {
        return Err(AppError::NotFound("checklist"));
    }
    let rows: Vec<(String, String, String)> = sqlx::query_as("SELECT id, status, note FROM checklist_steps WHERE checklist_id = ? AND owner_id = ? ORDER BY pos, id")
        .bind(id)
        .bind(owner)
        .fetch_all(&mut *tx)
        .await?;
    let by_id: HashMap<&str, (&str, &str)> = rows.iter().map(|(s, st, n)| (s.as_str(), (st.as_str(), n.as_str()))).collect();
    let named: Vec<&str> = match chosen {
        Chosen::Steps(list) => {
            let mut seen = HashSet::new();
            let unknown: Vec<&str> = list.iter().map(String::as_str).filter(|s| !by_id.contains_key(s)).collect();
            if !unknown.is_empty() {
                let shown: Vec<String> = unknown.iter().take(20).map(|s| format!("\"{s}\"")).collect();
                let more = if unknown.len() > 20 { format!(" and {} more", unknown.len() - 20) } else { String::new() };
                return Err(bad(format!(
                    "This checklist has no step {}{more}; nothing was marked. get_checklist lists its steps and their ids.",
                    shown.join(", ")
                )));
            }
            list.iter().map(String::as_str).filter(|s| seen.insert(*s)).collect()
        }
        // Every open step, however many: a checklist holds at most MAX_STEPS, one transaction.
        Chosen::AllOpen => rows.iter().filter(|(_, st, _)| st == "open").map(|(s, _, _)| s.as_str()).collect(),
    };
    let at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut unchanged = Vec::new();
    let mut ops = Vec::new();
    for step in named {
        let (was, old_note) = by_id[step];
        let note = note.unwrap_or(old_note);
        if was == status && old_note == note {
            unchanged.push(step.to_string());
            continue;
        }
        ops.push(json!({"op_id": format!("assistant-{}", new_id()), "step": step, "status": status, "note": note, "at": at}));
    }
    let mut applied = Vec::new();
    let mut kept = Vec::new();
    if !ops.is_empty() {
        let (results, _) = apply_in(&mut tx, owner, id, &ops, Some("assistant")).await?;
        for (op, r) in ops.iter().zip(results) {
            let step = op["step"].as_str().unwrap_or_default().to_string();
            match r.status {
                "applied" => applied.push(step),
                "stale" => kept.push(step),
                _ => return Err(bad(r.error.unwrap_or_else(|| format!("step {step} couldn't be marked")))),
            }
        }
    }
    tx.commit().await?;
    Ok(Marked { applied, unchanged, kept })
}

// ── routes ──────────────────────────────────────────────────────────────────

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    let list: Vec<Value> = summaries(&st.pool, &user.id).await?.iter().map(Summary::to_json).collect();
    Ok(Json(json!({ "checklists": list })))
}

async fn create_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    if !body.is_object() {
        return Err(bad("a checklist is an object with a title and steps"));
    }
    let op_id = id_field(&body, "op_id", MAX_OP_ID, "")?;
    // A retry gets the checklist the first call made, before anything else is checked.
    if let Some(op) = &op_id
        && let Some(id) = by_op(&st.pool, &user.id, op).await?
    {
        return Ok(Json(read(&st.pool, &user.id, &id).await?));
    }
    let source = match text_field(&body, "source", 20, "")?.as_deref() {
        None | Some("app") => "app",
        Some("swap_sheet") => "swap_sheet",
        Some(_) => return Err(bad("source is app or swap_sheet")),
    };
    let new = parse_new(&body)?;
    st.limits.deck_writes.check_user(&user)?;
    let (id, _) = create(&st.pool, &user.id, &new, source, op_id.as_deref()).await?;
    Ok(Json(read(&st.pool, &user.id, &id).await?))
}

async fn get_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    Ok(Json(read(&st.pool, &user.id, &id).await?))
}

async fn marks_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let ops = match body.get("ops") {
        Some(Value::Array(ops)) => ops,
        _ => return Err(bad("ops must be a list of marks")),
    };
    st.limits.checklist_marks.check_user(&user)?;
    let (results, steps) = apply_marks(&st.pool, &user.id, &id, ops, None).await?;
    Ok(Json(json!({ "results": results, "steps": steps })))
}

async fn patch_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    if !body.is_object() {
        return Err(bad("send title or archived"));
    }
    let title = match body.get("title") {
        None => None,
        Some(_) => Some(text_field(&body, "title", MAX_TITLE, "")?.ok_or_else(|| bad("title can't be blank"))?),
    };
    let archived = match body.get("archived") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(bad("archived must be true or false")),
    };
    let at = now();
    let done = sqlx::query(
        "UPDATE checklists SET title = COALESCE(?, title),
                archived_at = CASE WHEN ? IS NULL THEN archived_at WHEN ? THEN COALESCE(archived_at, ?) ELSE NULL END,
                updated_at = ?
          WHERE id = ? AND owner_id = ?",
    )
    .bind(&title)
    .bind(archived)
    .bind(archived)
    .bind(&at)
    .bind(&at)
    .bind(&id)
    .bind(&user.id)
    .execute(&st.pool)
    .await?;
    if done.rows_affected() == 0 {
        return Err(AppError::NotFound("checklist"));
    }
    let s = summary(&st.pool, &user.id, &id).await?.ok_or(AppError::NotFound("checklist"))?;
    Ok(Json(s.to_json()))
}

/// Delete one of the owner's checklists and its steps. False when they have no such checklist.
pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM checklist_steps WHERE checklist_id = ? AND owner_id = ?").bind(id).bind(owner).execute(&mut *tx).await?;
    let gone = sqlx::query("DELETE FROM checklists WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(&mut *tx).await?.rows_affected();
    tx.commit().await?;
    Ok(gone > 0)
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("checklist"));
    }
    Ok(Json(json!({ "ok": true })))
}
