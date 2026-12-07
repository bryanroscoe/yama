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
use serde_json::{Value, json};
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
        .route("/api/print/profiles/{id}", axum::routing::put(put_route).delete(delete_route))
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
    created_at: String,
    updated_at: String,
}

impl Row {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id, "name": self.name, "printer": self.printer, "paper": self.paper, "notes": self.notes,
            "default": self.is_default, "created_at": self.created_at, "updated_at": self.updated_at,
            "settings": serde_json::from_str::<Value>(&self.settings).unwrap_or_else(|_| json!({})),
        })
    }
}

const COLUMNS: &str = "id, name, settings, printer, paper, notes, is_default, created_at, updated_at";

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

/// Make or replace a profile (its id is the client's). Making one the default takes that from any other.
pub async fn put(pool: &SqlitePool, owner: &str, id: &str, p: &Profile) -> AppResult<Value> {
    if !is_id(id) {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let at = now();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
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

async fn list_route(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Value>> {
    Ok(Json(json!({"profiles": list(&st.pool, &user.id).await?, "max": MAX_PROFILES})))
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    let p = Profile::from_json(&body)?;
    Ok(Json(put(&st.pool, &user.id, &id, &p).await?))
}

async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    if !delete(&st.pool, &user.id, &id).await? {
        return Err(AppError::NotFound("print profile"));
    }
    Ok(Json(json!({"deleted": id})))
}
