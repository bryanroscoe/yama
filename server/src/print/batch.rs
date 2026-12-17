//! A finished batch of a print project recorded in the collection, as proxies (docs/features.md,
//! "Print proxies"). Bryan, 16 Dec 2026: completed home proxy print projects go into inventory.
//!
//! Only when asked: marking a project done, printing it or exporting its fronts or backs records
//! nothing. Each batch is one request with the caller's batch id (the page's, made when its dialog
//! opens; the MCP's staged change id), kept in `print_batches` under a hash of the owner and that
//! id, so a retried or repeated request adds its proxies once. Each card line becomes proxy copies
//! of a printing: the Scryfall printing the line pictures when it pictures one, else Yama's
//! reference printing of the card (an MPC Autofill scan or an upload names no printing). A line
//! Yama knows no card for (an upload or a custom card of nothing real) is left out and said so.
//! A double-faced card is one card, so once.

use crate::collection::deck_box::printing_for;
use crate::collection::{CopyKind, Op, OpKind, apply_op, en, nm};
use crate::error::{AppError, AppResult};
use crate::util::{now, sha256_hex};
use serde_json::{Value, json};
use sqlx::{Sqlite, SqlitePool, Transaction};

/// Sets one batch may record.
pub const MAX_SETS: i64 = 100;

/// One printing a batch adds, per set.
struct Planned {
    name: String,
    scryfall_id: String,
    set: String,
    number: String,
    per_set: i64,
    /// The printing the line pictures, rather than Yama's reference printing of the card.
    exact: bool,
    /// Copies of this batch already in the collection (entered by hand), not added again.
    credited: i64,
}

struct Plan {
    lines: Vec<Planned>,
    /// Cards with no card Yama knows: (name, copies per set).
    skipped: Vec<(String, i64)>,
    sets: i64,
}

impl Plan {
    fn qty(&self, l: &Planned) -> i64 {
        l.per_set * self.sets - l.credited
    }

    fn copies(&self) -> i64 {
        self.lines.iter().map(|l| self.qty(l)).sum()
    }

    fn to_json(&self) -> Value {
        json!({
            "copies": self.copies(),
            "lines": self.lines.iter().map(|l| json!({"name": l.name, "scryfall_id": l.scryfall_id, "set": l.set, "number": l.number, "qty": self.qty(l), "credited": l.credited, "exact": l.exact})).collect::<Vec<_>>(),
            "skipped": self.skipped.iter().map(|(n, q)| json!({"name": n, "qty": q * self.sets})).collect::<Vec<_>>(),
        })
    }
}

/// Copies of a card a batch should not add, because they are already in the collection (entered
/// by hand before the batch was recorded): by the card's name as the project names it.
#[derive(Clone, Debug, PartialEq)]
pub struct Credit {
    pub name: String,
    pub qty: i64,
}

/// Takes `credits` off the plan. Each must name a card in it, no more copies than the batch adds,
/// and copies that are there: proxies of that card in the destination (`container`, or none).
async fn credit(tx: &mut Transaction<'_, Sqlite>, owner: &str, plan: &mut Plan, credits: &[Credit], container: Option<&str>) -> AppResult<()> {
    for c in credits {
        if c.qty < 1 {
            return Err(AppError::bad(format!("already_recorded {}: a whole number of copies from 1", c.name)));
        }
        let sets = plan.sets;
        let line = plan.lines.iter_mut().find(|l| l.name.eq_ignore_ascii_case(c.name.trim())).ok_or_else(|| AppError::bad(format!("already_recorded: \"{}\" isn't a card this batch adds", c.name)))?;
        line.credited += c.qty;
        if line.credited > line.per_set * sets {
            return Err(AppError::bad(format!("already_recorded: this batch adds {} {}, fewer than the {} said to be in already", line.per_set * sets, line.name, line.credited)));
        }
        let (there,): (i64,) = sqlx::query_as(
            "SELECT COALESCE(SUM(i.qty), 0) FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id
             WHERE i.owner_id = ? AND i.proxy = 1 AND IFNULL(i.container_id, '') = IFNULL(?, '')
               AND p.oracle_id = (SELECT oracle_id FROM printings WHERE scryfall_id = ?)",
        )
        .bind(owner)
        .bind(container)
        .bind(&line.scryfall_id)
        .fetch_one(&mut **tx)
        .await?;
        if there < line.credited {
            return Err(AppError::bad(format!("already_recorded: {} proxies of {} are in that place, not {}", there, line.name, line.credited)));
        }
    }
    Ok(())
}

/// The printing a picture names, when it is a Scryfall printing Yama has.
async fn pictured(tx: &mut Transaction<'_, Sqlite>, front: &Value) -> AppResult<Option<(String, String, String, String)>> {
    if front["src"] != "scryfall" {
        return Ok(None);
    }
    let Some(id) = front["id"].as_str() else { return Ok(None) };
    Ok(sqlx::query_as("SELECT scryfall_id, oracle_id, set_code, collector_number FROM printings WHERE scryfall_id = ?").bind(id).fetch_optional(&mut **tx).await?)
}

/// What a project's document adds per set, lines of one printing together.
async fn plan(tx: &mut Transaction<'_, Sqlite>, doc: &Value, sets: i64) -> AppResult<Plan> {
    let mut out = Plan { lines: Vec::new(), skipped: Vec::new(), sets };
    for c in doc["cards"].as_array().into_iter().flatten() {
        let name = c["name"].as_str().unwrap_or("").to_string();
        let count = c["count"].as_i64().unwrap_or(1).max(1);
        let oracle = c["oracleId"].as_str();
        let found = match pictured(tx, &c["front"]).await? {
            Some((id, of, set, number)) if oracle.is_none_or(|o| o == of) => Some((id, set, number, true)),
            _ => match oracle {
                Some(o) => printing_for(tx, o, None).await?.map(|p| (p.scryfall_id, p.set_code, p.collector_number, false)),
                None => None,
            },
        };
        let Some((scryfall_id, set, number, exact)) = found else {
            out.skipped.push((name, count));
            continue;
        };
        match out.lines.iter_mut().find(|l| l.scryfall_id == scryfall_id) {
            Some(l) => l.per_set += count,
            None => out.lines.push(Planned { name, scryfall_id, set, number, per_set: count, exact, credited: 0 }),
        }
    }
    Ok(out)
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    project_id: String,
    project_name: String,
    project_version: i64,
    sets: i64,
    container_id: Option<String>,
    copies: i64,
    lines: String,
    created_at: String,
    container_name: Option<String>,
}

impl Row {
    fn to_json(&self) -> Value {
        let lines: Value = serde_json::from_str(&self.lines).unwrap_or_else(|_| json!({}));
        json!({
            "id": self.id, "project_id": self.project_id, "project_name": self.project_name, "project_version": self.project_version,
            "sets": self.sets, "container_id": self.container_id, "container_name": self.container_name, "copies": self.copies,
            "lines": lines["lines"], "skipped": lines["skipped"], "created_at": self.created_at,
        })
    }
}

const SELECT: &str = "SELECT b.id, b.project_id, b.project_name, b.project_version, b.sets, b.container_id, b.copies, b.lines, b.created_at, c.name AS container_name
     FROM print_batches b LEFT JOIN containers c ON c.id = b.container_id AND c.owner_id = b.owner_id";

/// A batch's stored id: the owner's and the caller's id together, so it can't meet another account's.
fn stored_id(owner: &str, key: &str) -> String {
    format!("pb-{}", &sha256_hex(&format!("{owner}\n{key}"))[..32])
}

/// The caller's batch id: 8 to 64 letters, digits, - or _.
pub fn check_key(key: &str) -> AppResult<()> {
    if (8..=64).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        Ok(())
    } else {
        Err(AppError::bad("batch_id: 8 to 64 letters, digits, - or _"))
    }
}

fn check_sets(sets: i64) -> AppResult<()> {
    if (1..=MAX_SETS).contains(&sets) { Ok(()) } else { Err(AppError::bad(format!("sets: a whole number from 1 to {MAX_SETS}"))) }
}

/// The batches recorded from a project, newest first.
pub async fn list(pool: &SqlitePool, owner: &str, project: &str) -> AppResult<Vec<Value>> {
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!("{SELECT} WHERE b.owner_id = ? AND b.project_id = ? ORDER BY b.created_at DESC, b.id")))
        .bind(owner)
        .bind(project)
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(Row::to_json).collect())
}

/// What `sets` of the project would add, as it is saved now (less `credits`), with its version and status.
pub async fn preview(pool: &SqlitePool, owner: &str, project: &str, sets: i64, credits: &[Credit], container: Option<&str>) -> AppResult<Value> {
    check_sets(sets)?;
    let mut tx = pool.begin().await?;
    let (name, doc, version, status): (String, String, i64, String) =
        sqlx::query_as("SELECT name, doc, version, status FROM print_projects WHERE id = ? AND owner_id = ?").bind(project).bind(owner).fetch_optional(&mut *tx).await?.ok_or(AppError::NotFound("print project"))?;
    let doc: Value = serde_json::from_str(&doc).unwrap_or_else(|_| json!({}));
    let mut plan = plan(&mut tx, &doc, sets).await?;
    credit(&mut tx, owner, &mut plan, credits, container).await?;
    let mut out = plan.to_json();
    out["project_name"] = json!(name);
    out["version"] = json!(version);
    out["status"] = json!(status);
    out["sets"] = json!(sets);
    Ok(out)
}

/// Record a finished batch: `sets` of every card in the project (as saved at `version`, when
/// given) added to the collection as proxies, unfiled or in `container`, less `credits` (copies
/// already there). The project must be marked done. Returns the receipt and whether it was
/// recorded before (same `key`): then nothing is added again. A `key` used for a different batch
/// is refused. Credits covering every copy record the batch with nothing added: a project whose
/// proxies were entered by hand, marked received.
#[allow(clippy::too_many_arguments)]
pub async fn record(pool: &SqlitePool, owner: &str, project: &str, key: &str, sets: i64, container: Option<&str>, version: Option<i64>, credits: &[Credit]) -> AppResult<(Value, bool)> {
    check_key(key)?;
    check_sets(sets)?;
    let id = stored_id(owner, key);
    // Read and written under the write lock, so two sends of one batch can't both add it.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let before: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!("{SELECT} WHERE b.id = ? AND b.owner_id = ?"))).bind(&id).bind(owner).fetch_optional(&mut *tx).await?;
    if let Some(b) = before {
        let credited: i64 = credits.iter().map(|c| c.qty).sum();
        let stored: i64 = b.to_json()["lines"].as_array().into_iter().flatten().filter_map(|l| l["credited"].as_i64()).sum();
        if b.project_id != project || b.sets != sets || b.container_id.as_deref() != container || credited != stored {
            return Err(AppError::Conflict("That batch id was already used for a different batch. Nothing was added.".into()));
        }
        return Ok((b.to_json(), true));
    }
    let (name, doc, at, status): (String, String, i64, String) =
        sqlx::query_as("SELECT name, doc, version, status FROM print_projects WHERE id = ? AND owner_id = ?").bind(project).bind(owner).fetch_optional(&mut *tx).await?.ok_or(AppError::NotFound("print project"))?;
    if status != "done" {
        return Err(AppError::bad("Mark the project done before recording a batch of it in the collection."));
    }
    if let Some(v) = version
        && v != at
    {
        return Err(AppError::Conflict(format!("This project was changed since (it is at version {at}, this copy is version {v}). Load it again and check what the batch adds.")));
    }
    if let Some(c) = container {
        let found: Option<String> = sqlx::query_scalar("SELECT id FROM containers WHERE id = ? AND owner_id = ?").bind(c).bind(owner).fetch_optional(&mut *tx).await?;
        found.ok_or(AppError::NotFound("container"))?;
    }
    let doc: Value = serde_json::from_str(&doc).unwrap_or_else(|_| json!({}));
    let mut plan = plan(&mut tx, &doc, sets).await?;
    if plan.lines.is_empty() {
        return Err(AppError::bad("None of this project's cards is a card Yama knows, so there is nothing to record."));
    }
    credit(&mut tx, owner, &mut plan, credits, container).await?;
    for (n, line) in plan.lines.iter().enumerate().filter(|(_, l)| plan.qty(l) > 0) {
        let add = OpKind::Add {
            scryfall_id: line.scryfall_id.clone(),
            qty: plan.qty(line),
            copy: CopyKind { condition: nm(), finish: "nonfoil".into(), lang: en(), proxy: true, ..Default::default() },
            container_id: container.map(String::from),
            purchase_price: None,
            purchase_currency: None,
        };
        apply_op(&mut tx, owner, &Op { op_id: format!("printbatch:{id}:{n}"), device_id: Some("print-batch".into()), op: add }).await?;
    }
    let copies = plan.copies();
    let lines = plan.to_json();
    sqlx::query("INSERT INTO print_batches (id, owner_id, project_id, project_name, project_version, sets, container_id, copies, lines, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(&id)
        .bind(owner)
        .bind(project)
        .bind(&name)
        .bind(at)
        .bind(sets)
        .bind(container)
        .bind(copies)
        .bind(json!({"lines": lines["lines"], "skipped": lines["skipped"]}).to_string())
        .bind(now())
        .execute(&mut *tx)
        .await?;
    let saved: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("{SELECT} WHERE b.id = ? AND b.owner_id = ?"))).bind(&id).bind(owner).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok((saved.to_json(), false))
}
