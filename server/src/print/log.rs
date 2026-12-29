//! The print log: each PDF made for printing, what it held and how, with the owner's note and
//! verdict afterwards ("Fronts came out 1 mm low", reprint or good), and each cut tried on it with
//! the cutting machine's settings and whether it went through (8 Dec 2026). The browser writes an
//! entry when a PDF is made, under an id it chooses, so a retried write lands once; a cut has its
//! own id too. Private to the owner; an entry keeps its project's name when the project goes.

use super::{bad, text};
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, Query, State};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqlitePool;

/// Entries an account keeps: the oldest go.
pub const MAX_ENTRIES: i64 = 5000;
/// "alignment" is a duplex test sheet: the calibration sheet since 13 Dec 2026, the alignment test before.
pub const MODES: &[&str] = &["fronts", "duplex", "backs", "alignment"];
pub const OUTCOMES: &[&str] = &["good", "reprint"];
/// Whether a cut went through: every card, only some of it, or not at all.
pub const CUT_RESULTS: &[&str] = &["through", "partly", "not_through"];
/// Cuts one entry keeps: past it, the oldest go.
pub const MAX_CUTS: usize = 20;
const NOTE_MAX: usize = 1000;
const CUT_NOTE_MAX: usize = 300;

pub fn router() -> Router<AppState> {
    use axum::routing::{get, put};
    Router::new().route("/api/print/log", get(list_route)).route("/api/print/log/{id}", put(put_route).delete(delete_route))
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    project_id: Option<String>,
    project_name: String,
    profile_name: Option<String>,
    mode: String,
    sheets: i64,
    cards: i64,
    pages: Option<String>,
    dpi: Option<i64>,
    printer: String,
    outcome: Option<String>,
    note: String,
    cuts: String,
    printed_at: String,
}

impl Row {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id, "project_id": self.project_id, "project_name": self.project_name, "profile_name": self.profile_name,
            "mode": self.mode, "sheets": self.sheets, "cards": self.cards, "pages": self.pages, "dpi": self.dpi,
            "printer": self.printer, "outcome": self.outcome, "note": self.note, "cuts": serde_json::from_str::<Value>(&self.cuts).unwrap_or_else(|_| json!([])),
            "printed_at": self.printed_at,
        })
    }
}

const COLUMNS: &str = "id, project_id, project_name, profile_name, mode, sheets, cards, pages, dpi, printer, outcome, note, cuts, printed_at";

/// The account's log, newest first; one project's when `project` is given. `before` (a printed_at
/// and id from the last page, "<at>|<id>") pages on.
pub async fn list(pool: &SqlitePool, owner: &str, project: Option<&str>, limit: i64, before: Option<(&str, &str)>) -> AppResult<Vec<Value>> {
    let (at, id) = before.unwrap_or(("\u{10ffff}", ""));
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM print_log WHERE owner_id = ? AND (? IS NULL OR project_id = ?) AND (printed_at < ? OR (printed_at = ? AND id < ?))
         ORDER BY printed_at DESC, id DESC LIMIT ?"
    )))
    .bind(owner)
    .bind(project)
    .bind(project)
    .bind(at)
    .bind(at)
    .bind(if id.is_empty() { "\u{10ffff}" } else { id })
    .bind(limit.clamp(1, 500))
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(Row::to_json).collect())
}

fn is_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn note_text(v: &Value) -> Option<String> {
    let s: String = v.as_str()?.chars().filter(|c| *c == '\n' || !c.is_control()).take(NOTE_MAX).collect();
    Some(s.trim().to_string())
}

/// A cut tried, as stored: its id, the machine's settings (each in Silhouette Studio's range, null
/// when not given, as `cleanSettings` keeps them), whether it went through and a short note.
pub fn clean_cut(v: &Value, at: &str) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("cut: an object"))?;
    let id = o.get("id").and_then(Value::as_str).filter(|i| is_id(i)).ok_or_else(|| bad("cut.id: 8 to 64 letters, digits, - or _"))?;
    let result = o.get("result").and_then(Value::as_str).filter(|r| CUT_RESULTS.contains(r)).ok_or_else(|| bad("cut.result: through, partly or not_through"))?;
    let setting = |k: &str, hi: f64| -> AppResult<Value> {
        match o.get(k) {
            None | Some(Value::Null) => Ok(Value::Null),
            Some(n) => n.as_f64().filter(|n| n.is_finite() && (1.0..=hi).contains(n)).map(|n| json!(n.round() as i64)).ok_or_else(|| bad(format!("cut.{k}: a whole number from 1 to {hi}"))),
        }
    };
    let material: String = o.get("material").and_then(Value::as_str).unwrap_or("").chars().filter(|c| !c.is_control()).take(32).collect();
    let note: String = o.get("note").and_then(Value::as_str).unwrap_or("").chars().filter(|c| !c.is_control()).take(CUT_NOTE_MAX).collect();
    Ok(json!({
        "id": id, "at": at, "material": material.trim(), "depth": setting("depth", 10.0)?, "force": setting("force", 50.0)?,
        "speed": setting("speed", 30.0)?, "passes": setting("passes", 10.0)?, "result": result, "note": note.trim(),
    }))
}

/// The entry's cuts with `cut` added, or put in place of the one with its id (a retried write),
/// less `remove` (a cut's id); the newest MAX_CUTS kept.
fn with_cut(stored: &str, cut: Option<Value>, remove: Option<&str>) -> String {
    let mut cuts: Vec<Value> = serde_json::from_str(stored).unwrap_or_default();
    if let Some(r) = remove {
        cuts.retain(|c| c["id"] != r);
    }
    if let Some(c) = cut {
        match cuts.iter_mut().find(|x| x["id"] == c["id"]) {
            Some(same) => {
                // Sent again: its settings and result change; when it was tried stays.
                let at = same["at"].clone();
                *same = c;
                same["at"] = at;
            }
            None => cuts.push(c),
        }
    }
    let skip = cuts.len().saturating_sub(MAX_CUTS);
    Value::Array(cuts.into_iter().skip(skip).collect()).to_string()
}

/// Write an entry, or change one's note and outcome. A new entry names its project (it must be
/// the owner's), what it printed and how; sent again, an existing entry changes only its note
/// and outcome. Either way `cut` adds a cut tried (or, with a cut's id it has, puts it in that
/// one's place) and `remove_cut` takes one away by its id.
pub async fn put(pool: &SqlitePool, owner: &str, id: &str, v: &Value) -> AppResult<Value> {
    if !is_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let cut = match v.get("cut") {
        None | Some(Value::Null) => None,
        Some(c) => Some(clean_cut(c, &at)?),
    };
    let remove_cut = match v.get("remove_cut") {
        None | Some(Value::Null) => None,
        Some(r) => Some(r.as_str().filter(|r| is_id(r)).ok_or_else(|| bad("remove_cut: a cut's id"))?),
    };
    let outcome = match v.get("outcome") {
        None | Some(Value::Null) => None,
        Some(o) => Some(o.as_str().filter(|o| OUTCOMES.contains(o)).ok_or_else(|| bad("outcome: good or reprint"))?.to_string()),
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let found: Option<(String,)> = sqlx::query_as("SELECT owner_id FROM print_log WHERE id = ?").bind(id).fetch_optional(&mut *tx).await?;
    match found {
        Some((o,)) if o != owner => return Err(AppError::NotFound("print log entry")),
        Some(_) => {
            if let Some(note) = v.get("note").and_then(note_text) {
                sqlx::query("UPDATE print_log SET note = ? WHERE id = ? AND owner_id = ?").bind(note).bind(id).bind(owner).execute(&mut *tx).await?;
            }
            if v.get("outcome").is_some() {
                sqlx::query("UPDATE print_log SET outcome = ? WHERE id = ? AND owner_id = ?").bind(&outcome).bind(id).bind(owner).execute(&mut *tx).await?;
            }
            if cut.is_some() || remove_cut.is_some() {
                let (stored,): (String,) = sqlx::query_as("SELECT cuts FROM print_log WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_one(&mut *tx).await?;
                sqlx::query("UPDATE print_log SET cuts = ? WHERE id = ? AND owner_id = ?").bind(with_cut(&stored, cut, remove_cut)).bind(id).bind(owner).execute(&mut *tx).await?;
            }
        }
        None => {
            let mode = v.get("mode").and_then(Value::as_str).filter(|m| MODES.contains(m)).ok_or_else(|| bad("mode: fronts, duplex, backs or alignment"))?;
            let project_id = v.get("project_id").and_then(Value::as_str);
            let project_name = match project_id {
                Some(p) => {
                    let found: Option<(String,)> = sqlx::query_as("SELECT name FROM print_projects WHERE id = ? AND owner_id = ?").bind(p).bind(owner).fetch_optional(&mut *tx).await?;
                    found.ok_or(AppError::NotFound("print project"))?.0
                }
                None => v.get("project_name").and_then(|n| text(n, 200)).unwrap_or_else(|| "Proxies".into()),
            };
            let count = |k: &str| v.get(k).and_then(Value::as_i64).unwrap_or(0).clamp(0, 1_000_000);
            sqlx::query(
                "INSERT INTO print_log (id, owner_id, project_id, project_name, profile_name, mode, sheets, cards, pages, dpi, printer, outcome, note, cuts, printed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(owner)
            .bind(project_id)
            .bind(project_name)
            .bind(v.get("profile_name").and_then(|n| text(n, 80)))
            .bind(mode)
            .bind(count("sheets"))
            .bind(count("cards"))
            .bind(v.get("pages").and_then(|p| text(p, 200)))
            .bind(v.get("dpi").and_then(Value::as_i64).filter(|d| (1..=10_000).contains(d)))
            .bind(v.get("printer").and_then(|p| text(p, 120)).unwrap_or_default())
            .bind(&outcome)
            .bind(v.get("note").and_then(note_text).unwrap_or_default())
            .bind(with_cut("[]", cut, None))
            .bind(&at)
            .execute(&mut *tx)
            .await?;
            // Past the cap, the oldest go.
            sqlx::query(
                "DELETE FROM print_log WHERE owner_id = ?1 AND id IN (SELECT id FROM print_log WHERE owner_id = ?1 ORDER BY printed_at DESC, id DESC LIMIT -1 OFFSET ?2)",
            )
            .bind(owner)
            .bind(MAX_ENTRIES)
            .execute(&mut *tx)
            .await?;
        }
    }
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_log WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(row.to_json())
}

pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    Ok(sqlx::query("DELETE FROM print_log WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(pool).await?.rows_affected() > 0)
}

#[derive(Deserialize)]
struct ListQuery {
    project: Option<String>,
    limit: Option<i64>,
    before: Option<String>,
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    let limit = q.limit.unwrap_or(100).clamp(1, 200);
    let before = q.before.as_deref().and_then(|b| b.split_once('|'));
    let entries = list(&st.pool, &user.id, q.project.as_deref(), limit + 1, before).await?;
    let more = entries.len() as i64 > limit;
    let entries: Vec<Value> = entries.into_iter().take(limit as usize).collect();
    let next = if more { entries.last().map(|e| format!("{}|{}", e["printed_at"].as_str().unwrap_or(""), e["id"].as_str().unwrap_or(""))) } else { None };
    // How often it was printed (alignment tests aside) and when last, over the whole log.
    let (printed, last): (i64, Option<String>) = sqlx::query_as(
        "SELECT COUNT(*), MAX(printed_at) FROM print_log WHERE owner_id = ? AND (? IS NULL OR project_id = ?) AND mode != 'alignment'",
    )
    .bind(&user.id)
    .bind(q.project.as_deref())
    .bind(q.project.as_deref())
    .fetch_one(&st.pool)
    .await?;
    // Cut files on their computer whose offset has changed since: with the newest entries only.
    let old = if q.before.is_none() { super::cut_files::out_of_date(&st.pool, &user.id, q.project.as_deref()).await? } else { vec![] };
    Ok(Json(json!({"entries": entries, "next": next, "printed": printed, "last_printed": last, "old_cut_files": old})))
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(put(&st.pool, &user.id, &id, &body).await?))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("print log entry"));
    }
    Ok(Json(json!({"deleted": id})))
}
