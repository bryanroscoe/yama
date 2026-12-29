//! The cut files made from a project, each with the Cut offset it was made with (Bryan, 28 Dec
//! 2026: recalibrating a cutter should reach every project). A new download has the offset as it is
//! now; one already on their computer can't change, so the print log says when it is out of date.
//! The browser writes one as it makes the file, under an id it chooses, so a retry lands once.

use super::gear::{self, Account, Group};
use super::profiles::CUT_MATS;
use super::bad;
use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::now;
use axum::extract::{Path, State};
use axum::{Json, Router};
use serde_json::{Value, json};
use sqlx::SqlitePool;

pub const FORMATS: &[&str] = &["studio3", "dxf", "svg"];
/// Files an account keeps a note of: the oldest go.
const MAX_FILES: i64 = 500;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/print/cut-files/{id}", axum::routing::put(put_route).delete(delete_route))
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    project_id: String,
    project_name: String,
    profile_id: String,
    cutter_id: String,
    mat: String,
    shift_x: f64,
    shift_y: f64,
    format: String,
    made_at: String,
    /// The project's settings as they are now; none once it is deleted.
    settings: Option<String>,
}

/// Whether the project keeps a Cut offset of its own that isn't `current`: made again as it is, its
/// file would have the old one again.
fn keeps_own(f: &Row, current: &Value) -> bool {
    let Some(s) = f.settings.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()) else { return false };
    let own = json!({"cutShiftX": s["cutShiftX"].as_f64().unwrap_or(0.0), "cutShiftY": s["cutShiftY"].as_f64().unwrap_or(0.0)});
    s["liveCutOffset"] != true && !gear::same_offset(&own, current)
}

/// Notes a file made from the owner's project. Sent again, the first stays.
pub async fn put(pool: &SqlitePool, owner: &str, id: &str, v: &Value) -> AppResult<()> {
    if !(8..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err(bad("id: 8 to 64 letters, digits, - or _"));
    }
    let mat = v["mat"].as_str().filter(|m| CUT_MATS.contains(m)).ok_or_else(|| bad("mat: sticky or electrostatic"))?;
    let format = v["format"].as_str().filter(|f| FORMATS.contains(f)).ok_or_else(|| bad("format: studio3, dxf or svg"))?;
    let offset = gear::clean_numbers(Group::CutOffset, &v["offset"])?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let project = v["project_id"].as_str().unwrap_or("");
    let name: Option<String> = sqlx::query_scalar("SELECT name FROM print_projects WHERE id = ? AND owner_id = ?").bind(project).bind(owner).fetch_optional(&mut *tx).await?;
    let name = name.ok_or(AppError::NotFound("print project"))?;
    let profile = v["profile_id"].as_str().unwrap_or("");
    let cutter: Option<String> = sqlx::query_scalar("SELECT cutter_id FROM print_profiles WHERE id = ? AND owner_id = ?").bind(profile).bind(owner).fetch_optional(&mut *tx).await?;
    let cutter = cutter.ok_or(AppError::NotFound("print profile"))?;
    let made = sqlx::query("INSERT INTO print_cut_files (id, owner_id, project_id, project_name, profile_id, cutter_id, mat, shift_x, shift_y, format, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
        .bind(id).bind(owner).bind(project).bind(&name).bind(profile).bind(&cutter).bind(mat).bind(offset["cutShiftX"].as_f64()).bind(offset["cutShiftY"].as_f64()).bind(format).bind(now())
        .execute(&mut *tx).await?.rows_affected();
    if made > 0 {
        sqlx::query("DELETE FROM print_cut_files WHERE owner_id = ?1 AND id IN (SELECT id FROM print_cut_files WHERE owner_id = ?1 ORDER BY made_at DESC, id DESC LIMIT -1 OFFSET ?2)").bind(owner).bind(MAX_FILES).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// The cutter's offset for the file's mat as it is now, or None when nothing says.
fn offset_now(account: &Account, f: &Row) -> Option<Value> {
    let mat = json!({"cutMat": f.mat});
    match account.profiles.iter().find(|p| p.id == f.profile_id) {
        // Switched to another cutter: this file is still for the one it was made for.
        Some(p) if p.cutter_id == f.cutter_id => match account.current(p, Group::CutOffset, &mat) {
            (_, "unset") => None,
            (v, _) => Some(v),
        },
        _ => account.cut_offset(&f.cutter_id, &f.mat),
    }
}

/// The projects whose newest cut file for a mat has an offset that is out of date, newest first.
pub async fn out_of_date(pool: &SqlitePool, owner: &str, project: Option<&str>) -> AppResult<Vec<Value>> {
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT f.id, f.project_id, f.project_name, f.profile_id, f.cutter_id, f.mat, f.shift_x, f.shift_y, f.format, f.made_at, json_extract(p.doc, '$.settings') AS settings
         FROM print_cut_files f LEFT JOIN print_projects p ON p.id = f.project_id AND p.owner_id = f.owner_id
         WHERE f.owner_id = ? AND (? IS NULL OR f.project_id = ?) ORDER BY f.made_at DESC, f.id DESC",
    )
    .bind(owner).bind(project).bind(project)
    .fetch_all(pool).await?;
    if rows.is_empty() {
        return Ok(vec![]);
    }
    let account = gear::read(pool, owner).await?;
    let mut seen: Vec<(&str, &str)> = vec![];
    let mut out = vec![];
    for f in &rows {
        if seen.contains(&(f.project_id.as_str(), f.mat.as_str())) {
            continue;
        }
        seen.push((&f.project_id, &f.mat));
        let made = json!({"cutShiftX": f.shift_x, "cutShiftY": f.shift_y});
        if let Some(current) = offset_now(&account, f).filter(|v| !gear::same_offset(v, &made)) {
            let cutter = account.item("cutter", &f.cutter_id).map(|i| i.name.clone());
            out.push(json!({"id": f.id, "project_id": f.project_id, "project_name": f.project_name, "cutter": cutter, "mat": f.mat, "format": f.format, "made_at": f.made_at, "offset": made, "own_offset": keeps_own(f, &current), "now": current}));
        }
    }
    Ok(out)
}

async fn put_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    put(&st.pool, &user.id, &id, &body).await?;
    Ok(Json(json!({"noted": id})))
}

/// Stops the print log saying a file is out of date.
async fn delete_route(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<Json<Value>> {
    st.limits.print_saves.check_user(&user)?;
    // Every file of that project and mat, or the one before it would be said to be out of date next.
    let gone = sqlx::query("DELETE FROM print_cut_files WHERE owner_id = ?1 AND (project_id, mat) IN (SELECT project_id, mat FROM print_cut_files WHERE id = ?2 AND owner_id = ?1)").bind(&user.id).bind(&id).execute(&st.pool).await?.rows_affected();
    if gone == 0 {
        return Err(AppError::NotFound("cut file"));
    }
    Ok(Json(json!({"deleted": id})))
}
