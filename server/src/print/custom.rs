//! Custom proxy cards: private per-account card recipes rendered natively in the browser at print
//! DPI (packages/core/src/print/custom.ts, web/src/print/customRender.ts).
//!
//! No images are stored on the server: custom artwork stays in the owner's browser IndexedDB (keyed
//! by SHA-256) or loads from Scryfall's art_crop host at runtime. Each card row holds its validated
//! JSON spec, optional Scryfall oracle_id / real_name (for Godzilla-style reskins), and library
//! group name (such as a themed deck).

use super::{bad, is_project_id, is_scryfall_id, is_upload_key};
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use std::collections::{HashMap, HashSet};

/// Maximum custom cards one account may keep.
pub const MAX_CUSTOM_CARDS: i64 = 1000;
/// Maximum JSON size of one custom card spec.
const MAX_SPEC: usize = 32 * 1024;
/// Maximum cards in one batch pack import request.
const MAX_BATCH: usize = 200;
/// Request body cap for batch imports (200 cards * ~4 KB typical, generous 2 MB ceiling).
const MAX_BATCH_BODY: usize = 2 << 20;

/// Lists kept in step with `packages/core/src/print/custom.ts` (verified by `server-sync.test.ts`).
pub const CUSTOM_FRAMES: &[&str] = &["borderless", "showcase", "modern", "extended", "fullart-land"];
pub const CUSTOM_COLORS: &[&str] = &["auto", "W", "U", "B", "R", "G", "gold", "artifact", "land", "colorless"];
pub const CUSTOM_RARITIES: &[&str] = &["none", "common", "uncommon", "rare", "mythic", "special"];
pub const CUSTOM_FONT_STYLES: &[&str] = &["classic", "gothic", "clean"];

const MAX_NAME: usize = 150;
const MAX_TYPE: usize = 160;
const MAX_RULES: usize = 2000;
const MAX_FLAVOR: usize = 600;
const MAX_MANA: usize = 80;
const MAX_STAT: usize = 12;
const MAX_GROUP: usize = 80;
const MAX_SET: usize = 16;
const MAX_COLLECTOR: usize = 24;
const MAX_ARTIST: usize = 100;
const MAX_FOOTER: usize = 80;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/print/custom-cards", get(list_route))
        .route("/api/print/custom-cards/batch", post(batch_route))
        .route("/api/print/custom-cards/{id}", get(get_route).put(put_route).delete(delete_route))
        .route("/api/print/card-seed/{oracle_id}", get(card_seed_route))
        .route("/api/print/card-seed-by-name", get(card_seed_by_name_route))
        .layer(DefaultBodyLimit::max(MAX_BATCH_BODY))
}

fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Single-line text normalization matching `packages/core/src/print/custom.ts`:
/// strip control characters, trim outer whitespace (including BOM), cap at `max` Unicode scalar values, and trim end.
fn text(v: &Value, max: usize) -> Option<String> {
    let cleaned: String = v.as_str()?.chars().filter(|c| !c.is_control()).collect();
    let trimmed = trim_js(&cleaned);
    let cut: String = trimmed.chars().take(max).collect();
    let s = trim_js(&cut).to_string();
    (!s.is_empty()).then_some(s)
}

fn multiline(v: &Value, max: usize) -> Option<String> {
    let raw = v.as_str()?.replace("\r\n", "\n").replace('\r', "\n");
    let cleaned: String = raw.chars().filter(|c| *c == '\n' || !c.is_control()).collect();
    let trimmed = trim_js(&cleaned);
    let cut: String = trimmed.chars().take(max).collect();
    let s = trim_js(&cut).to_string();
    (!s.is_empty()).then_some(s)
}

fn clamp_f64(v: Option<&Value>, lo: f64, hi: f64, dflt: f64) -> f64 {
    v.and_then(Value::as_f64).filter(|x| x.is_finite()).map(|x| x.clamp(lo, hi)).unwrap_or(dflt)
}

fn round_dp(x: f64, scale: f64) -> f64 {
    (x * scale).round() / scale
}

fn clean_art(v: Option<&Value>) -> Value {
    let Some(o) = v.and_then(Value::as_object) else {
        return json!({"src": "none"});
    };
    match o.get("src").and_then(Value::as_str) {
        Some("upload") => match o.get("key").and_then(Value::as_str).filter(|k| is_upload_key(k)) {
            Some(key) => {
                let mut out = Map::new();
                out.insert("src".into(), json!("upload"));
                out.insert("key".into(), json!(key));
                if let Some(n) = o.get("name").and_then(|n| text(n, 200)) {
                    out.insert("name".into(), json!(n));
                }
                Value::Object(out)
            }
            None => json!({"src": "none"}),
        },
        Some("scryfall") => match o.get("id").and_then(Value::as_str).filter(|id| is_scryfall_id(id)) {
            Some(id) => {
                let face = if o.get("face").and_then(Value::as_str) == Some("back") { "back" } else { "front" };
                json!({"src": "scryfall", "id": id, "face": face})
            }
            None => json!({"src": "none"}),
        },
        _ => json!({"src": "none"}),
    }
}

/// Validated custom card specification and its indexed metadata columns.
pub struct CleanSpec {
    pub name: String,
    pub real_name: Option<String>,
    pub oracle_id: Option<String>,
    pub group_name: String,
    pub spec: Value,
}

/// Validate and canonicalize a custom card specification (`CustomCardSpec` in `custom.ts`).
pub fn clean_spec(v: &Value) -> AppResult<CleanSpec> {
    let o = v.as_object().ok_or_else(|| bad("spec is not an object"))?;
    let name = o.get("name").and_then(|n| text(n, MAX_NAME)).ok_or_else(|| bad("A custom card needs a name."))?;
    let type_line = o.get("typeLine").and_then(|t| text(t, MAX_TYPE)).unwrap_or_default();
    let frame = o.get("frame").and_then(Value::as_str).filter(|f| CUSTOM_FRAMES.contains(f)).unwrap_or("borderless");
    let color = o.get("color").and_then(Value::as_str).filter(|c| CUSTOM_COLORS.contains(c)).unwrap_or("auto");
    let rarity = o.get("rarity").and_then(Value::as_str).filter(|r| CUSTOM_RARITIES.contains(r)).unwrap_or("rare");
    let font_style = o.get("fontStyle").and_then(Value::as_str).filter(|f| CUSTOM_FONT_STYLES.contains(f)).unwrap_or("classic");

    let t = o.get("artTransform").and_then(Value::as_object);
    let art_transform = json!({
        "scale": round_dp(clamp_f64(t.and_then(|m| m.get("scale")), 0.5, 4.0, 1.0), 1000.0),
        "x": round_dp(clamp_f64(t.and_then(|m| m.get("x")), -1.0, 1.0, 0.0), 1000.0),
        "y": round_dp(clamp_f64(t.and_then(|m| m.get("y")), -1.0, 1.0, 0.0), 1000.0),
    });
    let default_opacity = if frame == "modern" { 0.96 } else { 0.78 };
    let text_box_opacity = round_dp(clamp_f64(o.get("textBoxOpacity"), 0.15, 1.0, default_opacity), 100.0);
    let font_scale = round_dp(clamp_f64(o.get("fontScale"), 0.7, 1.3, 1.0), 100.0);

    let mut out = Map::new();
    out.insert("v".into(), json!(1));
    out.insert("name".into(), json!(name));
    let real_name = o.get("realName").and_then(|n| text(n, MAX_NAME));
    if let Some(ref rn) = real_name {
        out.insert("realName".into(), json!(rn));
    }
    let oracle_id = o.get("oracleId").and_then(Value::as_str).filter(|id| is_scryfall_id(id)).map(str::to_string);
    if let Some(ref oid) = oracle_id {
        out.insert("oracleId".into(), json!(oid));
    }
    if let Some(mc) = o.get("manaCost").and_then(|m| text(m, MAX_MANA)) {
        out.insert("manaCost".into(), json!(mc));
    }
    out.insert("typeLine".into(), json!(type_line));
    if let Some(rt) = o.get("rulesText").and_then(|r| multiline(r, MAX_RULES)) {
        out.insert("rulesText".into(), json!(rt));
    }
    if let Some(ft) = o.get("flavorText").and_then(|f| multiline(f, MAX_FLAVOR)) {
        out.insert("flavorText".into(), json!(ft));
    }
    if let Some(p) = o.get("power").and_then(|x| text(x, MAX_STAT)) {
        out.insert("power".into(), json!(p));
    }
    if let Some(t) = o.get("toughness").and_then(|x| text(x, MAX_STAT)) {
        out.insert("toughness".into(), json!(t));
    }
    if let Some(l) = o.get("loyalty").and_then(|x| text(x, MAX_STAT)) {
        out.insert("loyalty".into(), json!(l));
    }
    out.insert("frame".into(), json!(frame));
    out.insert("color".into(), json!(color));
    if let Some(pc) = o.get("pinlineColors").and_then(Value::as_str) {
        let mut letters = String::new();
        for ch in pc.to_ascii_uppercase().chars() {
            if "WUBRG".contains(ch) && !letters.contains(ch) && letters.len() < 2 {
                letters.push(ch);
            }
        }
        if !letters.is_empty() {
            out.insert("pinlineColors".into(), json!(letters));
        }
    }
    if let Some(leg) = o.get("legendary").and_then(Value::as_bool) {
        out.insert("legendary".into(), json!(leg));
    }
    out.insert("rarity".into(), json!(rarity));
    if let Some(sc) = o.get("setCode").and_then(|x| text(x, MAX_SET)) {
        out.insert("setCode".into(), json!(sc));
    }
    if let Some(cn) = o.get("collectorNumber").and_then(|x| text(x, MAX_COLLECTOR)) {
        out.insert("collectorNumber".into(), json!(cn));
    }
    if let Some(ar) = o.get("artist").and_then(|x| text(x, MAX_ARTIST)) {
        out.insert("artist".into(), json!(ar));
    }
    match o.get("footerNote").and_then(Value::as_str) {
        Some("") => {
            out.insert("footerNote".into(), json!(""));
        }
        Some(_) => {
            let note = o.get("footerNote").and_then(|x| text(x, MAX_FOOTER)).unwrap_or_else(|| "Proxy · Not for sale".into());
            out.insert("footerNote".into(), json!(note));
        }
        None => {
            out.insert("footerNote".into(), json!("Proxy · Not for sale"));
        }
    }
    out.insert("art".into(), clean_art(o.get("art")));
    out.insert("artTransform".into(), art_transform);
    out.insert("textBoxOpacity".into(), json!(text_box_opacity));
    out.insert("fontScale".into(), json!(font_scale));
    out.insert("fontStyle".into(), json!(font_style));
    let group_name = o.get("group").and_then(|x| text(x, MAX_GROUP)).unwrap_or_default();
    if !group_name.is_empty() {
        out.insert("group".into(), json!(group_name));
    }
    let spec = Value::Object(out);
    if spec.to_string().len() > MAX_SPEC {
        return Err(bad("Custom card spec is too large."));
    }
    Ok(CleanSpec { name, real_name, oracle_id, group_name, spec })
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    name: String,
    real_name: Option<String>,
    oracle_id: Option<String>,
    group_name: String,
    spec: String,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl Row {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "real_name": self.real_name,
            "oracle_id": self.oracle_id,
            "group_name": self.group_name,
            "spec": serde_json::from_str::<Value>(&self.spec).unwrap_or_else(|_| json!({})),
            "version": self.version,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        })
    }
}

const COLUMNS: &str = "id, name, real_name, oracle_id, group_name, spec, version, created_at, updated_at";

pub async fn list(pool: &SqlitePool, owner: &str, group: Option<&str>, oracle_id: Option<&str>) -> AppResult<Vec<Value>> {
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM custom_cards
         WHERE owner_id = ?1
           AND (?2 IS NULL OR lower(group_name) = lower(?2))
           AND (?3 IS NULL OR oracle_id = ?3)
         ORDER BY updated_at DESC, name COLLATE NOCASE, id"
    )))
    .bind(owner)
    .bind(group.filter(|g| !g.trim().is_empty()))
    .bind(oracle_id.filter(|o| is_scryfall_id(o)))
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(Row::to_json).collect())
}

pub async fn read_optional(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Option<Value>> {
    let found: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM custom_cards WHERE id = ? AND owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_optional(pool)
        .await?;
    Ok(found.map(|r| r.to_json()))
}

pub async fn read(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<Value> {
    read_optional(pool, owner, id).await?.ok_or(AppError::NotFound("custom card"))
}

pub enum SaveBase {
    New,
    Version(i64),
}

const OP_KIND: &str = "custom_card.save";

fn op_key(op_id: &str) -> String {
    format!("custom_card:{op_id}")
}

/// Check if an MCP save `op_id` was already applied for `owner`.
/// Returns `Ok(Some(saved))` if it matches `request_hash`, or `Conflict` if reused for a different call.
pub async fn check_op_receipt(pool: &SqlitePool, owner: &str, op_id: &str, request_hash: &str) -> AppResult<Option<Value>> {
    let key = op_key(op_id);
    let done: Option<(String, String)> = sqlx::query_as("SELECT kind, payload FROM applied_ops WHERE owner_id = ? AND op_id = ?")
        .bind(owner)
        .bind(&key)
        .fetch_optional(pool)
        .await?;
    let Some((kind, payload)) = done else { return Ok(None) };
    let p: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
    if kind != OP_KIND || p["hash"].as_str() != Some(request_hash) {
        return Err(AppError::Conflict("That op_id was already used for a different custom card save.".into()));
    }
    Ok(Some(p["saved"].clone()))
}

async fn save_in_tx(conn: &mut SqliteConnection, owner: &str, id: &str, clean: &CleanSpec, base: SaveBase, at: &str) -> AppResult<Value> {
    let spec_text = clean.spec.to_string();
    let current: Option<(i64, String)> =
        sqlx::query_as("SELECT version, spec FROM custom_cards WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *conn).await?;
    match (current, base) {
        (Some((_, was_spec)), SaveBase::New) => {
            if was_spec != spec_text {
                return Err(AppError::Conflict("A custom card with this id already exists.".into()));
            }
        }
        (Some((version, _)), SaveBase::Version(v)) if v != version => {
            return Err(AppError::Conflict(format!("This custom card was changed somewhere else (version {version}, this copy is {v}). Reload to keep working.")));
        }
        (Some((version, _)), SaveBase::Version(_)) => {
            sqlx::query(
                "UPDATE custom_cards SET name = ?, real_name = ?, oracle_id = ?, group_name = ?, spec = ?, version = version + 1, updated_at = ?
                 WHERE id = ? AND owner_id = ? AND version = ?",
            )
            .bind(&clean.name)
            .bind(&clean.real_name)
            .bind(&clean.oracle_id)
            .bind(&clean.group_name)
            .bind(&spec_text)
            .bind(at)
            .bind(id)
            .bind(owner)
            .bind(version)
            .execute(&mut *conn)
            .await?;
            // Drop any previously synced scanner vectors inside the same transaction so delayed
            // background uploads for earlier versions cannot leave superseded art vectors active.
            sqlx::query("DELETE FROM custom_scan_embeddings WHERE owner_id = ? AND card_key = ?")
                .bind(owner)
                .bind(format!("custom:{id}"))
                .execute(&mut *conn)
                .await?;
        }
        (None, SaveBase::Version(_)) => return Err(AppError::NotFound("custom card")),
        (None, SaveBase::New) => {
            let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM custom_cards WHERE owner_id = ?").bind(owner).fetch_one(&mut *conn).await?;
            if n >= MAX_CUSTOM_CARDS {
                return Err(bad(format!("You have {MAX_CUSTOM_CARDS} custom cards, the most an account keeps. Delete one first.")));
            }
            sqlx::query(
                "INSERT INTO custom_cards (id, owner_id, name, real_name, oracle_id, group_name, spec, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(owner)
            .bind(&clean.name)
            .bind(&clean.real_name)
            .bind(&clean.oracle_id)
            .bind(&clean.group_name)
            .bind(&spec_text)
            .bind(at)
            .bind(at)
            .execute(&mut *conn)
            .await?;
        }
    }
    let saved: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM custom_cards WHERE id = ? AND owner_id = ?")))
        .bind(id)
        .bind(owner)
        .fetch_one(&mut *conn)
        .await?;
    Ok(saved.to_json())
}

pub async fn save(pool: &SqlitePool, owner: &str, id: &str, clean: &CleanSpec, base: SaveBase) -> AppResult<Value> {
    if !is_project_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let saved = save_in_tx(&mut tx, owner, id, clean, base, &at).await?;
    tx.commit().await?;
    Ok(saved)
}

/// Save a custom card with an optional idempotency receipt recorded in `applied_ops` in the same
/// transaction. Returns `(saved_json, replayed)`.
pub async fn save_with_op(
    pool: &SqlitePool,
    owner: &str,
    id: &str,
    clean: &CleanSpec,
    base: SaveBase,
    op_id: Option<&str>,
    request_hash: &str,
) -> AppResult<(Value, bool)> {
    if !is_project_id(id) {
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
            let p: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
            if kind != OP_KIND || p["hash"].as_str() != Some(request_hash) {
                return Err(AppError::Conflict("That op_id was already used for a different custom card save.".into()));
            }
            return Ok((p["saved"].clone(), true));
        }
    }
    let saved = save_in_tx(&mut tx, owner, id, clean, base, &at).await?;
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

pub struct BatchSaveResult {
    pub cards: Vec<Value>,
    pub imported: usize,
    pub kept: usize,
}

/// Atomically import a batch of custom cards in one transaction (per-account `(owner_id, id)`
/// namespace). Validates total capacity before mutating any row. Unless `overwrite` is true, an
/// already-owned card whose saved version is greater than or equal to the pack's `source_version`
/// is kept untouched so re-importing an older pack never silently reverts newer edits.
pub async fn save_batch(pool: &SqlitePool, owner: &str, items: &[(String, CleanSpec, Option<i64>)], overwrite: bool) -> AppResult<BatchSaveResult> {
    let at = now();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut existing: HashMap<&str, i64> = HashMap::new();
    let mut new_count: i64 = 0;
    for (id, _, _) in items {
        let row: Option<(i64,)> =
            sqlx::query_as("SELECT version FROM custom_cards WHERE id = ? AND owner_id = ?").bind(id).bind(owner).fetch_optional(&mut *tx).await?;
        match row {
            Some((ver,)) => {
                existing.insert(id.as_str(), ver);
            }
            None => new_count += 1,
        }
    }
    if new_count > 0 {
        let (owned,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM custom_cards WHERE owner_id = ?").bind(owner).fetch_one(&mut *tx).await?;
        if owned + new_count > MAX_CUSTOM_CARDS {
            return Err(bad(format!(
                "Importing {new_count} new custom card{} would exceed the {MAX_CUSTOM_CARDS}-card limit (you have {owned}). Delete some cards first.",
                if new_count == 1 { "" } else { "s" }
            )));
        }
    }
    let mut saved = Vec::with_capacity(items.len());
    let mut imported = 0usize;
    let mut kept = 0usize;
    for (id, clean, source_version) in items {
        let spec_text = clean.spec.to_string();
        if let Some(&ver) = existing.get(id.as_str()) {
            let should_update = overwrite || source_version.is_some_and(|sv| sv > ver);
            if should_update {
                let next_ver = ver.saturating_add(1).max(source_version.unwrap_or(1));
                sqlx::query(
                    "UPDATE custom_cards SET name = ?, real_name = ?, oracle_id = ?, group_name = ?, spec = ?, version = ?, updated_at = ?
                     WHERE id = ? AND owner_id = ? AND version = ?",
                )
                .bind(&clean.name)
                .bind(&clean.real_name)
                .bind(&clean.oracle_id)
                .bind(&clean.group_name)
                .bind(&spec_text)
                .bind(next_ver)
                .bind(&at)
                .bind(id)
                .bind(owner)
                .bind(ver)
                .execute(&mut *tx)
                .await?;
                // Drop superseded vectors when a batch import replaces an existing card so delayed or
                // failed re-embedding cannot leave the previous artwork active, while keeping unchanged cards.
                sqlx::query("DELETE FROM custom_scan_embeddings WHERE owner_id = ? AND card_key = ?")
                    .bind(owner)
                    .bind(format!("custom:{id}"))
                    .execute(&mut *tx)
                    .await?;
                imported += 1;
            } else {
                kept += 1;
            }
        } else {
            let init_ver = source_version.unwrap_or(1).max(1);
            sqlx::query(
                "INSERT INTO custom_cards (id, owner_id, name, real_name, oracle_id, group_name, spec, version, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(owner)
            .bind(&clean.name)
            .bind(&clean.real_name)
            .bind(&clean.oracle_id)
            .bind(&clean.group_name)
            .bind(&spec_text)
            .bind(init_ver)
            .bind(&at)
            .bind(&at)
            .execute(&mut *tx)
            .await?;
            imported += 1;
        }
        let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM custom_cards WHERE id = ? AND owner_id = ?")))
            .bind(id)
            .bind(owner)
            .fetch_one(&mut *tx)
            .await?;
        saved.push(row.to_json());
    }
    tx.commit().await?;
    Ok(BatchSaveResult { cards: saved, imported, kept })
}

pub async fn delete(pool: &SqlitePool, owner: &str, id: &str) -> AppResult<bool> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let affected = sqlx::query("DELETE FROM custom_cards WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if affected > 0 {
        sqlx::query("DELETE FROM custom_scan_embeddings WHERE owner_id = ? AND card_key = ?")
            .bind(owner)
            .bind(format!("custom:{id}"))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(affected > 0)
}

/// Layouts with a picture on each side. Every other multi-part card (adventure, split, flip, rooms)
/// prints all its parts on one side.
const TWO_SIDED: [&str; 4] = ["transform", "modal_dfc", "reversible_card", "double_faced_token"];

/// The rules of a card whose parts share one side: the first part's, then each other part under a
/// line with its name, cost, type and size.
fn one_sided_rules(faces: &[Value]) -> String {
    let text = |f: &Value, k: &str| f[k].as_str().unwrap_or("").to_string();
    let mut lines = vec![text(&faces[0], "oracle_text")];
    for f in &faces[1..] {
        let mut title = text(f, "name");
        if !text(f, "mana_cost").is_empty() {
            title = format!("{title} {}", text(f, "mana_cost"));
        }
        title = format!("{title} ({})", text(f, "type_line"));
        if !text(f, "power").is_empty() {
            title = format!("{title} {}/{}", text(f, "power"), text(f, "toughness"));
        }
        lines.push(title);
        lines.push(text(f, "oracle_text"));
    }
    lines.retain(|l| !l.is_empty());
    lines.join("\n")
}

/// Seed data from Yama's Scryfall catalog so the studio can prefill a reskin of any real card.
pub async fn card_seed(pool: &SqlitePool, oracle_id: &str) -> AppResult<Value> {
    type SeedRow = (
        String,
        String,
        Option<String>,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    );
    let found: Option<SeedRow> = sqlx::query_as(
        "SELECT oracle_id, name, mana_cost, type_line, oracle_text, power, toughness, loyalty, colors, rarity, artist, default_printing, faces, IFNULL(layout, '')
         FROM cards WHERE oracle_id = ?",
    )
    .bind(oracle_id)
    .fetch_optional(pool)
    .await?;
    let (oid, name, mana_cost, type_line, oracle_text, power, toughness, loyalty, colors, rarity, artist, default_printing, faces_raw, layout) =
        found.ok_or(AppError::NotFound("card"))?;
    let faces = faces_raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|f| {
            json!({
                "name": f["name"].as_str().unwrap_or(""),
                "mana_cost": f["mana_cost"].as_str(),
                "type_line": f["type_line"].as_str().unwrap_or(""),
                "oracle_text": f["oracle_text"].as_str().unwrap_or(""),
                "power": f["power"].as_str(),
                "toughness": f["toughness"].as_str(),
                "loyalty": f["loyalty"].as_str(),
                "colors": f["colors"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<String>()).unwrap_or_default(),
            })
        })
        .collect::<Vec<_>>();
    if faces.len() > 1 && !layout.is_empty() && !TWO_SIDED.contains(&layout.as_str()) {
        let mut seed = faces[0].clone();
        seed["oracle_text"] = json!(one_sided_rules(&faces));
        seed["oracle_id"] = json!(oid);
        seed["rarity"] = json!(rarity);
        seed["artist"] = json!(artist);
        seed["printing_id"] = json!(default_printing);
        seed["faces"] = json!([]);
        return Ok(seed);
    }
    Ok(json!({
        "oracle_id": oid,
        "name": name,
        "mana_cost": mana_cost,
        "type_line": type_line,
        "oracle_text": oracle_text,
        "power": power,
        "toughness": toughness,
        "loyalty": loyalty,
        "colors": colors,
        "rarity": rarity,
        "artist": artist,
        "printing_id": default_printing,
        "faces": faces,
    }))
}

pub async fn card_seed_by_name(pool: &SqlitePool, name: &str) -> AppResult<Value> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_NAME {
        return Err(bad("Give a card name."));
    }
    let front = trimmed.split(" // ").next().unwrap_or(trimmed).trim();
    let oid: Option<(String,)> = sqlx::query_as(
        "SELECT c.oracle_id FROM card_names n JOIN cards c ON c.oracle_id = n.oracle_id
         WHERE n.name = ? OR n.name = ?
         ORDER BY c.type_line LIKE 'Token%', c.name = ? DESC, json_extract(c.legalities, '$.commander') IS NOT 'legal'
         LIMIT 1",
    )
    .bind(trimmed)
    .bind(front)
    .bind(trimmed)
    .fetch_optional(pool)
    .await?;
    let (oid,) = oid.ok_or(AppError::NotFound("card"))?;
    card_seed(pool, &oid).await
}

// ── routes ──────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    oracle_id: Option<String>,
}

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Query(q): Query<ListQuery>) -> AppResult<Json<Value>> {
    Ok(Json(json!({"cards": list(&st.pool, &user.id, q.group.as_deref(), q.oracle_id.as_deref()).await?, "max": MAX_CUSTOM_CARDS})))
}

async fn get_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    Ok(Json(read(&st.pool, &user.id, &id).await?))
}

#[derive(Deserialize)]
struct PutBody {
    spec: Value,
    /// 0 for a new card, or the saved version this edit came from.
    #[serde(default)]
    version: i64,
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<PutBody>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let clean = clean_spec(&body.spec)?;
    let base = if body.version <= 0 { SaveBase::New } else { SaveBase::Version(body.version) };
    Ok(Json(save(&st.pool, &user.id, &id, &clean, base).await?))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("custom card"));
    }
    Ok(Json(json!({"deleted": id})))
}

#[derive(Deserialize)]
struct BatchItem {
    id: String,
    spec: Value,
    #[serde(default)]
    version: Option<i64>,
}

#[derive(Deserialize)]
struct BatchBody {
    cards: Vec<BatchItem>,
    #[serde(default)]
    overwrite: bool,
}

async fn batch_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Json(body): Json<BatchBody>) -> AppResult<Json<Value>> {
    if body.cards.is_empty() || body.cards.len() > MAX_BATCH {
        return Err(bad(format!("cards: 1 to {MAX_BATCH} custom cards per batch")));
    }
    st.limits.custom_card_imports.check_user_n(&user, body.cards.len())?;
    let mut prepared = Vec::with_capacity(body.cards.len());
    let mut seen_ids = HashSet::with_capacity(body.cards.len());
    for (i, item) in body.cards.iter().enumerate() {
        if !is_project_id(&item.id) {
            return Err(bad(format!("cards[{i}].id: 8 to 64 letters, digits, - or _")));
        }
        if !seen_ids.insert(item.id.as_str()) {
            return Err(bad(format!("cards[{i}].id: duplicate custom card id in batch")));
        }
        prepared.push((item.id.clone(), clean_spec(&item.spec)?, item.version.filter(|v| (1..=1_000_000_000).contains(v))));
    }
    let res = save_batch(&st.pool, &user.id, &prepared, body.overwrite).await?;
    Ok(Json(json!({"cards": res.cards, "imported": res.imported, "kept": res.kept})))
}

async fn card_seed_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(oracle_id): Path<String>) -> AppResult<Json<Value>> {
    if !is_scryfall_id(&oracle_id) {
        return Err(AppError::NotFound("card"));
    }
    st.limits.print_lookups.check_user(&user)?;
    Ok(Json(card_seed(&st.pool, &oracle_id).await?))
}

#[derive(Deserialize)]
struct SeedNameQuery {
    name: String,
}

async fn card_seed_by_name_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Query(q): Query<SeedNameQuery>) -> AppResult<Json<Value>> {
    st.limits.print_lookups.check_user(&user)?;
    Ok(Json(card_seed_by_name(&st.pool, &q.name).await?))
}
