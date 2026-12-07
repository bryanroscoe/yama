//! Print projects: proxy sheets printed at home (ARCHITECTURE.md, "Printing proxies at home";
//! docs/features.md, "Print proxies").
//!
//! Bryan, 6 Dec 2026: "a tool that's like Proxxied but uses the high-quality cards from MPC ...
//! The data will be attached to your user account but it can be publicly available too."
//!
//! A project is a list of cards, the picture chosen for each face, a card back and the sheet's
//! layout, kept as one JSON document (`doc`) in the shape `packages/core/src/print/types.ts`
//! writes. The server checks it ([`clean_doc`]: known fields only, every picture named the way
//! Yama accepts, sizes bounded) and keeps it; the browser lays out the sheets and builds the PDF.
//!
//! - **No images.** A picture is named, never stored: an MPC Autofill scan by its Google Drive
//!   id (it loads from MPC Autofill's image service when the PDF is made), a Scryfall printing by
//!   its id, and an upload by the SHA-256 of its bytes, which stay in its owner's browser.
//! - **Owner only, unless shared.** Every query binds the owner. Shared by link or publicly, the
//!   project reads at `/api/public/print/<token>` (no account), its name, card names and every
//!   picture's words (file name, source, set, number) through the public text filter, upload file names left out (and a card named after one shows as a
//!   custom card); public ones are listed on the owner's
//!   profile, whose Report link covers them. They go with the account (admin/delete.rs).
//! - **No lost work.** Each save names the version it was made from; a save from a stale copy is
//!   refused (409) instead of overwriting newer work. A project's id is made by the client, so a
//!   retried first save makes it once.

#[cfg(test)]
mod tests;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::limits::{ClientAddress, address_key};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::SqlitePool;
use std::collections::HashSet;

/// Card lines a project may hold.
pub const MAX_CARDS: usize = 1000;
/// Copies of one line.
pub const MAX_COPIES: i64 = 100;
/// A card's name.
pub const MAX_NAME: usize = 150;
/// A project's name.
pub const MAX_TITLE: usize = 200;
/// Projects one account may keep.
pub const MAX_PROJECTS: i64 = 200;
/// A stored document: 1,000 lines with every picture named is about 400 KB.
pub const MAX_DOC: usize = 600 * 1024;
/// Settings, as JSON.
const MAX_SETTINGS: usize = 8 * 1024;
/// Names one lookup may ask about.
pub const MAX_RESOLVE: usize = MAX_CARDS;
const MAX_BODY: usize = 1 << 20;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/print/projects", get(list_route))
        .route("/api/print/projects/{id}", get(get_route).put(put_route).delete(delete_route))
        .route("/api/print/projects/{id}/share", post(share_route))
        .route("/api/print/defaults", get(get_defaults).put(put_defaults))
        .route("/api/print/resolve", post(resolve_route))
        .route("/api/print/printings/{oracle_id}", get(printings_route))
        .route("/api/public/print/{token}", get(shared_route))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::bad(msg)
}

// ── what a project holds ────────────────────────────────────────────────────

fn is_drive_id(s: &str) -> bool {
    (20..=80).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_scryfall_id(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) })
}

fn is_upload_key(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_line_id(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A project id: made by the client (a UUID), so a retried first save makes it once.
pub fn is_project_id(s: &str) -> bool {
    (8..=64).contains(&s.len()) && is_line_id(s)
}

/// Text cut to `max` characters, without control characters.
fn text(v: &Value, max: usize) -> Option<String> {
    let s: String = v.as_str()?.chars().filter(|c| !c.is_control()).take(max).collect();
    let s = s.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// A picture as stored, or None when it isn't one Yama accepts.
pub fn clean_image(v: &Value) -> Option<Value> {
    let o = v.as_object()?;
    let id = o.get("id").and_then(Value::as_str).unwrap_or("");
    let mut out = Map::new();
    match o.get("src").and_then(Value::as_str)? {
        "mpc" if is_drive_id(id) => {
            out.insert("src".into(), json!("mpc"));
            out.insert("id".into(), json!(id));
            if let Some(n) = o.get("name").and_then(|n| text(n, 300)) {
                out.insert("name".into(), json!(n));
            }
            if let Some(s) = o.get("source").and_then(|s| text(s, 200)) {
                out.insert("source".into(), json!(s));
            }
            if let Some(d) = o.get("dpi").and_then(Value::as_u64).filter(|d| *d <= 10_000) {
                out.insert("dpi".into(), json!(d));
            }
        }
        "scryfall" if is_scryfall_id(id) => {
            out.insert("src".into(), json!("scryfall"));
            out.insert("id".into(), json!(id));
            let face = if o.get("face").and_then(Value::as_str) == Some("back") { "back" } else { "front" };
            out.insert("face".into(), json!(face));
            if let Some(s) = o.get("set").and_then(|s| text(s, 10)) {
                out.insert("set".into(), json!(s));
            }
            if let Some(n) = o.get("number").and_then(|n| text(n, 20)) {
                out.insert("number".into(), json!(n));
            }
        }
        "upload" => {
            let key = o.get("key").and_then(Value::as_str).filter(|k| is_upload_key(k))?;
            out.insert("src".into(), json!("upload"));
            out.insert("key".into(), json!(key));
            if let Some(n) = o.get("name").and_then(|n| text(n, 300)) {
                out.insert("name".into(), json!(n));
            }
        }
        _ => return None,
    }
    Some(Value::Object(out))
}

fn clean_card(v: &Value, at: usize) -> AppResult<Value> {
    let o = v.as_object().ok_or_else(|| bad(format!("cards[{at}] is not a card")))?;
    let id = o.get("id").and_then(Value::as_str).filter(|s| is_line_id(s)).ok_or_else(|| bad(format!("cards[{at}].id: 1 to 64 letters, digits, - or _")))?;
    let name = o.get("name").and_then(|n| text(n, MAX_NAME)).ok_or_else(|| bad(format!("cards[{at}].name is empty")))?;
    let count = o.get("count").and_then(Value::as_i64).unwrap_or(1);
    if !(1..=MAX_COPIES).contains(&count) {
        return Err(bad(format!("cards[{at}].count: 1 to {MAX_COPIES}")));
    }
    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("name".into(), json!(name));
    out.insert("count".into(), json!(count));
    out.insert("front".into(), o.get("front").and_then(clean_image).unwrap_or(Value::Null));
    if let Some(oracle) = o.get("oracleId").and_then(Value::as_str).filter(|s| s.len() <= 64 && is_scryfall_id(s)) {
        out.insert("oracleId".into(), json!(oracle));
    }
    if let Some(b) = o.get("backName").and_then(|n| text(n, MAX_NAME)) {
        out.insert("backName".into(), json!(b));
    }
    if let Some(b) = o.get("back") {
        out.insert("back".into(), clean_image(b).unwrap_or(Value::Null));
    }
    if o.get("token").and_then(Value::as_bool) == Some(true) {
        out.insert("token".into(), json!(true));
    }
    // Named after an uploaded file: a shared project doesn't show that name.
    if o.get("nameFromFile").and_then(Value::as_bool) == Some(true) {
        out.insert("nameFromFile".into(), json!(true));
    }
    if let Some(b) = o.get("bleed").and_then(Value::as_f64).filter(|b| b.is_finite()) {
        out.insert("bleed".into(), json!(b.clamp(0.0, 5.0)));
    }
    if let Some(t) = o.get("type").and_then(|t| text(t, 200)) {
        out.insert("type".into(), json!(t));
    }
    if let Some(mv) = o.get("mv").and_then(Value::as_f64).filter(|m| m.is_finite() && (0.0..=1_000_000.0).contains(m)) {
        out.insert("mv".into(), json!(mv));
    }
    if let Some(c) = o.get("colors").and_then(Value::as_str) {
        let c: String = c.chars().filter(|ch| "WUBRGC".contains(*ch)).take(6).collect();
        out.insert("colors".into(), json!(c));
    }
    Ok(Value::Object(out))
}

/// Settings as stored: flat, short and plain (numbers, booleans, short words, the list of
/// slots left empty). The web reads them back through its own `cleanSettings`, which puts each
/// in range and fills in the rest.
fn clean_settings(v: Option<&Value>) -> AppResult<Value> {
    let Some(v) = v.filter(|v| !v.is_null()) else { return Ok(json!({})) };
    let o = v.as_object().ok_or_else(|| bad("settings is not an object"))?;
    if o.len() > 64 {
        return Err(bad("settings has too many fields"));
    }
    let mut out = Map::new();
    for (k, val) in o {
        if k.is_empty() || k.len() > 32 || !k.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(bad(format!("settings.{k}: not a setting")));
        }
        let ok = match val {
            Value::Null | Value::Bool(_) => true,
            Value::Number(n) => n.as_f64().is_some_and(f64::is_finite),
            Value::String(s) => s.chars().count() <= 32,
            Value::Array(a) => a.len() <= 400 && a.iter().all(|x| x.as_u64().is_some_and(|n| n < 400)),
            Value::Object(_) => false,
        };
        if !ok {
            return Err(bad(format!("settings.{k}: not a value a setting takes")));
        }
        out.insert(k.clone(), val.clone());
    }
    let out = Value::Object(out);
    if out.to_string().len() > MAX_SETTINGS {
        return Err(bad("settings is too large"));
    }
    Ok(out)
}

/// A project's document as stored, and the copies it prints. Refuses anything malformed rather
/// than guessing: the page and the MCP both write it from Yama's own shape.
pub fn clean_doc(v: &Value) -> AppResult<(Value, i64)> {
    let o = v.as_object().ok_or_else(|| bad("doc is not an object"))?;
    let cards = match o.get("cards") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) => a.clone(),
        Some(_) => return Err(bad("cards is not a list")),
    };
    if cards.len() > MAX_CARDS {
        return Err(bad(format!("At most {MAX_CARDS} card lines in a project.")));
    }
    let mut seen = HashSet::new();
    let mut clean = Vec::with_capacity(cards.len());
    let mut copies = 0;
    for (i, c) in cards.iter().enumerate() {
        let c = clean_card(c, i)?;
        if !seen.insert(c["id"].as_str().unwrap_or_default().to_string()) {
            return Err(bad(format!("cards[{i}].id is used twice")));
        }
        copies += c["count"].as_i64().unwrap_or(1);
        clean.push(c);
    }
    let back = o.get("back").and_then(clean_image).unwrap_or(Value::Null);
    let doc = json!({"v": 1, "cards": clean, "back": back, "settings": clean_settings(o.get("settings"))?});
    if doc.to_string().len() > MAX_DOC {
        return Err(bad("The project is too large."));
    }
    Ok((doc, copies))
}

fn clean_title(v: Option<&Value>) -> String {
    v.and_then(|n| text(n, MAX_TITLE)).unwrap_or_else(|| "Untitled proxies".into())
}

// ── storing ─────────────────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    name: String,
    doc: String,
    copies: i64,
    version: i64,
    visibility: String,
    share_token: Option<String>,
    deck_id: Option<String>,
    created_at: String,
    updated_at: String,
}

impl Row {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "copies": self.copies, "version": self.version,
            "visibility": self.visibility, "share_token": self.share_token, "deck_id": self.deck_id,
            "created_at": self.created_at, "updated_at": self.updated_at,
            "doc": serde_json::from_str::<Value>(&self.doc).unwrap_or_else(|_| json!({})),
        })
    }
}

const COLUMNS: &str = "id, name, doc, copies, version, visibility, share_token, deck_id, created_at, updated_at";

async fn row(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Option<Row>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_projects WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_optional(pool).await?)
}

#[derive(sqlx::FromRow)]
struct ListRow {
    id: String,
    name: String,
    copies: i64,
    version: i64,
    visibility: String,
    share_token: Option<String>,
    deck_id: Option<String>,
    created_at: String,
    updated_at: String,
    lines: i64,
    cover: Option<String>,
}

/// The account's projects, newest first, without their documents: each one's line count and its
/// first picture (for the tile) come from SQLite, so a long list doesn't parse every document here.
pub async fn list(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Value>> {
    let rows: Vec<ListRow> = sqlx::query_as(
        "SELECT id, name, copies, version, visibility, share_token, deck_id, created_at, updated_at,
                COALESCE(json_array_length(doc, '$.cards'), 0) AS lines,
                (SELECT json_object('name', json_extract(value, '$.name'), 'front', json(json_extract(value, '$.front')))
                 FROM json_each(doc, '$.cards') WHERE json_type(value, '$.front') = 'object' ORDER BY key LIMIT 1) AS cover
         FROM print_projects WHERE owner_id = ? ORDER BY updated_at DESC, id",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id, "name": r.name, "copies": r.copies, "version": r.version, "visibility": r.visibility,
                "share_token": r.share_token, "deck_id": r.deck_id, "created_at": r.created_at, "updated_at": r.updated_at,
                "lines": r.lines, "cover": r.cover.and_then(|c| serde_json::from_str::<Value>(&c).ok()).unwrap_or(Value::Null),
            })
        })
        .collect())
}

/// One project with its document.
pub async fn read(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Value> {
    Ok(row(pool, owner, id).await?.ok_or(AppError::NotFound("print project"))?.to_json())
}

/// What a save says it was made from.
pub enum Base {
    /// A new project with this id (made by the client); sent again with the same content, it
    /// answers with the project as it is.
    New,
    /// An edit of this version.
    Version(i64),
}

/// Save a project: make it, or replace its name and document. Returns it as stored.
pub async fn save(pool: &SqlitePool, owner: &str, id: &str, name: &str, doc: &Value, copies: i64, base: Base, deck_id: Option<&str>) -> AppResult<Value> {
    if !is_project_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let text = doc.to_string();
    // The write lock from the start: the version check and the write can't interleave with another
    // save (a deferred transaction that read first would fail with SQLITE_BUSY_SNAPSHOT instead).
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<(String, i64, String, String)> =
        sqlx::query_as("SELECT owner_id, version, name, doc FROM print_projects WHERE id = ?").bind(id).fetch_optional(&mut *tx).await?;
    match (current, base) {
        (Some((o, ..)), _) if o != owner => return Err(AppError::NotFound("print project")),
        // A first save sent again (its answer was lost) finds its project as it left it: nothing to
        // make or change. Anything else under that id is another project.
        (Some((_, _, was_name, was_doc)), Base::New) => {
            if was_name != name || was_doc != text {
                return Err(AppError::Conflict("A project with this id already exists.".into()));
            }
        }
        (Some((_, version, ..)), Base::Version(v)) if v != version => {
            return Err(AppError::Conflict(format!("This project was changed somewhere else (it is at version {version}, this copy is version {v}). Load it again to keep working.")));
        }
        (Some(_), Base::Version(v)) => {
            sqlx::query("UPDATE print_projects SET name = ?, doc = ?, copies = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND version = ?")
                .bind(name)
                .bind(&text)
                .bind(copies)
                .bind(&at)
                .bind(id)
                .bind(owner)
                .bind(v)
                .execute(&mut *tx)
                .await?;
        }
        (None, Base::Version(_)) => return Err(AppError::NotFound("print project")),
        (None, Base::New) => {
            let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM print_projects WHERE owner_id = ?").bind(owner).fetch_one(&mut *tx).await?;
            if n >= MAX_PROJECTS {
                return Err(bad(format!("You have {MAX_PROJECTS} print projects, the most an account keeps. Delete one first.")));
            }
            sqlx::query("INSERT INTO print_projects (id, owner_id, name, doc, copies, deck_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(id)
                .bind(owner)
                .bind(name)
                .bind(&text)
                .bind(copies)
                .bind(deck_id)
                .bind(&at)
                .bind(&at)
                .execute(&mut *tx)
                .await?;
        }
    }
    // Read back inside the transaction: the answer is this save, not one made just after it.
    let saved: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM print_projects WHERE id = ? AND owner_id = ?"))).bind(id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(saved.to_json())
}

pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    Ok(sqlx::query("DELETE FROM print_projects WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(pool).await?.rows_affected() > 0)
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(json!({"projects": list(&st.pool, &user.id).await?, "max": MAX_PROJECTS})))
}

async fn get_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    Ok(Json(read(&st.pool, &user.id, &id).await?))
}

#[derive(Deserialize)]
struct PutBody {
    name: Option<Value>,
    doc: Value,
    /// The version this copy was made from; 0 for a new project.
    version: i64,
    #[serde(default)]
    deck_id: Option<String>,
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<PutBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let (doc, copies) = clean_doc(&body.doc)?;
    let name = clean_title(body.name.as_ref());
    let base = if body.version <= 0 { Base::New } else { Base::Version(body.version) };
    let deck = body.deck_id.filter(|d| d.len() <= 64);
    Ok(Json(save(&st.pool, &user.id, &id, &name, &doc, copies, base, deck.as_deref()).await?))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("print project"));
    }
    Ok(Json(json!({"deleted": id})))
}

// ── sharing ─────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ShareBody {
    visibility: String,
    #[serde(default)]
    reset_link: bool,
}

fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Share a project (or stop): its visibility, and a new link when asked (the old one ends).
pub async fn share(pool: &SqlitePool, owner: &str, id: &str, visibility: &str, reset_link: bool) -> AppResult<Value> {
    if !["private", "link", "public"].contains(&visibility) {
        return Err(bad("visibility: private, link or public"));
    }
    let r = row(pool, owner, id).await?.ok_or(AppError::NotFound("print project"))?;
    let token = match (&r.share_token, reset_link) {
        (Some(t), false) => Some(t.clone()),
        (None, false) if visibility == "private" => None,
        _ => Some(new_token()),
    };
    sqlx::query("UPDATE print_projects SET visibility = ?, share_token = ? WHERE id = ? AND owner_id = ?").bind(visibility).bind(&token).bind(id).bind(owner).execute(pool).await?;
    Ok(json!({"visibility": visibility, "share_token": token}))
}

async fn share_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<ShareBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    Ok(Json(share(&st.pool, &user.id, &id, &body.visibility, body.reset_link).await?))
}

/// A shared project as anyone may read it: names through the public text filter (links out of
/// a public one), upload file names left out (they can say more than the owner meant), the
/// owner by handle only. A private project, a disabled owner or an unknown token is a 404.
pub async fn shared(pool: &SqlitePool, token: &str) -> AppResult<Value> {
    if token.is_empty() || token.len() > 64 || !token.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::NotFound("print project"));
    }
    let found: Option<(String, String, String, i64, String, Option<String>)> = sqlx::query_as(
        "SELECT p.name, p.doc, p.visibility, p.copies, p.updated_at, u.handle FROM print_projects p JOIN users u ON u.id = p.owner_id
         WHERE p.share_token = ? AND p.visibility IN ('link', 'public') AND u.disabled_at IS NULL",
    )
    .bind(token)
    .fetch_optional(pool)
    .await?;
    let (name, doc, visibility, copies, updated_at, handle) = found.ok_or(AppError::NotFound("print project"))?;
    let links = visibility == "public";
    let shown = |s: &str| crate::moderation::text::public(s, links);
    let mut doc: Value = serde_json::from_str(&doc).unwrap_or_else(|_| json!({}));
    // A picture's words are the owner's too (MPC Autofill's file name and source, a printing's set
    // and number are saved as sent): each goes through the filter, and an upload's file name goes.
    let strip_upload = |img: &mut Value| {
        let upload = img["src"] == "upload";
        if let Some(o) = img.as_object_mut() {
            if upload {
                o.remove("name");
            }
            for key in ["name", "source", "set", "number"] {
                if let Some(t) = o.get(key).and_then(Value::as_str).map(shown) {
                    o.insert(key.into(), json!(t));
                }
            }
        }
    };
    if let Some(cards) = doc["cards"].as_array_mut() {
        for c in cards {
            // A card named after its uploaded file (which can say anything) shows as a custom card.
            if c.get("nameFromFile").and_then(Value::as_bool) == Some(true) {
                c["name"] = json!("Custom card");
            }
            for key in ["name", "backName"] {
                if let Some(n) = c[key].as_str().map(shown) {
                    c[key] = json!(n);
                }
            }
            strip_upload(&mut c["front"]);
            if c.get("back").is_some() {
                strip_upload(&mut c["back"]);
            }
        }
    }
    strip_upload(&mut doc["back"]);
    Ok(json!({"name": shown(&name), "doc": doc, "visibility": visibility, "copies": copies, "updated_at": updated_at, "handle": handle}))
}

async fn shared_route(State(st): State<AppState>, address: ClientAddress, Path(token): Path<String>) -> AppResult<Json<Value>> {
    st.limits.public_precons.check(&address_key(address.0))?;
    Ok(Json(shared(&st.pool, &token).await?))
}

/// The owner's public projects, for their profile: (token, name, copies, updated_at, cover).
pub async fn profile_projects(pool: &SqlitePool, owner: &str) -> AppResult<Vec<(String, String, i64, String)>> {
    Ok(sqlx::query_as(
        "SELECT share_token, name, copies, updated_at FROM print_projects
         WHERE owner_id = ? AND visibility = 'public' AND share_token IS NOT NULL ORDER BY updated_at DESC, id LIMIT 50",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?)
}

// ── the account's layout defaults ───────────────────────────────────────────

async fn get_defaults(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    let (d,): (Option<String>,) = sqlx::query_as("SELECT print_defaults FROM users WHERE id = ?").bind(&user.id).fetch_one(&st.pool).await?;
    Ok(Json(json!({"settings": d.and_then(|d| serde_json::from_str::<Value>(&d).ok())})))
}

#[derive(Deserialize)]
struct DefaultsBody {
    settings: Option<Value>,
}

async fn put_defaults(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<DefaultsBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let settings = match body.settings.filter(|s| !s.is_null()) {
        Some(s) => Some(clean_settings(Some(&s))?.to_string()),
        None => None,
    };
    sqlx::query("UPDATE users SET print_defaults = ? WHERE id = ?").bind(&settings).bind(&user.id).execute(&st.pool).await?;
    Ok(Json(json!({"settings": settings.and_then(|s| serde_json::from_str::<Value>(&s).ok())})))
}

// ── card lookups for the builder ────────────────────────────────────────────

/// One name to look up, with the printing it was written with, if any.
#[derive(Deserialize, Clone)]
pub struct Wanted {
    pub name: String,
    #[serde(default)]
    pub set: Option<String>,
    #[serde(default)]
    pub number: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Found {
    oracle_id: String,
    name: String,
    type_line: String,
    cmc: f64,
    colors: String,
    layout: Option<String>,
    back_name: Option<String>,
    has_back: bool,
    default_printing: Option<String>,
}

/// What Yama knows about each name: its card (real cards before tokens of the same name), the
/// back face of a card with two pictures, and the printing the line named (else Scryfall's own
/// pick). Unknown names come back with `found: false`; they can still print from an upload or an
/// MPC Autofill scan of a custom card.
pub async fn resolve(pool: &SqlitePool, wanted: &[Wanted]) -> AppResult<Vec<Value>> {
    let mut out = Vec::with_capacity(wanted.len());
    for w in wanted {
        let name = w.name.trim();
        let front = name.split(" // ").next().unwrap_or(name).trim();
        let found: Option<Found> = if name.is_empty() || name.chars().count() > MAX_NAME {
            None
        } else {
            sqlx::query_as(
                "SELECT c.oracle_id, c.name, c.type_line, c.cmc, c.colors, c.layout,
                        json_extract(c.faces, '$[1].name') AS back_name, c.back_image_normal IS NOT NULL AS has_back, c.default_printing
                 FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id
                 WHERE n.name = ? OR n.name = ?
                 ORDER BY c.type_line LIKE 'Token%', c.name = ? DESC, json_extract(c.legalities, '$.commander') IS NOT 'legal'
                 LIMIT 1",
            )
            .bind(name)
            .bind(front)
            .bind(name)
            .fetch_optional(pool)
            .await?
        };
        let Some(f) = found else {
            out.push(json!({"name": name, "found": false}));
            continue;
        };
        // The printing the line named, in English, else Scryfall's pick for the card.
        let mut printing: Option<(String, String, String)> = None;
        if let (Some(set), Some(number)) = (w.set.as_deref(), w.number.as_deref()) {
            printing = sqlx::query_as(
                "SELECT scryfall_id, set_code, collector_number FROM printings WHERE oracle_id = ? AND set_code = ? AND collector_number = ? ORDER BY lang = 'en' DESC LIMIT 1",
            )
            .bind(&f.oracle_id)
            .bind(set.to_lowercase())
            .bind(number)
            .fetch_optional(pool)
            .await?;
        }
        if printing.is_none()
            && let Some(id) = &f.default_printing
        {
            printing = sqlx::query_as("SELECT scryfall_id, set_code, collector_number FROM printings WHERE scryfall_id = ?").bind(id).fetch_optional(pool).await?;
        }
        let token = f.type_line.starts_with("Token") || matches!(f.layout.as_deref(), Some("token" | "double_faced_token" | "emblem"));
        // Two pictures: a transforming or modal card, a double-faced token, a reversible card.
        let back = f.has_back.then_some(f.back_name).flatten();
        out.push(json!({
            "name": name, "found": true, "oracle_id": f.oracle_id, "card": f.name, "type": f.type_line, "mv": f.cmc,
            "colors": f.colors, "layout": f.layout, "token": token, "back_name": back,
            "printing": printing.map(|(id, set, number)| json!({"id": id, "set": set, "number": number})),
        }));
    }
    Ok(out)
}

#[derive(Deserialize)]
struct ResolveBody {
    cards: Vec<Wanted>,
}

async fn resolve_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<ResolveBody>) -> AppResult<Json<Value>> {
    if body.cards.len() > MAX_RESOLVE {
        return Err(bad(format!("At most {MAX_RESOLVE} names at once.")));
    }
    st.limits.print_lookups.check_user(&user)?;
    Ok(Json(json!({"cards": resolve(&st.pool, &body.cards).await?})))
}

/// A card's printings in English, newest first, for the picture picker: what each looks like
/// (frame, border, promo) so a plain one and a special one are told apart.
pub async fn printings(pool: &SqlitePool, oracle_id: &str) -> AppResult<Vec<Value>> {
    type P = (String, String, String, String, Option<String>, Option<String>, Option<String>, Option<i64>, Option<String>, Option<String>, Option<String>, Option<i64>);
    let rows: Vec<P> = sqlx::query_as(
        "SELECT scryfall_id, set_code, set_name, collector_number, released_at, image_normal, back_image_normal, digital,
                promo_types, frame_effects, border_color, full_art
         FROM printings WHERE oracle_id = ? AND lang = 'en' ORDER BY released_at DESC, set_code, collector_number LIMIT 400",
    )
    .bind(oracle_id)
    .fetch_all(pool)
    .await?;
    let list = |s: Option<String>| s.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or_else(|| json!([]));
    Ok(rows
        .into_iter()
        .map(|(id, set, set_name, number, released, image, back, digital, promo, frame, border, full_art)| {
            json!({
                "id": id, "set": set, "set_name": set_name, "number": number, "released": released,
                "image": image.filter(|u| u.starts_with("https://cards.scryfall.io/")),
                "back_image": back.filter(|u| u.starts_with("https://cards.scryfall.io/")),
                "digital": digital == Some(1), "promo_types": list(promo), "frame_effects": list(frame),
                "border": border, "full_art": full_art == Some(1),
            })
        })
        .collect())
}

async fn printings_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(oracle_id): Path<String>) -> AppResult<Json<Value>> {
    if !is_scryfall_id(&oracle_id) {
        return Err(AppError::NotFound("card"));
    }
    st.limits.print_lookups.check_user(&user)?;
    Ok(Json(json!({"printings": printings(&st.pool, &oracle_id).await?})))
}
