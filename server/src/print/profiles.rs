//! Print profiles: named sheet settings for a printer and its paper, with the printer's own
//! settings in the owner's words (Bryan, 7 Dec 2026: "store and save printing profiles ... guides
//! and settings that I can save for prints ... as well as printer settings"). One may be the
//! account's default, which new projects start with; the defaults saved before profiles became
//! "My defaults" (migration 0112).

use super::{bad, clean_settings, text};
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, State};
use axum::{Json, Router};
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;

/// Profiles one account may keep.
pub const MAX_PROFILES: i64 = 50;
const NAME_MAX: usize = 80;
const PRINTER_MAX: usize = 120;
const NOTES_MAX: usize = 2000;

pub fn router() -> Router<AppState> {
    use axum::routing::get;
    Router::new()
        .route("/api/print/profiles", get(list_route))
        .route("/api/print/profiles/{id}", axum::routing::put(put_route).patch(patch_route).delete(delete_route))
        .route("/api/print/profiles/{id}/calibration", axum::routing::post(add_calibration_route))
        .route("/api/print/profiles/{id}/calibration/{record}", axum::routing::put(skip_calibration_route).delete(remove_calibration_route))
        .route("/api/print/profiles/{id}/cuts", axum::routing::post(add_cut_route))
        .route("/api/print/profiles/{id}/cuts/{record}", axum::routing::put(skip_cut_route).delete(remove_cut_route))
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    name: String,
    settings: String,
    printer: String,
    paper: String,
    notes: String,
    is_default: bool,
    calibration_log: String,
    cut_log: String,
    created_at: String,
    updated_at: String,
}

impl Row {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "printer": self.printer, "paper": self.paper, "notes": self.notes,
            "default": self.is_default, "created_at": self.created_at, "updated_at": self.updated_at,
            "settings": serde_json::from_str::<Value>(&self.settings).unwrap_or_else(|_| json!({})),
            "calibration_log": serde_json::from_str::<Value>(&self.calibration_log).unwrap_or_else(|_| json!([])),
            "cut_log": serde_json::from_str::<Value>(&self.cut_log).unwrap_or_else(|_| json!([])),
        })
    }
}

const COLUMNS: &str = "id, name, settings, printer, paper, notes, is_default, calibration_log, cut_log, created_at, updated_at";

/// The account's profiles, the default first, then by name.
pub async fn list(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Value>> {
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE owner_id = ? ORDER BY is_default DESC, name COLLATE NOCASE, id")))
        .bind(owner)
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(Row::to_json).collect())
}

/// The settings a new project starts with: the default profile's, naming it (`profileId`, so the
/// print log names the profile even if another later has the same settings), else none (Yama's own).
pub async fn default_settings(pool: &SqlitePool, owner: &str) -> AppResult<Option<Value>> {
    let found: Option<(String, String)> = sqlx::query_as("SELECT id, settings FROM print_profiles WHERE owner_id = ? AND is_default = 1").bind(owner).fetch_optional(pool).await?;
    Ok(found.and_then(|(id, s)| {
        let mut v: Value = serde_json::from_str(&s).ok()?;
        if let Some(o) = v.as_object_mut()
            && id.len() <= 32
        {
            o.insert("profileId".into(), json!(id));
        }
        Some(v)
    }))
}

/// A profile as sent.
pub struct Profile {
    pub name: String,
    pub settings: Value,
    pub printer: String,
    pub paper: String,
    pub notes: String,
    pub default: bool,
}

fn words(v: Option<&Value>, max: usize) -> String {
    v.and_then(|v| text(v, max)).unwrap_or_default()
}

impl Profile {
    pub fn from_json(v: &Value) -> AppResult<Self> {
        let name = v.get("name").and_then(|n| text(n, NAME_MAX)).ok_or_else(|| bad("A profile needs a name."))?;
        let notes: String = v.get("notes").and_then(Value::as_str).unwrap_or("").chars().filter(|c| *c == '\n' || !c.is_control()).take(NOTES_MAX).collect();
        Ok(Self {
            name,
            settings: clean_settings(v.get("settings"))?,
            printer: words(v.get("printer"), PRINTER_MAX),
            paper: words(v.get("paper"), PRINTER_MAX),
            notes: notes.trim().to_string(),
            default: v.get("default").and_then(Value::as_bool).unwrap_or(false),
        })
    }
}

fn is_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

const OP_KIND: &str = "print_profile.create";

fn op_key(op_id: &str) -> String {
    format!("print_profile:{op_id}")
}

/// Check if an MCP create `op_id` was already applied for `owner`. Returns `Ok(Some(profile))`
/// (the current stored row, or the recorded snapshot if deleted) when `request_hash` matches,
/// or `Conflict` if reused for a different call.
pub async fn check_op_receipt(pool: &SqlitePool, owner: &str, id: &str, op_id: &str, request_hash: &str) -> AppResult<Option<Value>> {
    let key = op_key(op_id);
    let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE owner_id = ? AND op_id = ?")
        .bind(owner)
        .bind(&key)
        .fetch_optional(pool)
        .await?;
    let Some((kind, payload)) = done else { return Ok(None) };
    let rec: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
    if kind != OP_KIND || rec["hash"].as_str() != Some(request_hash) {
        return Err(AppError::Conflict("That op_id was already used for a different print profile.".into()));
    }
    let current: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_optional(pool)
        .await?;
    Ok(Some(current.map(|r| r.to_json()).unwrap_or_else(|| rec["saved"].clone())))
}

/// Make or replace a profile (its id is the client's). Making one the default takes that from any other.
pub async fn put(pool: &SqlitePool, owner: &str, id: &str, p: &Profile) -> AppResult<Value> {
    put_with_op(pool, owner, id, p, None, "").await.map(|(saved, _)| saved)
}

/// Make or replace a profile with an optional idempotency receipt recorded in `applied_ops` inside
/// the same transaction. Returns `(profile_json, replayed)`. Reusing `op_id` for a different
/// `request_hash` returns `Conflict`; an identical retry returns the current stored profile (or the
/// recorded snapshot if deleted) without overwriting later edits.
pub async fn put_with_op(pool: &SqlitePool, owner: &str, id: &str, p: &Profile, op_id: Option<&str>, request_hash: &str) -> AppResult<(Value, bool)> {
    if !is_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(op) = op_id {
        let key = op_key(op);
        let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE owner_id = ? AND op_id = ?")
            .bind(owner)
            .bind(&key)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some((kind, payload)) = done {
            let rec: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
            if kind != OP_KIND || rec["hash"].as_str() != Some(request_hash) {
                return Err(AppError::Conflict("That op_id was already used for a different print profile.".into()));
            }
            let current: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?")))
                .bind(id)
                .bind(owner)
                .fetch_optional(&mut *tx)
                .await?;
            return Ok((current.map(|r| r.to_json()).unwrap_or_else(|| rec["saved"].clone()), true));
        }
    }
    let found: Option<(String,)> = sqlx::query_as("SELECT owner_id FROM print_profiles WHERE id = ?").bind(id).fetch_optional(&mut *tx).await?;
    match found {
        Some((o,)) if o != owner => return Err(AppError::NotFound("print profile")),
        Some(_) => {}
        None => {
            let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM print_profiles WHERE owner_id = ?").bind(owner).fetch_one(&mut *tx).await?;
            if n >= MAX_PROFILES {
                return Err(bad(format!("You have {MAX_PROFILES} print profiles, the most an account keeps. Delete one first.")));
            }
        }
    }
    if p.default {
        sqlx::query("UPDATE print_profiles SET is_default = 0 WHERE owner_id = ? AND id != ?").bind(owner).bind(id).execute(&mut *tx).await?;
    }
    sqlx::query(
        "INSERT INTO print_profiles (id, owner_id, name, settings, printer, paper, notes, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, settings = excluded.settings, printer = excluded.printer, paper = excluded.paper,
           notes = excluded.notes, is_default = excluded.is_default, updated_at = excluded.updated_at",
    )
    .bind(id)
    .bind(owner)
    .bind(&p.name)
    .bind({
        // A profile is the settings, never a pointer to a profile (a project's settings name theirs).
        let mut settings = p.settings.clone();
        if let Some(o) = settings.as_object_mut() {
            o.remove("profileId");
        }
        settings.to_string()
    })
    .bind(&p.printer)
    .bind(&p.paper)
    .bind(&p.notes)
    .bind(p.default)
    .bind(&at)
    .bind(&at)
    .execute(&mut *tx)
    .await?;
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    let saved = row.to_json();
    if let Some(op) = op_id {
        let key = op_key(op);
        let payload = json!({"hash": request_hash, "saved": saved});
        sqlx::query("INSERT INTO applied_ops (owner_id, op_id, device_id, kind, payload, applied_at) VALUES (?, ?, NULL, ?, ?, ?)")
            .bind(owner)
            .bind(&key)
            .bind(OP_KIND)
            .bind(payload.to_string())
            .bind(&at)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok((saved, false))
}

/// Partial updates to apply atomically to an existing profile inside `BEGIN IMMEDIATE`.
pub struct ProfilePatch {
    pub name: Option<String>,
    pub printer: Option<String>,
    pub paper: Option<String>,
    pub notes: Option<String>,
    pub default: Option<bool>,
    pub settings: Map<String, Value>,
}

impl ProfilePatch {
    /// What a page changes: any of the profile's words, its default and its settings; the rest stays as it is.
    fn from_json(body: &Value) -> AppResult<Self> {
        let words = |key: &str| match body.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => v.as_str().map(|s| Some(s.to_string())).ok_or_else(|| bad(format!("{key}: text"))),
        };
        let default = match body.get("default") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_bool().ok_or_else(|| bad("default: true or false"))?),
        };
        let settings = match body.get("settings") {
            None | Some(Value::Null) => Map::new(),
            Some(v) => v.as_object().cloned().ok_or_else(|| bad("settings: the ones to change"))?,
        };
        let p = ProfilePatch { name: words("name")?, printer: words("printer")?, paper: words("paper")?, notes: words("notes")?, default, settings };
        if p.name.is_none() && p.printer.is_none() && p.paper.is_none() && p.notes.is_none() && p.default.is_none() && p.settings.is_empty() {
            return Err(bad("Nothing to change: give a name, printer, paper, notes, default or settings"));
        }
        Ok(p)
    }
}

/// Read, merge and update an existing profile inside one `BEGIN IMMEDIATE` transaction so
/// concurrent saves (such as `record_print_calibration`) are never overwritten by a stale read.
pub async fn patch(pool: &SqlitePool, owner: &str, id: &str, p: &ProfilePatch) -> AppResult<Value> {
    if !is_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound("print profile"))?;
    let mut settings = serde_json::from_str::<Value>(&current.settings).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default();
    for (k, v) in &p.settings {
        settings.insert(k.clone(), v.clone());
    }
    settings.remove("profileId");
    let merged = Profile::from_json(&json!({
        "name": p.name.as_deref().unwrap_or(&current.name),
        "printer": p.printer.as_deref().unwrap_or(&current.printer),
        "paper": p.paper.as_deref().unwrap_or(&current.paper),
        "notes": p.notes.as_deref().unwrap_or(&current.notes),
        "default": p.default.unwrap_or(current.is_default),
        "settings": Value::Object(settings),
    }))?;
    if merged.default {
        sqlx::query("UPDATE print_profiles SET is_default = 0 WHERE owner_id = ? AND id != ?").bind(owner).bind(id).execute(&mut *tx).await?;
    }
    sqlx::query("UPDATE print_profiles SET name = ?, settings = ?, printer = ?, paper = ?, notes = ?, is_default = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(&merged.name)
        .bind(merged.settings.to_string())
        .bind(&merged.printer)
        .bind(&merged.paper)
        .bind(&merged.notes)
        .bind(merged.default)
        .bind(&at)
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(row.to_json())
}

pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    Ok(sqlx::query("DELETE FROM print_profiles WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(pool).await?.rows_affected() > 0)
}

/// The old "Save as my defaults": the default profile's settings, made as "My defaults" when
/// there is none; `None` leaves the account with no default.
pub async fn set_defaults(pool: &SqlitePool, owner: &str, settings: Option<Value>) -> AppResult<Option<Value>> {
    let Some(settings) = settings else {
        sqlx::query("UPDATE print_profiles SET is_default = 0 WHERE owner_id = ?").bind(owner).execute(pool).await?;
        return Ok(None);
    };
    let current: Option<(String, String, String, String, String)> =
        sqlx::query_as("SELECT id, name, printer, paper, notes FROM print_profiles WHERE owner_id = ? AND is_default = 1").bind(owner).fetch_optional(pool).await?;
    let (id, name, printer, paper, notes) = current.unwrap_or_else(|| (uuid::Uuid::new_v4().simple().to_string(), "My defaults".into(), String::new(), String::new(), String::new()));
    let saved = put(pool, owner, &id, &Profile { name, settings, printer, paper, notes, default: true }).await?;
    Ok(Some(saved["settings"].clone()))
}

// ── the calibration log: every calibration sheet read for this printer and paper ──

/// Sheets one profile's log keeps: the newest (packages/core types.ts `MAX_CALIBRATION_LOG`).
pub const MAX_CALIBRATION_LOG: usize = 100;
const CALIBRATION_NOTE_MAX: usize = 500;
const CALIBRATION_PAPER_MAX: usize = 120;
/// Four scales a card, for the most cards a sheet lays out (a project's empty slots stop at 400).
const READINGS_MAX: usize = 1600;

/// How a sheet is turned over for its backs (packages/core backFit.ts `SHEET_TURNS`).
pub const SHEET_TURNS: [&str; 4] = ["long", "short", "hand", "hand-same"];

/// Whether a sheet was fed the way a profile's settings feed, so its reading applies (core
/// `fedLike`). One that doesn't say was read before same end first existed, so it counts for every
/// other way. A setting the profile doesn't hold is Yama's default.
pub fn fed_like(record: &Value, settings: &Value) -> bool {
    let flip = settings["flip"].as_str().unwrap_or("long");
    match record.get("fed").filter(|f| !f.is_null()) {
        Some(fed) => fed["flip"].as_str() == Some(flip) && fed["landscape"] == json!(settings["landscape"] == true),
        None => flip != "hand-same",
    }
}

/// A number in range, or a refusal naming the field.
fn number(v: Option<&Value>, what: &str, limit: f64) -> AppResult<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite() && n.abs() <= limit).ok_or_else(|| bad(format!("{what}: a number from -{limit} to {limit}")))
}

/// Turn the backs, Backs right and Backs down as a record holds them. A sheet's own reading may
/// say more than the settings allow (±3°, ±50 mm), so it is checked against wider bounds.
fn back_fit(v: Option<&Value>, what: &str) -> AppResult<Value> {
    let o = v.and_then(Value::as_object).ok_or_else(|| bad(format!("{what}: an object with backRotate, backOffsetX and backOffsetY")))?;
    Ok(json!({
        "backRotate": number(o.get("backRotate"), &format!("{what}.backRotate"), 10.0)?,
        "backOffsetX": number(o.get("backOffsetX"), &format!("{what}.backOffsetX"), 100.0)?,
        "backOffsetY": number(o.get("backOffsetY"), &format!("{what}.backOffsetY"), 100.0)?,
    }))
}

fn is_record_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// One calibration sheet's record as stored (packages/core types.ts `CalibrationRecord`). Refuses
/// anything malformed rather than guessing: the page and the MCP both write Yama's own shape.
pub fn clean_calibration_record(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("a calibration record is an object"))?;
    let date = o.get("date").and_then(Value::as_str).unwrap_or("");
    let b = date.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return Err(bad("date: YYYY-MM-DD"));
    }
    let mut printed = back_fit(o.get("printedWith"), "printedWith")?;
    let corrected = match o.get("printedWith").and_then(|p| p.get("corrected")) {
        None | Some(Value::Null) => true,
        Some(Value::Bool(c)) => *c,
        Some(_) => return Err(bad("printedWith.corrected: true or false")),
    };
    printed["corrected"] = json!(corrected);
    let mut readings = Map::new();
    match o.get("readings") {
        None | Some(Value::Null) => {}
        Some(Value::Object(r)) if r.len() <= READINGS_MAX => {
            for (k, val) in r {
                let ok_key = k.split_once('-').is_some_and(|(card, edge)| (1..=3).contains(&card.len()) && card.bytes().all(|c| c.is_ascii_digit()) && ["top", "bottom", "left", "right"].contains(&edge));
                if !ok_key {
                    return Err(bad(format!("readings.{k}: Yama's scales are named <card>-<edge>, like 1-top")));
                }
                readings.insert(k.clone(), json!(number(Some(val), &format!("readings.{k}"), 100.0)?));
            }
        }
        Some(_) => return Err(bad(format!("readings: an object of at most {READINGS_MAX} scale readings"))),
    }
    let spread = number(o.get("spread"), "spread", 100.0)?;
    if spread < 0.0 {
        return Err(bad("spread: a number from 0 to 100"));
    }
    let mut out = json!({"date": date, "printedWith": printed, "readings": readings, "says": back_fit(o.get("says"), "says")?, "spread": spread});
    if let Some(fed) = o.get("fed").filter(|f| !f.is_null()) {
        let flip = fed["flip"].as_str().filter(|f| SHEET_TURNS.contains(f)).ok_or_else(|| bad("fed.flip: long, short, hand or hand-same"))?;
        let landscape = fed["landscape"].as_bool().ok_or_else(|| bad("fed.landscape: true or false"))?;
        out["fed"] = json!({"flip": flip, "landscape": landscape});
    }
    match o.get("id") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if is_record_id(id) => out["id"] = json!(id),
        Some(_) => return Err(bad("id: 1 to 64 letters, digits, - or _")),
    }
    match o.get("skip") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => out["skip"] = json!(true),
        Some(_) => return Err(bad("skip: true or false")),
    }
    if let Some(paper) = o.get("paper").filter(|p| !p.is_null()) {
        let paper = paper.as_str().ok_or_else(|| bad("paper: text"))?;
        let paper: String = paper.chars().filter(|c| !c.is_control()).take(CALIBRATION_PAPER_MAX).collect();
        if !paper.trim().is_empty() {
            out["paper"] = json!(paper.trim());
        }
    }
    if let Some(note) = o.get("note").filter(|n| !n.is_null()) {
        let note = note.as_str().ok_or_else(|| bad("note: text"))?;
        let note: String = note.chars().filter(|c| *c == '\n' || !c.is_control()).take(CALIBRATION_NOTE_MAX).collect();
        if !note.trim().is_empty() {
            out["note"] = json!(note.trim());
        }
    }
    Ok(out)
}

/// The back alignment to set with a sheet, checked as the settings are (±3°, ±50 mm).
pub fn clean_back(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("back: an object with backRotate, backOffsetX and backOffsetY"))?;
    Ok(json!({
        "backRotate": number(o.get("backRotate"), "back.backRotate", 3.0)?,
        "backOffsetX": number(o.get("backOffsetX"), "back.backOffsetX", 50.0)?,
        "backOffsetY": number(o.get("backOffsetY"), "back.backOffsetY", 50.0)?,
    }))
}

fn keep_newest(log: &mut Vec<Value>) {
    if log.len() > MAX_CALIBRATION_LOG {
        log.drain(..log.len() - MAX_CALIBRATION_LOG);
    }
}

/// Adds a sheet to a profile's log (once: with a record whose id is already there, nothing at all changes) and
/// sets the back alignment `back` picks from the log with the sheet in it and the settings, if any, in one
/// transaction. Returns the profile, whether the sheet was new and the settings before.
pub async fn add_calibration(pool: &SqlitePool, owner: &str, id: &str, record: &Value, back: impl FnOnce(&[Value], &Value) -> AppResult<Option<Value>>) -> AppResult<(Value, bool, Value)> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let found: Option<(String, String)> = sqlx::query_as("SELECT calibration_log, settings FROM print_profiles WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    let (log, settings) = found.ok_or(AppError::NotFound("print profile"))?;
    let mut log: Vec<Value> = serde_json::from_str(&log).unwrap_or_default();
    let added = !record["id"].as_str().is_some_and(|rid| log.iter().any(|r| r["id"].as_str() == Some(rid)));
    if !added {
        // A retry: whatever it set the first time may have been changed since, so nothing is set again.
        let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
        let profile = row.to_json();
        let before = profile["settings"].clone();
        return Ok((profile, false, before));
    }
    log.push(record.clone());
    keep_newest(&mut log);
    let mut settings: Value = serde_json::from_str(&settings).unwrap_or_else(|_| json!({}));
    let before = settings.clone();
    if let (Some(back), Some(o)) = (back(&log, &before)?, settings.as_object_mut()) {
        for k in ["backRotate", "backOffsetX", "backOffsetY"] {
            o.insert(k.into(), back[k].clone());
        }
    }
    sqlx::query("UPDATE print_profiles SET calibration_log = ?, settings = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(Value::Array(log).to_string())
        .bind(settings.to_string())
        .bind(now())
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok((row.to_json(), true, before))
}

/// Leaves one sheet out of the average (or puts it back), or takes it away, by its id: one sheet at
/// a time, so a sheet added meanwhile (by an assistant, or the page's own add in flight) is kept.
pub async fn change_calibration(pool: &SqlitePool, owner: &str, id: &str, record: &str, skip: Option<bool>) -> AppResult<Value> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let found: Option<(String,)> = sqlx::query_as("SELECT calibration_log FROM print_profiles WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    let (log,) = found.ok_or(AppError::NotFound("print profile"))?;
    let mut log: Vec<Value> = serde_json::from_str(&log).unwrap_or_default();
    let at = log.iter().position(|r| r["id"].as_str() == Some(record)).ok_or(AppError::NotFound("calibration sheet"))?;
    match skip {
        Some(true) => log[at]["skip"] = json!(true),
        Some(false) => {
            if let Some(o) = log[at].as_object_mut() {
                o.remove("skip");
            }
        }
        None => {
            log.remove(at);
        }
    }
    sqlx::query("UPDATE print_profiles SET calibration_log = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(Value::Array(log).to_string())
        .bind(now())
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(row.to_json())
}

// ── the cut log: every cut test sheet cut for this profile, on whichever mat ──

/// The mats a cut sheet may say it was cut on (packages/core studio3Writer.ts `CUT_MATS`).
pub const CUT_MATS: [&str; 2] = ["sticky", "electrostatic"];
/// Gauges one sheet may list: two along each edge, with room to spare.
const GAUGES_MAX: usize = 64;

/// The furthest a cut can be read, mm: the sheet's scales reach 2.5 (packages/core sheet.ts `CUT_TEST_REACH`), and a
/// little past the end can be judged. With the turn and stretch below, the bounds of core's `cutRecordFits`: a sheet
/// beyond them was misread, and would drag the average.
const CUT_READING_MAX: f64 = 2.75;
const CUT_TURN_MAX: f64 = 2.0;
const CUT_STRETCH_MAX: f64 = 3.0;
/// The furthest a paper gauge can be read from the paper's edge, mm.
const GAUGE_MAX: f64 = 20.0;

/// The Cut offset a sheet's cut file had, within what the setting allows (±3 mm).
fn cut_fit(v: Option<&Value>, what: &str) -> AppResult<Value> {
    let o = v.and_then(Value::as_object).ok_or_else(|| bad(format!("{what}: an object with cutShiftX and cutShiftY")))?;
    Ok(json!({
        "cutShiftX": number(o.get("cutShiftX"), &format!("{what}.cutShiftX"), 3.0)?,
        "cutShiftY": number(o.get("cutShiftY"), &format!("{what}.cutShiftY"), 3.0)?,
    }))
}

/// A number that may be left out (then 0), else in range.
fn number_or_zero(v: Option<&Value>, what: &str, limit: f64) -> AppResult<f64> {
    match v {
        None | Some(Value::Null) => Ok(0.0),
        some => number(some, what, limit),
    }
}

/// Whether a key names a scale on Yama's sheets: `<card>-<edge>`, like 1-top.
fn is_scale_key(k: &str) -> bool {
    k.split_once('-').is_some_and(|(card, edge)| (1..=3).contains(&card.len()) && card.bytes().all(|c| c.is_ascii_digit()) && ["top", "bottom", "left", "right"].contains(&edge))
}

/// One cut test sheet's record as stored (packages/core shared/cutFit.ts `CutRecord`). `says` is
/// always worked out here, as core's fitCut does (the offset it was cut with plus the average side
/// and top-and-bottom readings), so the log's average can only come from readings. `spread` may be
/// left out: then it is how far they miss that one shift, so an assistant reading a photo needs
/// nothing but the readings. Refuses anything malformed or past what the sheet can read.
pub fn clean_cut_record(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("a cut record is an object"))?;
    let date = o.get("date").and_then(Value::as_str).unwrap_or("");
    let b = date.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return Err(bad("date: YYYY-MM-DD"));
    }
    let mat = o.get("mat").and_then(Value::as_str).filter(|m| CUT_MATS.contains(m)).ok_or_else(|| bad("mat: sticky or electrostatic, the mat it was cut on"))?;
    let cut_with = cut_fit(o.get("cutWith"), "cutWith")?;
    let mut readings = Map::new();
    match o.get("readings") {
        Some(Value::Object(r)) if r.len() <= READINGS_MAX => {
            for (k, val) in r {
                if !is_scale_key(k) {
                    return Err(bad(format!("readings.{k}: Yama's scales are named <card>-<edge>, like 1-left")));
                }
                readings.insert(k.clone(), json!(number(Some(val), &format!("readings.{k}"), CUT_READING_MAX)?));
            }
        }
        _ => return Err(bad(format!("readings: an object of at most {READINGS_MAX} scale readings, like {{\"1-left\": 0.3}}"))),
    }
    // A card's sides read R or L (across), its top and bottom D or U (down).
    let across: Vec<f64> = readings.iter().filter(|(k, _)| k.ends_with("-left") || k.ends_with("-right")).filter_map(|(_, v)| v.as_f64()).collect();
    let down: Vec<f64> = readings.iter().filter(|(k, _)| k.ends_with("-top") || k.ends_with("-bottom")).filter_map(|(_, v)| v.as_f64()).collect();
    if across.is_empty() || down.is_empty() {
        return Err(bad("readings: at least one on a card's side (left or right) and one on its top or bottom, to say where the cut landed"));
    }
    let mean = |xs: &[f64]| xs.iter().sum::<f64>() / xs.len() as f64;
    let (sx, sy) = (mean(&across), mean(&down));
    let says = json!({"cutShiftX": cut_with["cutShiftX"].as_f64().unwrap_or(0.0) + sx, "cutShiftY": cut_with["cutShiftY"].as_f64().unwrap_or(0.0) + sy});
    let spread = match o.get("spread") {
        None | Some(Value::Null) => {
            let misses: Vec<f64> = across.iter().map(|v| v - sx).chain(down.iter().map(|v| v - sy)).collect();
            (misses.iter().map(|m| m * m).sum::<f64>() / misses.len() as f64).sqrt()
        }
        some => {
            let spread = number(some, "spread", 100.0)?;
            if spread < 0.0 {
                return Err(bad("spread: a number from 0 to 100"));
            }
            spread
        }
    };
    let mut out = json!({
        "date": date, "mat": mat, "cutWith": cut_with, "readings": readings, "says": says,
        "turn": number_or_zero(o.get("turn"), "turn", CUT_TURN_MAX)?,
        "stretchX": number_or_zero(o.get("stretchX"), "stretchX", CUT_STRETCH_MAX)?,
        "stretchY": number_or_zero(o.get("stretchY"), "stretchY", CUT_STRETCH_MAX)?,
        "spread": spread,
    });
    match o.get("gauges") {
        None | Some(Value::Null) => {}
        Some(Value::Object(g)) if g.len() <= GAUGES_MAX => {
            let mut gauges = Map::new();
            for (k, val) in g {
                if !(1..=2).contains(&k.len()) || !k.bytes().all(|c| c.is_ascii_uppercase()) {
                    return Err(bad(format!("gauges.{k}: the cut test sheet letters its paper gauges A, B, C ...")));
                }
                gauges.insert(k.clone(), json!(number(Some(val), &format!("gauges.{k}"), GAUGE_MAX)?));
            }
            if !gauges.is_empty() {
                out["gauges"] = Value::Object(gauges);
            }
        }
        Some(_) => return Err(bad(format!("gauges: an object of at most {GAUGES_MAX} gauge readings, like {{\"A\": 4.2}}"))),
    }
    match o.get("id") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if is_record_id(id) => out["id"] = json!(id),
        Some(_) => return Err(bad("id: 1 to 64 letters, digits, - or _")),
    }
    match o.get("skip") {
        None | Some(Value::Null) | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => out["skip"] = json!(true),
        Some(_) => return Err(bad("skip: true or false")),
    }
    if let Some(paper) = o.get("paper").filter(|p| !p.is_null()) {
        let paper = paper.as_str().ok_or_else(|| bad("paper: text"))?;
        let paper: String = paper.chars().filter(|c| !c.is_control()).take(CALIBRATION_PAPER_MAX).collect();
        if !paper.trim().is_empty() {
            out["paper"] = json!(paper.trim());
        }
    }
    if let Some(note) = o.get("note").filter(|n| !n.is_null()) {
        let note = note.as_str().ok_or_else(|| bad("note: text"))?;
        let note: String = note.chars().filter(|c| *c == '\n' || !c.is_control()).take(CALIBRATION_NOTE_MAX).collect();
        if !note.trim().is_empty() {
            out["note"] = json!(note.trim());
        }
    }
    Ok(out)
}

/// The Cut offset to set with a sheet, checked as the settings are (±3 mm).
pub fn clean_cut_shift(v: &Value) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad("shift: an object with cutShiftX and cutShiftY"))?;
    Ok(json!({
        "cutShiftX": number(o.get("cutShiftX"), "shift.cutShiftX", 3.0)?,
        "cutShiftY": number(o.get("cutShiftY"), "shift.cutShiftY", 3.0)?,
    }))
}

/// Adds a cut sheet to a profile's cut log (once: with a record whose id is already there, nothing at all changes) and sets the Cut offset `shift` picks from the log with the sheet in it and the settings, if
/// any, in one transaction. Returns the profile, whether the sheet was new and the settings before.
pub async fn add_cut(pool: &SqlitePool, owner: &str, id: &str, record: &Value, shift: impl FnOnce(&[Value], &Value) -> AppResult<Option<Value>>) -> AppResult<(Value, bool, Value)> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let found: Option<(String, String)> = sqlx::query_as("SELECT cut_log, settings FROM print_profiles WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    let (log, settings) = found.ok_or(AppError::NotFound("print profile"))?;
    let mut log: Vec<Value> = serde_json::from_str(&log).unwrap_or_default();
    let added = !record["id"].as_str().is_some_and(|rid| log.iter().any(|r| r["id"].as_str() == Some(rid)));
    if !added {
        // A retry: whatever it set the first time may have been changed since, so nothing is set again.
        let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
        let profile = row.to_json();
        let before = profile["settings"].clone();
        return Ok((profile, false, before));
    }
    log.push(record.clone());
    keep_newest(&mut log);
    let mut settings: Value = serde_json::from_str(&settings).unwrap_or_else(|_| json!({}));
    let before = settings.clone();
    if let (Some(shift), Some(o)) = (shift(&log, &before)?, settings.as_object_mut()) {
        for k in ["cutShiftX", "cutShiftY"] {
            o.insert(k.into(), shift[k].clone());
        }
    }
    sqlx::query("UPDATE print_profiles SET cut_log = ?, settings = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(Value::Array(log).to_string())
        .bind(settings.to_string())
        .bind(now())
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok((row.to_json(), true, before))
}

/// Leaves one cut sheet out of the average (or puts it back), or takes it away, by its id.
pub async fn change_cut(pool: &SqlitePool, owner: &str, id: &str, record: &str, skip: Option<bool>) -> AppResult<Value> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let found: Option<(String,)> = sqlx::query_as("SELECT cut_log FROM print_profiles WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
    let (log,) = found.ok_or(AppError::NotFound("print profile"))?;
    let mut log: Vec<Value> = serde_json::from_str(&log).unwrap_or_default();
    let at = log.iter().position(|r| r["id"].as_str() == Some(record)).ok_or(AppError::NotFound("cut sheet"))?;
    match skip {
        Some(true) => log[at]["skip"] = json!(true),
        Some(false) => {
            if let Some(o) = log[at].as_object_mut() {
                o.remove("skip");
            }
        }
        None => {
            log.remove(at);
        }
    }
    sqlx::query("UPDATE print_profiles SET cut_log = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(Value::Array(log).to_string())
        .bind(now())
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_profiles WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(row.to_json())
}

async fn add_cut_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let mut record = clean_cut_record(body.get("record").ok_or_else(|| bad("record: the cut sheet to add"))?)?;
    if record.get("id").is_none() {
        record["id"] = json!(uuid::Uuid::new_v4().simple().to_string());
    }
    let shift = body.get("shift").filter(|b| !b.is_null()).map(clean_cut_shift).transpose()?;
    Ok(Json(add_cut(&st.pool, &user.id, &id, &record, |_, _| Ok(shift)).await?.0))
}

async fn skip_cut_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let skip = body.get("skip").and_then(Value::as_bool).ok_or_else(|| bad("skip: true or false"))?;
    Ok(Json(change_cut(&st.pool, &user.id, &id, &record, Some(skip)).await?))
}

async fn remove_cut_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(change_cut(&st.pool, &user.id, &id, &record, None).await?))
}

async fn add_calibration_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let mut record = clean_calibration_record(body.get("record").ok_or_else(|| bad("record: the sheet to add"))?)?;
    if record.get("id").is_none() {
        record["id"] = json!(uuid::Uuid::new_v4().simple().to_string());
    }
    let back = body.get("back").filter(|b| !b.is_null()).map(clean_back).transpose()?;
    Ok(Json(add_calibration(&st.pool, &user.id, &id, &record, |_, _| Ok(back)).await?.0))
}

async fn skip_calibration_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let skip = body.get("skip").and_then(Value::as_bool).ok_or_else(|| bad("skip: true or false"))?;
    Ok(Json(change_calibration(&st.pool, &user.id, &id, &record, Some(skip)).await?))
}

async fn remove_calibration_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path((id, record)): Path<(String, String)>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(change_calibration(&st.pool, &user.id, &id, &record, None).await?))
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(json!({"profiles": list(&st.pool, &user.id).await?, "max": MAX_PROFILES})))
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let p = Profile::from_json(&body)?;
    Ok(Json(put(&st.pool, &user.id, &id, &p).await?))
}

/// Changes the settings sent and nothing else, inside one transaction: the Calibrate page's numbers.
async fn patch_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let p = ProfilePatch::from_json(&body)?;
    Ok(Json(patch(&st.pool, &user.id, &id, &p).await?))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("print profile"));
    }
    Ok(Json(json!({"deleted": id})))
}
