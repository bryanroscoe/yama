//! Collection: containers, items, offline ops, imports and the CSV export.
//!
//! Every change is an op with a client-generated `op_id`. The server records applied op IDs,
//! so a phone that retries a sync never double-counts. Quantity changes are deltas, which
//! merge cleanly when two devices edit the same card; other fields are last-writer-wins.
//!
//! Bulk changes the server works out itself (an import of another app's export or a pasted list
//! in `import.rs`, a Mythic Tools import in `mythic.rs`, "Add to my collection" for a deck in
//! `deck_box.rs`) are planned against the collection as it stands and
//! applied as the same ops, in one transaction.

pub mod deck_box;
pub mod import;
pub mod mythic;
pub mod sections;

use crate::auth::CurrentUser;
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::{new_id, now};
use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::response::IntoResponse;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, SqlitePool, Transaction};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/collection", get(list_items))
        .route("/api/collection/recent", get(recent_adds))
        .route("/api/collection/summary", get(summary))
        .route("/api/collection/ops", post(apply_ops))
        .route("/api/collection/export.csv", get(export_csv))
        .route("/api/containers", get(list_containers).post(create_container))
        .route("/api/containers/{id}", patch(edit_container).delete(delete_container))
        .merge(mythic::router())
        .merge(import::router())
        .merge(deck_box::router())
}

pub const KINDS: [&str; 4] = ["binder", "deck", "list", "box"];
/// What a copy's condition, finish and language may be in an op a client sends. The language
/// codes are Scryfall's.
pub const CONDITIONS: [&str; 5] = ["NM", "LP", "MP", "HP", "DMG"];
pub const FINISHES: [&str; 3] = ["nonfoil", "foil", "etched"];
pub const LANGS: [&str; 18] = ["en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru", "zhs", "zht", "he", "la", "grc", "ar", "sa", "ph", "qya"];
/// Ops in one request. The pages send a handful; a scanning session sends them as it goes.
pub const MAX_OPS: usize = 500;
/// Copies one op may add, take or split off.
pub const MAX_OP_QTY: i64 = 10_000;
/// A copy's note, in characters.
pub const NOTE_MAX: usize = 1_000;
/// A container's name, in characters, and how many containers one account may make by hand.
pub const CONTAINER_NAME_MAX: usize = 80;
pub const CONTAINERS_MAX: i64 = 500;

// ── ops ────────────────────────────────────────────────────────────────────

/// Fields that, together with the printing and container, make two copies interchangeable.
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct CopyKind {
    #[serde(default = "nm")]
    pub condition: String,
    #[serde(default = "nonfoil")]
    pub finish: String,
    #[serde(default = "en")]
    pub lang: String,
    #[serde(default)]
    pub altered: bool,
    #[serde(default)]
    pub signed: bool,
    #[serde(default)]
    pub misprint: bool,
    #[serde(default)]
    pub proxy: bool,
}

pub(crate) fn nm() -> String {
    "NM".into()
}
pub(crate) fn nonfoil() -> String {
    "nonfoil".into()
}
pub(crate) fn en() -> String {
    "en".into()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OpKind {
    /// Add copies. Merges into an identical row if there is one.
    Add {
        scryfall_id: String,
        qty: i64,
        #[serde(flatten)]
        copy: CopyKind,
        container_id: Option<String>,
        purchase_price: Option<f64>,
        purchase_currency: Option<String>,
    },
    /// Change a row's quantity by `delta`. A row that reaches 0 is removed.
    Adjust { item_id: String, delta: i64 },
    /// Change fields. If the result matches another row, the two merge.
    Update {
        item_id: String,
        condition: Option<String>,
        finish: Option<String>,
        lang: Option<String>,
        #[serde(default, deserialize_with = "crate::util::double_option")]
        container_id: Option<Option<String>>,
        #[serde(default, deserialize_with = "crate::util::double_option")]
        purchase_price: Option<Option<f64>>,
        #[serde(default, deserialize_with = "crate::util::double_option")]
        note: Option<Option<String>>,
        proxy: Option<bool>,
        /// The artist altered the card, or signed it.
        #[serde(default)]
        altered: Option<bool>,
        #[serde(default)]
        signed: Option<bool>,
        /// Another printing of the same card (the row was filed under the wrong one).
        #[serde(default)]
        scryfall_id: Option<String>,
        /// Change only this many of the row's copies, split off into their own row (merging into a
        /// matching one). Fewer copies left than this: the whole row changes. No row: nothing.
        #[serde(default)]
        split: Option<i64>,
        /// Optional provenance targets naming the originating `add` ops whose copies are being
        /// moved, so reverse replay can attribute moves across merged rows accurately.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        for_ops: Vec<RecentMoveTarget>,
    },
    Remove { item_id: String },
}

/// Identifies a specific recent add operation and quantity covered by an `update` move.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct RecentMoveTarget {
    pub op_id: String,
    pub qty: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Op {
    pub op_id: String,
    pub device_id: Option<String>,
    #[serde(flatten)]
    pub op: OpKind,
}

#[derive(Serialize)]
struct OpsResult {
    applied: usize,
    skipped_duplicates: usize,
}

/// The longest id an op may name (a Scryfall id or one of Yama's own, both UUIDs).
const MAX_ID: usize = 64;

/// An op as a client sent it, checked before anything is written. `apply_op` is also called by
/// Yama's own code (the Mythic Tools import, deck boxes, the MCP's staged changes), which builds
/// its ops from values it has read or checked itself; a request can say anything. So the values
/// a shared collection page and its CSV print (condition, finish, language) must be ones Yama
/// knows, and counts, prices, notes and ids are bounded (every op's JSON is kept in
/// `applied_ops`, whether or not it found a row to change).
///
/// Returns a language to look up in card data, when the op names one that is shaped like a
/// code but isn't in `LANGS`: "change printing" sends the printing's own language, and Scryfall
/// may add one before this list hears of it (`known_lang`).
fn check_client_op(op: &Op) -> AppResult<Option<&str>> {
    fn one_of(what: &str, value: &str, allowed: &[&str]) -> AppResult<()> {
        if allowed.contains(&value) { Ok(()) } else { Err(AppError::bad(format!("{what} must be one of {}", allowed.join(", ")))) }
    }
    /// A language in the list, or (returned) one shaped like a code, to be looked up.
    fn lang(value: &str) -> AppResult<Option<&str>> {
        if LANGS.contains(&value) {
            Ok(None)
        } else if (2..=3).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_lowercase()) {
            Ok(Some(value))
        } else {
            Err(unknown_lang())
        }
    }
    fn id(value: &str) -> AppResult<()> {
        if value.is_empty() || value.len() > MAX_ID { Err(AppError::bad("that isn't a card or copy id")) } else { Ok(()) }
    }
    fn price(p: Option<f64>) -> AppResult<()> {
        if p.is_some_and(|p| !p.is_finite() || !(0.0..=10_000_000.0).contains(&p)) {
            return Err(AppError::bad("a purchase price must be a number from 0 up"));
        }
        Ok(())
    }
    if op.op_id.trim().is_empty() || op.op_id.len() > 100 || op.device_id.as_deref().is_some_and(|d| d.len() > 100) {
        return Err(AppError::bad("each op needs an op_id of at most 100 characters"));
    }
    let mut to_look_up = None;
    match &op.op {
        OpKind::Add { scryfall_id, qty, copy, purchase_price, purchase_currency, container_id } => {
            id(scryfall_id)?;
            if let Some(c) = container_id {
                id(c)?;
            }
            if !(1..=MAX_OP_QTY).contains(qty) {
                return Err(AppError::bad(format!("add needs a quantity from 1 to {MAX_OP_QTY}")));
            }
            one_of("condition", &copy.condition, &CONDITIONS)?;
            one_of("finish", &copy.finish, &FINISHES)?;
            to_look_up = lang(&copy.lang)?;
            price(*purchase_price)?;
            if purchase_currency.as_deref().is_some_and(|c| c.len() != 3 || !c.bytes().all(|b| b.is_ascii_uppercase())) {
                return Err(AppError::bad("purchase_currency must be a three-letter code such as USD"));
            }
        }
        OpKind::Adjust { item_id, delta } => {
            id(item_id)?;
            if !(-MAX_OP_QTY..=MAX_OP_QTY).contains(delta) {
                return Err(AppError::bad(format!("adjust changes at most {MAX_OP_QTY} copies at a time")));
            }
        }
        OpKind::Update { item_id, condition, finish, lang: new_lang, container_id, purchase_price, note, scryfall_id, split, for_ops, .. } => {
            id(item_id)?;
            if let Some(p) = scryfall_id {
                id(p)?;
            }
            if let Some(Some(c)) = container_id {
                id(c)?;
            }
            if let Some(c) = condition {
                one_of("condition", c, &CONDITIONS)?;
            }
            if let Some(f) = finish {
                one_of("finish", f, &FINISHES)?;
            }
            if let Some(l) = new_lang {
                to_look_up = lang(l)?;
            }
            price(purchase_price.flatten())?;
            if note.as_ref().is_some_and(|n| n.as_deref().is_some_and(|n| n.chars().count() > NOTE_MAX)) {
                return Err(AppError::bad(format!("a note can have at most {NOTE_MAX} characters")));
            }
            if split.is_some_and(|n| n > MAX_OP_QTY) {
                return Err(AppError::bad(format!("split moves at most {MAX_OP_QTY} copies at a time")));
            }
            if for_ops.len() > MAX_OPS {
                return Err(AppError::bad(format!("for_ops accepts at most {MAX_OPS} entries")));
            }
            let mut target_total: i64 = 0;
            for target in for_ops {
                if target.op_id.trim().is_empty() || target.op_id.len() > 100 {
                    return Err(AppError::bad("each for_ops entry needs an op_id of at most 100 characters"));
                }
                if !(1..=MAX_OP_QTY).contains(&target.qty) {
                    return Err(AppError::bad(format!("each for_ops entry needs a quantity from 1 to {MAX_OP_QTY}")));
                }
                target_total = target_total.saturating_add(target.qty);
            }
            if target_total > MAX_OP_QTY || split.is_some_and(|n| target_total > n) {
                return Err(AppError::bad("for_ops quantities cannot exceed the moved quantity"));
            }
        }
        OpKind::Remove { item_id } => id(item_id)?,
    }
    Ok(to_look_up)
}

fn unknown_lang() -> AppError {
    AppError::bad(format!("lang must be one of {}", LANGS.join(", ")))
}

/// Whether card data has a printing in this language (for a code `LANGS` doesn't list).
async fn known_lang(pool: &SqlitePool, lang: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM printings WHERE lang = ?)").bind(lang).fetch_one(pool).await?)
}

async fn apply_ops(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Json(ops): Json<Vec<Op>>,
) -> AppResult<Json<OpsResult>> {
    if ops.len() > MAX_OPS {
        return Err(AppError::bad(format!("send at most {MAX_OPS} changes at a time")));
    }
    let mut looked_up: Vec<&str> = Vec::new();
    for op in &ops {
        if let Some(lang) = check_client_op(op)?
            && !looked_up.contains(&lang)
        {
            looked_up.push(lang);
        }
    }
    st.limits.collection_writes.check_user(&user)?;
    for lang in looked_up {
        if !known_lang(&st.pool, lang).await? {
            return Err(unknown_lang());
        }
    }
    let mut tx = st.pool.begin().await?;
    let (mut applied, mut skipped) = (0, 0);
    for op in ops {
        if apply_op(&mut tx, &user.id, &op).await? {
            applied += 1;
        } else {
            skipped += 1;
        }
    }
    tx.commit().await?;
    Ok(Json(OpsResult { applied, skipped_duplicates: skipped }))
}

/// Apply one op. Returns false if this op was already applied.
pub async fn apply_op(tx: &mut Transaction<'_, Sqlite>, owner: &str, op: &Op) -> AppResult<bool> {
    let fresh = sqlx::query(
        "INSERT INTO applied_ops (op_id, owner_id, device_id, kind, payload, applied_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(owner_id, op_id) DO NOTHING",
    )
    .bind(&op.op_id)
    .bind(owner)
    .bind(&op.device_id)
    .bind(op_name(&op.op))
    .bind(serde_json::to_string(&op.op).map_err(anyhow::Error::from)?)
    .bind(now())
    .execute(&mut **tx)
    .await?
    .rows_affected()
        == 1;
    if !fresh {
        return Ok(false);
    }
    match &op.op {
        OpKind::Add { scryfall_id, qty, copy, container_id, purchase_price, purchase_currency } => {
            if *qty <= 0 {
                return Err(AppError::bad("add needs a positive quantity"));
            }
            check_container(tx, owner, container_id.as_deref()).await?;
            add_copies(tx, owner, scryfall_id, *qty, copy, container_id.as_deref(), *purchase_price, purchase_currency.as_deref())
                .await?;
        }
        OpKind::Adjust { item_id, delta } => {
            let item_id = &resolve_item(tx, owner, item_id).await?;
            let Some(item) = load_item(tx, owner, item_id).await? else {
                record_op_effect(tx, owner, &op.op_id, &op.op, &OpEffect::default()).await?;
                return Ok(true);
            };
            let qty = item.qty;
            if qty == 0 || *delta == 0 {
                record_op_effect(tx, owner, &op.op_id, &op.op, &OpEffect::default()).await?;
                return Ok(true);
            }
            let actual_qty = if *delta < 0 { qty.min(-*delta) } else { *delta };
            let next = (qty + delta).max(0);
            if actual_qty > 0 {
                let eff = OpEffect {
                    scryfall_id: item.scryfall_id.clone(),
                    copy: item.copy_kind(),
                    from_container: item.container_id.clone(),
                    to_scryfall_id: None,
                    to_copy: None,
                    to_container: None,
                    qty: actual_qty,
                    emptied_source: *delta < 0 && next == 0,
                };
                record_op_effect(tx, owner, &op.op_id, &op.op, &eff).await?;
            }
            if next == 0 {
                sqlx::query("DELETE FROM collection_items WHERE id = ?").bind(item_id).execute(&mut **tx).await?;
            } else {
                sqlx::query("UPDATE collection_items SET qty = ?, updated_at = ? WHERE id = ?")
                    .bind(next)
                    .bind(now())
                    .bind(item_id)
                    .execute(&mut **tx)
                    .await?;
            }
        }
        OpKind::Update { item_id, condition, finish, lang, container_id, purchase_price, note, proxy, altered, signed, scryfall_id, split, .. } => {
            if finish.as_deref().is_some_and(|f| !matches!(f, "nonfoil" | "foil" | "etched")) {
                return Err(AppError::bad("finish must be nonfoil, foil or etched"));
            }
            if split.is_some_and(|n| n <= 0) {
                return Err(AppError::bad("split needs a positive number of copies"));
            }
            let item_id = &resolve_item(tx, owner, item_id).await?;
            let Some(item) = load_item(tx, owner, item_id).await? else {
                record_op_effect(tx, owner, &op.op_id, &op.op, &OpEffect::default()).await?;
                return Ok(true);
            };
            if let Some(Some(c)) = container_id {
                check_container(tx, owner, Some(c)).await?;
            }
            let printing = match scryfall_id {
                Some(p) if *p != item.scryfall_id => {
                    check_same_card(tx, &item.scryfall_id, p).await?;
                    p.clone()
                }
                _ => item.scryfall_id.clone(),
            };
            let copy = CopyKind {
                condition: condition.clone().unwrap_or(item.condition.clone()),
                finish: finish.clone().unwrap_or(item.finish.clone()),
                lang: lang.clone().unwrap_or(item.lang.clone()),
                altered: altered.unwrap_or(item.altered),
                signed: signed.unwrap_or(item.signed),
                misprint: item.misprint,
                proxy: proxy.unwrap_or(item.proxy),
            };
            let container = container_id.clone().unwrap_or(item.container_id.clone());
            let price = purchase_price.unwrap_or(item.purchase_price);
            let note = note.clone().unwrap_or(item.note.clone());
            let from_card = card_copy_key(
                &item.scryfall_id,
                &item.condition,
                &item.finish,
                &item.lang,
                item.altered,
                item.signed,
                item.misprint,
                item.proxy,
            );
            let to_card = card_copy_key(
                &printing,
                &copy.condition,
                &copy.finish,
                &copy.lang,
                copy.altered,
                copy.signed,
                copy.misprint,
                copy.proxy,
            );
            let moved_qty = split.map(|n| n.min(item.qty)).unwrap_or(item.qty);
            if moved_qty > 0 && (from_card != to_card || item.container_id != container) {
                let eff = OpEffect {
                    scryfall_id: item.scryfall_id.clone(),
                    copy: item.copy_kind(),
                    from_container: item.container_id.clone(),
                    to_scryfall_id: Some(printing.clone()),
                    to_copy: Some(copy.clone()),
                    to_container: Some(container.clone()),
                    qty: moved_qty,
                    emptied_source: moved_qty >= item.qty,
                };
                record_op_effect(tx, owner, &op.op_id, &op.op, &eff).await?;
            } else {
                record_op_effect(tx, owner, &op.op_id, &op.op, &OpEffect::default()).await?;
            }
            if let Some(n) = *split
                && n < item.qty
            {
                sqlx::query("UPDATE collection_items SET qty = qty - ?, updated_at = ? WHERE id = ?")
                    .bind(n)
                    .bind(now())
                    .bind(item_id)
                    .execute(&mut **tx)
                    .await?;
                let to = add_copies(tx, owner, &printing, n, &copy, container.as_deref(), price, item.purchase_currency.as_deref()).await?;
                // The copies split off are the same copies: they keep the row's date added (or
                // the older one, merging into a row that was there first), not today's.
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "UPDATE collection_items SET note = {MERGE_NOTE},
                        created_at = MIN(created_at, IFNULL((SELECT created_at FROM collection_items WHERE id = ?3), created_at))
                     WHERE id = ?2"
                )))
                    .bind(&note)
                    .bind(&to)
                    .bind(item_id)
                    .execute(&mut **tx)
                    .await?;
                return Ok(true);
            }
            // If the change makes this row identical to another one, merge into it and leave an
            // alias so ops still naming this row (from other devices) follow. Otherwise update in
            // place, keeping the row's id.
            let twin: Option<String> = sqlx::query_scalar(
                "SELECT id FROM collection_items WHERE owner_id=? AND scryfall_id=? AND condition=? AND finish=? AND lang=?
                 AND altered=? AND signed=? AND misprint=? AND proxy=? AND IFNULL(container_id,'') = IFNULL(?, '') AND id != ?",
            )
            .bind(owner)
            .bind(&printing)
            .bind(&copy.condition)
            .bind(&copy.finish)
            .bind(&copy.lang)
            .bind(copy.altered)
            .bind(copy.signed)
            .bind(copy.misprint)
            .bind(copy.proxy)
            .bind(&container)
            .bind(item_id)
            .fetch_optional(&mut **tx)
            .await?;
            match twin {
                Some(twin) => {
                    // The price paid comes over with its currency, when the twin has none. Both
                    // rows' notes are kept (once, if they're the same).
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "UPDATE collection_items SET qty = qty + ?2, updated_at = ?3,
                            purchase_currency = CASE WHEN purchase_price IS NULL THEN ?4 ELSE purchase_currency END,
                            purchase_price = COALESCE(purchase_price, ?5), note = {MERGE_NOTE},
                            created_at = MIN(created_at, IFNULL((SELECT created_at FROM collection_items WHERE id = ?7), created_at))
                         WHERE id = ?6"
                    )))
                        .bind(&note)
                        .bind(item.qty)
                        .bind(now())
                        .bind(&item.purchase_currency)
                        .bind(price)
                        .bind(&twin)
                        .bind(item_id)
                        .execute(&mut **tx)
                        .await?;
                    sqlx::query("DELETE FROM collection_items WHERE id = ?").bind(item_id).execute(&mut **tx).await?;
                    sqlx::query("INSERT OR REPLACE INTO item_aliases (old_id, owner_id, new_id, created_at) VALUES (?,?,?,?)")
                        .bind(item_id)
                        .bind(owner)
                        .bind(&twin)
                        .bind(now())
                        .execute(&mut **tx)
                        .await?;
                    sqlx::query("UPDATE item_aliases SET new_id = ? WHERE new_id = ? AND owner_id = ?")
                        .bind(&twin)
                        .bind(item_id)
                        .bind(owner)
                        .execute(&mut **tx)
                        .await?;
                }
                None => {
                    sqlx::query(
                        "UPDATE collection_items SET scryfall_id=?, condition=?, finish=?, lang=?, proxy=?, altered=?, signed=?, container_id=?, purchase_price=?, note=?, updated_at=?
                         WHERE id = ?",
                    )
                    .bind(&printing)
                    .bind(&copy.condition)
                    .bind(&copy.finish)
                    .bind(&copy.lang)
                    .bind(copy.proxy)
                    .bind(copy.altered)
                    .bind(copy.signed)
                    .bind(&container)
                    .bind(price)
                    .bind(&note)
                    .bind(now())
                    .bind(item_id)
                    .execute(&mut **tx)
                    .await?;
                }
            }
        }
        OpKind::Remove { item_id } => {
            let item_id = &resolve_item(tx, owner, item_id).await?;
            if let Some(item) = load_item(tx, owner, item_id).await?
                && item.qty > 0
            {
                let eff = OpEffect {
                    scryfall_id: item.scryfall_id.clone(),
                    copy: item.copy_kind(),
                    from_container: item.container_id.clone(),
                    to_scryfall_id: None,
                    to_copy: None,
                    to_container: None,
                    qty: item.qty,
                    emptied_source: true,
                };
                record_op_effect(tx, owner, &op.op_id, &op.op, &eff).await?;
            } else {
                record_op_effect(tx, owner, &op.op_id, &op.op, &OpEffect::default()).await?;
            }
            sqlx::query("DELETE FROM collection_items WHERE id = ? AND owner_id = ?")
                .bind(item_id)
                .bind(owner)
                .execute(&mut **tx)
                .await?;
        }
    }
    Ok(true)
}

/// A row's note after copies with note `?1` join it: both kept, one per line (a shared note once).
const MERGE_NOTE: &str = "CASE WHEN ?1 IS NULL OR note = ?1 THEN note WHEN note IS NULL THEN ?1 ELSE note || char(10) || ?1 END";

/// A row's printing may change only to another printing of the same card that's in our card
/// data. (A row whose printing isn't in our data yet may take any known printing.)
async fn check_same_card(tx: &mut Transaction<'_, Sqlite>, from: &str, to: &str) -> AppResult<()> {
    const ORACLE: &str = "SELECT oracle_id FROM printings WHERE scryfall_id = ?";
    let Some(new) = sqlx::query_scalar::<_, String>(ORACLE).bind(to).fetch_optional(&mut **tx).await? else {
        return Err(AppError::bad("that printing isn't in our card data"));
    };
    match sqlx::query_scalar::<_, String>(ORACLE).bind(from).fetch_optional(&mut **tx).await? {
        Some(old) if old != new => Err(AppError::bad("that's a printing of a different card")),
        _ => Ok(()),
    }
}

/// Follow merge aliases to the row an old item id now lives in.
async fn resolve_item(tx: &mut Transaction<'_, Sqlite>, owner: &str, id: &str) -> AppResult<String> {
    let mut id = id.to_string();
    for _ in 0..8 {
        let next: Option<String> = sqlx::query_scalar("SELECT new_id FROM item_aliases WHERE old_id = ? AND owner_id = ?")
            .bind(&id)
            .bind(owner)
            .fetch_optional(&mut **tx)
            .await?;
        match next {
            Some(n) => id = n,
            None => break,
        }
    }
    Ok(id)
}

/// A number that only grows while `owner`'s collection changes: how many ops have been applied
/// for them. Ops the server plans itself put it in their ids, so the same plan sent twice (a
/// retry) applies once, while a plan made after any other change gets fresh ids, even when the
/// collection is back where it was before (a card taken out and the deck added again).
pub(crate) async fn op_stamp(tx: &mut Transaction<'_, Sqlite>, owner: &str) -> AppResult<i64> {
    Ok(sqlx::query_scalar("SELECT COUNT(*) FROM applied_ops WHERE owner_id = ?").bind(owner).fetch_one(&mut **tx).await?)
}

/// One row of someone's collection with where it is, for the bulk changes that plan against it.
#[derive(sqlx::FromRow, Debug, Clone)]
pub(crate) struct OwnedCopy {
    pub id: String,
    pub scryfall_id: String,
    /// `None` if the printing isn't in Yama's card data.
    pub oracle_id: Option<String>,
    pub name: Option<String>,
    pub set_code: Option<String>,
    pub collector_number: Option<String>,
    pub qty: i64,
    pub condition: String,
    pub finish: String,
    pub lang: String,
    pub altered: bool,
    pub signed: bool,
    pub misprint: bool,
    pub proxy: bool,
    pub container_id: Option<String>,
    pub container_kind: Option<String>,
    pub container_name: Option<String>,
    pub purchase_price: Option<f64>,
    pub purchase_currency: Option<String>,
}

impl OwnedCopy {
    /// Where it is, as people read it: "box: Bulk", or "unfiled".
    pub fn place(&self) -> String {
        match (&self.container_kind, &self.container_name) {
            (Some(k), Some(n)) => format!("{k}: {n}"),
            _ => "unfiled".into(),
        }
    }

    pub fn copy_kind(&self) -> CopyKind {
        CopyKind {
            condition: self.condition.clone(),
            finish: self.finish.clone(),
            lang: self.lang.clone(),
            altered: self.altered,
            signed: self.signed,
            misprint: self.misprint,
            proxy: self.proxy,
        }
    }
}

pub(crate) async fn owned_copies(tx: &mut Transaction<'_, Sqlite>, owner: &str) -> AppResult<Vec<OwnedCopy>> {
    Ok(sqlx::query_as(
        "SELECT i.id, i.scryfall_id, p.oracle_id, p.name, p.set_code, p.collector_number, i.qty, i.condition, i.finish, i.lang,
                i.altered, i.signed, i.misprint, i.proxy, i.container_id, ct.kind AS container_kind, ct.name AS container_name,
                i.purchase_price, i.purchase_currency
         FROM collection_items i
         LEFT JOIN printings p ON p.scryfall_id = i.scryfall_id
         LEFT JOIN containers ct ON ct.id = i.container_id
         WHERE i.owner_id = ? ORDER BY i.created_at, i.id",
    )
    .bind(owner)
    .fetch_all(&mut **tx)
    .await?)
}

fn op_name(op: &OpKind) -> &'static str {
    match op {
        OpKind::Add { .. } => "add",
        OpKind::Adjust { .. } => "adjust",
        OpKind::Update { .. } => "update",
        OpKind::Remove { .. } => "remove",
    }
}

async fn check_container(tx: &mut Transaction<'_, Sqlite>, owner: &str, id: Option<&str>) -> AppResult<()> {
    if let Some(id) = id {
        let found: Option<String> = sqlx::query_scalar("SELECT id FROM containers WHERE id = ? AND owner_id = ?")
            .bind(id)
            .bind(owner)
            .fetch_optional(&mut **tx)
            .await?;
        found.ok_or(AppError::NotFound("container"))?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn add_copies(
    tx: &mut Transaction<'_, Sqlite>,
    owner: &str,
    scryfall_id: &str,
    qty: i64,
    copy: &CopyKind,
    container_id: Option<&str>,
    purchase_price: Option<f64>,
    purchase_currency: Option<&str>,
) -> AppResult<String> {
    let id = new_id();
    let stamp = now();
    // The unique index on the copy identity turns a duplicate into a quantity bump.
    // A merged row keeps its existing purchase price unless it had none, and the currency goes
    // with whichever price it keeps.
    sqlx::query(
        "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed,
            misprint, proxy, container_id, purchase_price, purchase_currency, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(owner_id, scryfall_id, condition, finish, lang, altered, signed, misprint, proxy, IFNULL(container_id, ''))
         DO UPDATE SET qty = qty + excluded.qty, updated_at = excluded.updated_at,
            purchase_currency = CASE WHEN purchase_price IS NULL THEN excluded.purchase_currency ELSE purchase_currency END,
            purchase_price = COALESCE(purchase_price, excluded.purchase_price)",
    )
    .bind(&id)
    .bind(owner)
    .bind(scryfall_id)
    .bind(qty)
    .bind(&copy.condition)
    .bind(&copy.finish)
    .bind(&copy.lang)
    .bind(copy.altered)
    .bind(copy.signed)
    .bind(copy.misprint)
    .bind(copy.proxy)
    .bind(container_id)
    .bind(purchase_price)
    .bind(purchase_currency)
    .bind(&stamp)
    .bind(&stamp)
    .execute(&mut **tx)
    .await?;
    Ok(sqlx::query_scalar(
        "SELECT id FROM collection_items WHERE owner_id=? AND scryfall_id=? AND condition=? AND finish=? AND lang=?
         AND altered=? AND signed=? AND misprint=? AND proxy=? AND IFNULL(container_id,'') = IFNULL(?, '')",
    )
    .bind(owner)
    .bind(scryfall_id)
    .bind(&copy.condition)
    .bind(&copy.finish)
    .bind(&copy.lang)
    .bind(copy.altered)
    .bind(copy.signed)
    .bind(copy.misprint)
    .bind(copy.proxy)
    .bind(container_id)
    .fetch_one(&mut **tx)
    .await?)
}

#[derive(sqlx::FromRow)]
struct ItemRow {
    scryfall_id: String,
    qty: i64,
    condition: String,
    finish: String,
    lang: String,
    altered: bool,
    signed: bool,
    misprint: bool,
    proxy: bool,
    container_id: Option<String>,
    purchase_price: Option<f64>,
    purchase_currency: Option<String>,
    note: Option<String>,
}

impl ItemRow {
    fn copy_kind(&self) -> CopyKind {
        CopyKind {
            condition: self.condition.clone(),
            finish: self.finish.clone(),
            lang: self.lang.clone(),
            altered: self.altered,
            signed: self.signed,
            misprint: self.misprint,
            proxy: self.proxy,
        }
    }
}

/// Server-observed row provenance stored under `_effect` in `applied_ops.payload` for
/// `adjust`, `update`, and `remove` ops so reverse replay knows the exact source and
/// destination rows even after deletions or whole-row moves.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct OpEffect {
    #[serde(default)]
    scryfall_id: String,
    #[serde(flatten)]
    copy: CopyKind,
    #[serde(default)]
    from_container: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    to_scryfall_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    to_copy: Option<CopyKind>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::util::double_option")]
    to_container: Option<Option<String>>,
    #[serde(default)]
    qty: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    emptied_source: bool,
}

async fn record_op_effect(
    tx: &mut Transaction<'_, Sqlite>,
    owner: &str,
    op_id: &str,
    op: &OpKind,
    effect: &OpEffect,
) -> AppResult<()> {
    let mut val = serde_json::to_value(op).map_err(anyhow::Error::from)?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("_effect".to_string(), serde_json::to_value(effect).map_err(anyhow::Error::from)?);
    }
    let payload = serde_json::to_string(&val).map_err(anyhow::Error::from)?;
    sqlx::query("UPDATE applied_ops SET payload = ? WHERE owner_id = ? AND op_id = ?")
        .bind(payload)
        .bind(owner)
        .bind(op_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn load_item(tx: &mut Transaction<'_, Sqlite>, owner: &str, id: &str) -> AppResult<Option<ItemRow>> {
    Ok(sqlx::query_as(
        "SELECT scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id,
            purchase_price, purchase_currency, note FROM collection_items WHERE id = ? AND owner_id = ?",
    )
    .bind(id)
    .bind(owner)
    .fetch_optional(&mut **tx)
    .await?)
}

// ── reading ────────────────────────────────────────────────────────────────

#[derive(Serialize, sqlx::FromRow)]
pub struct Item {
    pub id: String,
    pub scryfall_id: String,
    pub qty: i64,
    pub condition: String,
    pub finish: String,
    pub lang: String,
    pub altered: bool,
    pub signed: bool,
    pub misprint: bool,
    pub proxy: bool,
    pub container_id: Option<String>,
    pub container_name: Option<String>,
    pub container_kind: Option<String>,
    /// The live deck whose swappable spares this container holds: copies in that deck's box on
    /// top of its 100 (`decks::spares`). Its id, and the collection's name for the place.
    #[sqlx(default)]
    pub spares_of_deck_id: Option<String>,
    #[sqlx(default)]
    pub spares_of_deck: Option<String>,
    pub purchase_price: Option<f64>,
    pub purchase_currency: Option<String>,
    pub note: Option<String>,
    pub updated_at: String,
    // printing (NULL if the printing isn't in our card data yet)
    pub oracle_id: Option<String>,
    pub name: Option<String>,
    /// The name on the card itself, when it isn't `name` (an alternate-name or non-English printing).
    #[sqlx(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub printed_name: Option<String>,
    pub set_code: Option<String>,
    pub set_name: Option<String>,
    pub collector_number: Option<String>,
    pub rarity: Option<String>,
    pub image_small: Option<String>,
    pub image_normal: Option<String>,
    pub type_line: Option<String>,
    pub color_identity: Option<String>,
    /// The card is on Wizards' Reserve List, per Scryfall. `None` until an oracle import that
    /// reads the flag has run, and for a printing Yama doesn't know: unknown, never false.
    pub reserved: Option<bool>,
    /// What makes the printing special (surge foil, showcase, ...), as Scryfall lists it.
    #[serde(flatten)]
    #[sqlx(flatten)]
    pub treatment: crate::cards::treatment::Treatment,
    /// Market price for this item's finish from the latest snapshot. `None` = no price, never 0.
    pub unit_price_usd: Option<f64>,
    pub price_date: Option<String>,
    /// The card's EDHREC rank and rating mark (rating/), for the mark beside it in lists.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edhrec_rank: Option<i64>,
    #[sqlx(json(nullable))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<crate::rating::Mark>,
}

/// A row of the collection list: the item, plus its printing's art crop and artist for the
/// list's art thumbnails (credited wherever they show).
#[derive(Serialize, sqlx::FromRow)]
pub struct ListedItem {
    #[serde(flatten)]
    #[sqlx(flatten)]
    pub item: Item,
    pub image_art_crop: Option<String>,
    pub artist: Option<String>,
}

const ITEM_SELECT: &str = "SELECT i.id, i.scryfall_id, i.qty, i.condition, i.finish, i.lang, i.altered, i.signed,
    i.misprint, i.proxy, i.container_id, ct.name AS container_name, ct.kind AS container_kind,
    sd.id AS spares_of_deck_id, sd.name AS spares_of_deck, i.purchase_price,
    i.purchase_currency, i.note, i.updated_at, p.oracle_id, p.name, p.printed_name, p.set_code, p.set_name, p.collector_number,
    p.rarity, p.image_small, p.image_normal, p.image_art_crop, p.artist, c.type_line, c.color_identity, c.reserved,
    p.promo_types, p.frame_effects, p.border_color, p.full_art,
    CASE i.finish WHEN 'foil' THEN ps.usd_foil WHEN 'etched' THEN ps.usd_etched ELSE ps.usd END AS unit_price_usd,
    ps.date AS price_date, c.edhrec_rank,
    r.mark AS rating
    FROM collection_items i
    LEFT JOIN containers ct ON ct.id = i.container_id
    LEFT JOIN decks sd ON sd.spares_container_id = i.container_id AND sd.owner_id = i.owner_id AND sd.archived = 0
    LEFT JOIN printings p ON p.scryfall_id = i.scryfall_id
    LEFT JOIN cards c ON c.oracle_id = p.oracle_id
    LEFT JOIN price_latest ps ON ps.scryfall_id = i.scryfall_id
    LEFT JOIN card_ratings r ON r.oracle_id = p.oracle_id";

#[derive(Deserialize)]
struct ListParams {
    container: Option<String>,
    /// With `container`: "1" lists its sections' cards too.
    sections: Option<String>,
    q: Option<String>,
    /// "only": proxies only; "none": real copies only; anything else: both.
    proxy: Option<String>,
}

async fn list_items(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Query(p): Query<ListParams>,
) -> AppResult<Json<Vec<ListedItem>>> {
    let mut sql = format!("{ITEM_SELECT} WHERE i.owner_id = ?");
    let with_sections = p.sections.as_deref().is_some_and(|s| matches!(s, "1" | "true"));
    if p.container.as_deref() == Some("none") {
        sql.push_str(" AND i.container_id IS NULL");
    } else if p.container.is_some() && with_sections {
        // The container and every section under it (bounded: sections go MAX_DEPTH deep).
        sql.push_str(
            " AND i.container_id IN (WITH RECURSIVE under(id, level) AS (SELECT ?, 0
                 UNION SELECT ct2.id, under.level + 1 FROM containers ct2 JOIN under ON ct2.parent_id = under.id
                 WHERE ct2.owner_id = ? AND under.level < 16) SELECT id FROM under)",
        );
    } else if p.container.is_some() {
        sql.push_str(" AND i.container_id = ?");
    }
    if p.q.as_deref().is_some_and(|q| !q.trim().is_empty()) {
        sql.push_str(" AND p.name LIKE ?");
    }
    match p.proxy.as_deref() {
        Some("only") => sql.push_str(" AND i.proxy = 1"),
        Some("none") => sql.push_str(" AND i.proxy = 0"),
        _ => {}
    }
    sql.push_str(" ORDER BY p.name, p.set_code, p.collector_number");
    let mut q = sqlx::query_as::<_, ListedItem>(sqlx::AssertSqlSafe(sql)).bind(&user.id);
    if let Some(c) = p.container.as_deref().filter(|c| *c != "none") {
        q = q.bind(c);
        if with_sections {
            q = q.bind(&user.id);
        }
    }
    if let Some(text) = p.q.as_deref().filter(|q| !q.trim().is_empty()) {
        q = q.bind(format!("%{}%", text.trim()));
    }
    Ok(Json(q.fetch_all(&st.pool).await?))
}

#[derive(Deserialize)]
struct RecentParams {
    limit: Option<usize>,
}

/// One recent add to the collection (from the scanner or card sheet), resolved to its current live
/// row and folder after any later moves, splits, or merges.
#[derive(Debug, Serialize)]
pub struct RecentAdd {
    pub op_id: String,
    pub add_op_id: String,
    pub applied_at: String,
    pub item_id: String,
    pub scryfall_id: String,
    pub oracle_id: Option<String>,
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub printed_name: Option<String>,
    pub set_code: Option<String>,
    pub set_name: Option<String>,
    pub collector_number: Option<String>,
    pub image_small: Option<String>,
    pub qty: i64,
    pub condition: String,
    pub finish: String,
    pub lang: String,
    pub altered: bool,
    pub signed: bool,
    pub misprint: bool,
    pub proxy: bool,
    pub container_id: Option<String>,
    pub container_name: Option<String>,
    pub unit_price_usd: Option<f64>,
    pub price_date: Option<String>,
    #[serde(flatten)]
    pub treatment: crate::cards::treatment::Treatment,
}

#[derive(sqlx::FromRow, Clone)]
struct LiveRecentRow {
    id: String,
    scryfall_id: String,
    qty: i64,
    condition: String,
    finish: String,
    lang: String,
    altered: bool,
    signed: bool,
    misprint: bool,
    proxy: bool,
    container_id: Option<String>,
    container_name: Option<String>,
    oracle_id: Option<String>,
    name: Option<String>,
    printed_name: Option<String>,
    set_code: Option<String>,
    set_name: Option<String>,
    collector_number: Option<String>,
    image_small: Option<String>,
    unit_price_usd: Option<f64>,
    price_date: Option<String>,
    #[sqlx(flatten)]
    treatment: crate::cards::treatment::Treatment,
}

type CardCopyKey = (String, String, String, String, bool, bool, bool, bool);
type RowKey = (String, String, String, String, bool, bool, bool, bool, Option<String>);

fn card_copy_key(
    scryfall_id: &str,
    condition: &str,
    finish: &str,
    lang: &str,
    altered: bool,
    signed: bool,
    misprint: bool,
    proxy: bool,
) -> CardCopyKey {
    (
        scryfall_id.to_string(),
        condition.to_string(),
        finish.to_string(),
        lang.to_string(),
        altered,
        signed,
        misprint,
        proxy,
    )
}

fn row_key_from(card: &CardCopyKey, container_id: Option<&str>) -> RowKey {
    (
        card.0.clone(),
        card.1.clone(),
        card.2.clone(),
        card.3.clone(),
        card.4,
        card.5,
        card.6,
        card.7,
        container_id.map(str::to_string),
    )
}

/// Cumulative caps for `GET /api/collection/recent` history replay: enough to scan past a full
/// 20,000-line import (`import.rs`) while keeping worst-case per-request CPU and RAM strictly bounded.
const RECENT_MAX_SCAN_OPS: usize = 30_000;
const RECENT_MAX_SCAN_BYTES: usize = 12 * 1024 * 1024;

async fn recent_adds(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Query(p): Query<RecentParams>,
) -> AppResult<Json<Vec<RecentAdd>>> {
    st.limits.collection_recent.check_user(&user)?;
    let _permit = st.limits.collection_recent_in_flight.try_enter(&user.id)?;
    Ok(Json(recent_adds_for(&st.pool, &user.id, p.limit.unwrap_or(150)).await?))
}

fn is_bulk_source(op_id: &str, device_id: Option<&str>) -> bool {
    op_id.starts_with("import:")
        || op_id.starts_with("mythic:")
        || op_id.starts_with("deckbox:")
        || op_id.starts_with("printbatch:")
        || matches!(device_id, Some("mythic-import" | "import" | "deck-box" | "print-batch"))
}

pub(crate) async fn recent_adds_for(pool: &SqlitePool, owner: &str, limit: usize) -> AppResult<Vec<RecentAdd>> {
    recent_adds_for_bounded(pool, owner, limit, RECENT_MAX_SCAN_OPS, RECENT_MAX_SCAN_BYTES).await
}

async fn recent_adds_for_bounded(
    pool: &SqlitePool,
    owner: &str,
    limit: usize,
    max_scan_ops: usize,
    max_scan_bytes: usize,
) -> AppResult<Vec<RecentAdd>> {
    use futures_util::TryStreamExt;
    use std::collections::HashMap;

    if max_scan_ops == 0 || max_scan_bytes == 0 {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 500);
    let add_window = (limit * 2).clamp(100, 1000);

    // Read the bounded recent op stream and live inventory inside one SQLite transaction so
    // concurrent writes cannot split the snapshot across queries.
    let mut tx = pool.begin().await?;
    let mut parsed_ops: Vec<(String, Option<String>, String, Option<OpEffect>, OpKind)> = Vec::new();
    let mut non_bulk_adds: usize = 0;

    {
        let mut scanned_ops: usize = 0;
        let mut scanned_bytes: usize = 0;
        let mut rows = sqlx::query_as::<_, (String, Option<String>, String, String)>(
            "SELECT op_id, device_id, payload, applied_at
             FROM applied_ops
             WHERE owner_id = ?
               AND kind IN ('add', 'adjust', 'update', 'remove')
             ORDER BY applied_at DESC, rowid DESC
             LIMIT ?",
        )
        .bind(owner)
        .bind(max_scan_ops as i64)
        .fetch(&mut *tx);

        while let Some((op_id, device_id, payload, applied_at)) = rows.try_next().await? {
            scanned_ops += 1;
            scanned_bytes = scanned_bytes.saturating_add(payload.len());
            if scanned_ops > max_scan_ops || scanned_bytes > max_scan_bytes {
                break;
            }
            let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&payload) else {
                continue;
            };
            let effect = val
                .as_object_mut()
                .and_then(|m| m.remove("_effect"))
                .and_then(|v| serde_json::from_value::<OpEffect>(v).ok());
            let Ok(mut op_kind) = serde_json::from_value::<OpKind>(val) else {
                continue;
            };

            // Halt conservatively before any legacy inventory/location/attribute mutation lacking `_effect`.
            // Legacy `OpKind::Update` serialized absent `container_id` as JSON `null`, which `double_option`
            // decodes identically to an explicit move to Loose (`Some(None)`), so note/price-only legacy
            // updates are indistinguishable from container moves and also trigger the cutoff; modern updates
            // always write `_effect` (with `qty: 0` when metadata-only) and continue past this check.
            let legacy_cutoff = effect.is_none()
                && match &op_kind {
                    OpKind::Adjust { delta, .. } => *delta != 0,
                    OpKind::Remove { .. } => true,
                    OpKind::Update {
                        condition,
                        finish,
                        lang,
                        container_id,
                        proxy,
                        altered,
                        signed,
                        scryfall_id,
                        ..
                    } => {
                        condition.is_some()
                            || finish.is_some()
                            || lang.is_some()
                            || container_id.is_some()
                            || proxy.is_some()
                            || altered.is_some()
                            || signed.is_some()
                            || scryfall_id.is_some()
                    }
                    OpKind::Add { .. } => false,
                };
            if legacy_cutoff {
                break;
            }

            let is_noop = match &op_kind {
                OpKind::Adjust { delta, .. } => *delta == 0 || effect.as_ref().is_some_and(|e| e.qty <= 0),
                OpKind::Remove { .. } => effect.as_ref().is_some_and(|e| e.qty <= 0),
                OpKind::Update { .. } => effect.is_none() || effect.as_ref().is_some_and(|e| e.qty <= 0),
                OpKind::Add { qty, .. } => *qty <= 0,
            };
            if is_noop {
                continue;
            }

            if let OpKind::Update { note, .. } = &mut op_kind {
                *note = None;
            }
            let is_recent_add = matches!(op_kind, OpKind::Add { .. }) && !is_bulk_source(&op_id, device_id.as_deref());
            parsed_ops.push((op_id, device_id, applied_at, effect, op_kind));
            if is_recent_add {
                non_bulk_adds += 1;
                if non_bulk_adds >= add_window {
                    break;
                }
            }
        }
    }

    if non_bulk_adds == 0 {
        tx.commit().await?;
        return Ok(Vec::new());
    }

    let live_rows: Vec<LiveRecentRow> = sqlx::query_as(
        "SELECT i.id, i.scryfall_id, i.qty, i.condition, i.finish, i.lang, i.altered, i.signed,
                i.misprint, i.proxy, i.container_id, ct.name AS container_name,
                p.oracle_id, p.name, p.printed_name, p.set_code, p.set_name, p.collector_number, p.image_small,
                p.promo_types, p.frame_effects, p.border_color, p.full_art,
                CASE i.finish WHEN 'foil' THEN ps.usd_foil WHEN 'etched' THEN ps.usd_etched ELSE ps.usd END AS unit_price_usd,
                ps.date AS price_date
         FROM collection_items i
         LEFT JOIN containers ct ON ct.id = i.container_id
         LEFT JOIN printings p ON p.scryfall_id = i.scryfall_id
         LEFT JOIN price_latest ps ON ps.scryfall_id = i.scryfall_id
         WHERE i.owner_id = ?",
    )
    .bind(owner)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;

    let mut by_id: HashMap<String, LiveRecentRow> = HashMap::with_capacity(live_rows.len());
    let mut remaining_by_key: HashMap<RowKey, (String, i64)> = HashMap::with_capacity(live_rows.len());
    for row in live_rows {
        let card = card_copy_key(
            &row.scryfall_id,
            &row.condition,
            &row.finish,
            &row.lang,
            row.altered,
            row.signed,
            row.misprint,
            row.proxy,
        );
        let key = row_key_from(&card, row.container_id.as_deref());
        if row.qty > 0 {
            remaining_by_key.insert(key, (row.id.clone(), row.qty));
        }
        by_id.insert(row.id.clone(), row);
    }

    fn pop_top(stack: &mut Vec<(Option<String>, i64)>, mut want: i64) -> Vec<(Option<String>, i64)> {
        let mut out = Vec::new();
        while want > 0 {
            let Some((op, q)) = stack.last_mut() else {
                break;
            };
            let take = want.min(*q);
            want -= take;
            *q -= take;
            if take > 0 {
                out.push((op.clone(), take));
            }
            if *q == 0 {
                stack.pop();
            }
        }
        out
    }

    fn pop_for_op(stack: &mut Vec<(Option<String>, i64)>, target_op: &str, mut want: i64) {
        let mut idx = stack.len();
        while want > 0 && idx > 0 {
            idx -= 1;
            if stack[idx].0.as_deref() != Some(target_op) {
                continue;
            }
            let take = want.min(stack[idx].1);
            want -= take;
            stack[idx].1 -= take;
            if stack[idx].1 == 0 {
                stack.remove(idx);
            }
        }
    }

    // Forward chronological pass tracking active per-row LIFO copy stacks so source rows deplete
    // when moved/removed and each untargeted Update records exact per-op carry budgets.
    let mut can_carry: Vec<HashMap<String, i64>> = vec![HashMap::new(); parsed_ops.len()];
    let mut row_ops: HashMap<RowKey, Vec<(Option<String>, i64)>> = HashMap::new();
    for (idx, (op_id, device_id, _, effect, op_kind)) in parsed_ops.iter().enumerate().rev() {
        match op_kind {
            OpKind::Add { scryfall_id, qty, copy, container_id, .. } if *qty > 0 => {
                let card = card_copy_key(
                    scryfall_id,
                    &copy.condition,
                    &copy.finish,
                    &copy.lang,
                    copy.altered,
                    copy.signed,
                    copy.misprint,
                    copy.proxy,
                );
                let tag = if is_bulk_source(op_id, device_id.as_deref()) { None } else { Some(op_id.clone()) };
                row_ops.entry(row_key_from(&card, container_id.as_deref())).or_default().push((tag, *qty));
            }
            OpKind::Adjust { delta, .. } if *delta != 0 => {
                let Some(eff) = effect else { continue };
                if eff.qty <= 0 {
                    continue;
                }
                let card = card_copy_key(
                    &eff.scryfall_id,
                    &eff.copy.condition,
                    &eff.copy.finish,
                    &eff.copy.lang,
                    eff.copy.altered,
                    eff.copy.signed,
                    eff.copy.misprint,
                    eff.copy.proxy,
                );
                let key = row_key_from(&card, eff.from_container.as_deref());
                if *delta > 0 {
                    row_ops.entry(key).or_default().push((None, eff.qty));
                } else if eff.emptied_source {
                    row_ops.remove(&key);
                } else if let Some(stack) = row_ops.get_mut(&key) {
                    pop_top(stack, eff.qty);
                    if stack.is_empty() {
                        row_ops.remove(&key);
                    }
                }
            }
            OpKind::Remove { .. } => {
                let Some(eff) = effect else { continue };
                if eff.qty <= 0 {
                    continue;
                }
                let card = card_copy_key(
                    &eff.scryfall_id,
                    &eff.copy.condition,
                    &eff.copy.finish,
                    &eff.copy.lang,
                    eff.copy.altered,
                    eff.copy.signed,
                    eff.copy.misprint,
                    eff.copy.proxy,
                );
                row_ops.remove(&row_key_from(&card, eff.from_container.as_deref()));
            }
            OpKind::Update { split, for_ops, .. } => {
                let Some(eff) = effect else { continue };
                if eff.qty <= 0 {
                    continue;
                }
                let from_card = card_copy_key(
                    &eff.scryfall_id,
                    &eff.copy.condition,
                    &eff.copy.finish,
                    &eff.copy.lang,
                    eff.copy.altered,
                    eff.copy.signed,
                    eff.copy.misprint,
                    eff.copy.proxy,
                );
                let to_card = if let (Some(to_sid), Some(to_copy)) = (&eff.to_scryfall_id, &eff.to_copy) {
                    card_copy_key(
                        to_sid,
                        &to_copy.condition,
                        &to_copy.finish,
                        &to_copy.lang,
                        to_copy.altered,
                        to_copy.signed,
                        to_copy.misprint,
                        to_copy.proxy,
                    )
                } else {
                    from_card.clone()
                };
                let from_key = row_key_from(&from_card, eff.from_container.as_deref());
                let to_container = eff.to_container.as_ref().unwrap_or(&eff.from_container);
                let to_key = row_key_from(&to_card, to_container.as_deref());
                if from_key == to_key {
                    continue;
                }
                let mut left = eff.qty;
                let mut targeted_to_dest: Vec<(Option<String>, i64)> = Vec::new();
                for t in for_ops {
                    let take = t.qty.min(left);
                    if take <= 0 {
                        continue;
                    }
                    left -= take;
                    if let Some(stack) = row_ops.get_mut(&from_key) {
                        pop_for_op(stack, &t.op_id, take);
                    }
                    targeted_to_dest.push((Some(t.op_id.clone()), take));
                }
                let full_drain = eff.emptied_source || split.is_none();
                let popped = if left > 0 {
                    let mut out = row_ops
                        .get_mut(&from_key)
                        .map(|stack| pop_top(stack, left))
                        .unwrap_or_default();
                    if full_drain && let Some(rem) = row_ops.remove(&from_key) {
                        out.extend(rem.into_iter().rev());
                    }
                    // Pre-window copies arriving via an untargeted move occupy the lower LIFO slots
                    // in `to_key` so subsequent decrements consume them before older in-window scans.
                    let popped_qty: i64 = out.iter().map(|(_, q)| *q).sum();
                    if popped_qty < left {
                        out.push((None, left - popped_qty));
                    }
                    out
                } else {
                    if full_drain {
                        row_ops.remove(&from_key);
                    }
                    Vec::new()
                };
                if row_ops.get(&from_key).is_some_and(Vec::is_empty) {
                    row_ops.remove(&from_key);
                }
                for (op, q) in &popped {
                    if let Some(op) = op
                        && *q > 0
                    {
                        *can_carry[idx].entry(op.clone()).or_insert(0) += *q;
                    }
                }
                let dest_stack = row_ops.entry(to_key).or_default();
                dest_stack.extend(popped.into_iter().rev());
                // Match reverse replay where `for_ops[0]` draws first from the LIFO top of `to_key`.
                dest_stack.extend(targeted_to_dest.into_iter().rev());
            }
            _ => {}
        }
    }

    #[derive(Debug, Clone)]
    enum Fate {
        Gone(i64),
        Live { item_id: String, qty: i64 },
    }

    #[derive(Debug, Clone)]
    struct TaggedFate {
        for_op: Option<String>,
        fate: Fate,
    }

    fn draw_matching(
        stack: &mut Vec<TaggedFate>,
        want: &mut i64,
        out: &mut Vec<TaggedFate>,
        mut take_for: impl FnMut(&TaggedFate, i64) -> i64,
    ) {
        let mut idx = stack.len();
        while *want > 0 && idx > 0 {
            idx -= 1;
            let avail = match &stack[idx].fate {
                Fate::Gone(q) => *q,
                Fate::Live { qty, .. } => *qty,
            };
            let max_take = (*want).min(avail);
            let take = take_for(&stack[idx], max_take).min(max_take);
            if take <= 0 {
                continue;
            }
            let for_op = stack[idx].for_op.clone();
            let (taken_fate, remove) = match &mut stack[idx].fate {
                Fate::Gone(q) => {
                    *q -= take;
                    (Fate::Gone(take), *q == 0)
                }
                Fate::Live { item_id, qty } => {
                    *qty -= take;
                    (Fate::Live { item_id: item_id.clone(), qty: take }, *qty == 0)
                }
            };
            *want -= take;
            out.push(TaggedFate { for_op, fate: taken_fate });
            if remove {
                stack.remove(idx);
            }
        }
    }

    fn draw_for_op(
        target_op: &str,
        key: &RowKey,
        want: i64,
        fates: &mut HashMap<RowKey, Vec<TaggedFate>>,
        remaining_by_key: &mut HashMap<RowKey, (String, i64)>,
    ) -> Vec<TaggedFate> {
        let mut left = want;
        let mut drawn = Vec::new();
        if left > 0
            && let Some(stack) = fates.get_mut(key)
        {
            draw_matching(stack, &mut left, &mut drawn, |tf, avail| {
                if tf.for_op.as_deref() == Some(target_op) { avail } else { 0 }
            });
            if left > 0 {
                draw_matching(stack, &mut left, &mut drawn, |tf, avail| {
                    if tf.for_op.is_none() { avail } else { 0 }
                });
            }
        }
        if left > 0
            && let Some((live_id, live_rem)) = remaining_by_key.get_mut(key)
            && *live_rem > 0
        {
            let take = left.min(*live_rem);
            *live_rem -= take;
            left -= take;
            drawn.push(TaggedFate {
                for_op: Some(target_op.to_string()),
                fate: Fate::Live { item_id: live_id.clone(), qty: take },
            });
        }
        if left > 0 {
            drawn.push(TaggedFate { for_op: Some(target_op.to_string()), fate: Fate::Gone(left) });
        }
        for tf in &mut drawn {
            tf.for_op = Some(target_op.to_string());
        }
        drawn
    }

    fn draw_untargeted_move(
        to_key: &RowKey,
        want: i64,
        carry: &HashMap<String, i64>,
        fates: &mut HashMap<RowKey, Vec<TaggedFate>>,
        remaining_by_key: &mut HashMap<RowKey, (String, i64)>,
    ) -> Vec<TaggedFate> {
        let mut left = want;
        let mut drawn = Vec::new();
        if left > 0
            && let Some(stack) = fates.get_mut(to_key)
        {
            if !carry.is_empty() {
                let mut budget = carry.clone();
                draw_matching(stack, &mut left, &mut drawn, |tf, avail| {
                    let Some(op) = tf.for_op.as_deref() else { return 0 };
                    let Some(rem) = budget.get_mut(op) else { return 0 };
                    let take = avail.min(*rem);
                    *rem -= take;
                    take
                });
            }
            if left > 0 {
                draw_matching(stack, &mut left, &mut drawn, |tf, avail| {
                    if tf.for_op.is_none() { avail } else { 0 }
                });
            }
        }
        if left > 0
            && let Some((live_id, live_rem)) = remaining_by_key.get_mut(to_key)
            && *live_rem > 0
        {
            let take = left.min(*live_rem);
            *live_rem -= take;
            left -= take;
            drawn.push(TaggedFate {
                for_op: None,
                fate: Fate::Live { item_id: live_id.clone(), qty: take },
            });
        }
        if left > 0 {
            drawn.push(TaggedFate { for_op: None, fate: Fate::Gone(left) });
        }
        drawn
    }

    fn draw_untargeted_add(
        key: &RowKey,
        want: i64,
        fates: &mut HashMap<RowKey, Vec<TaggedFate>>,
        remaining_by_key: &mut HashMap<RowKey, (String, i64)>,
    ) {
        let mut left = want;
        let mut discarded = Vec::new();
        if left > 0
            && let Some(stack) = fates.get_mut(key)
        {
            draw_matching(stack, &mut left, &mut discarded, |tf, avail| {
                if tf.for_op.is_none() { avail } else { 0 }
            });
        }
        if left > 0
            && let Some((_, live_rem)) = remaining_by_key.get_mut(key)
            && *live_rem > 0
        {
            let take = left.min(*live_rem);
            *live_rem -= take;
        }
    }

    fn push_fates_rev(stack: &mut Vec<TaggedFate>, drawn: Vec<TaggedFate>) {
        stack.extend(drawn.into_iter().rev());
    }

    // Unified LIFO stacks keyed by row at that instant: back of each vec holds the chronologically
    // earliest future event after the op currently being replayed.
    let mut fates: HashMap<RowKey, Vec<TaggedFate>> = HashMap::new();
    let mut out: Vec<RecentAdd> = Vec::new();

    for (idx, (op_id, device_id, applied_at, effect, op_kind)) in parsed_ops.into_iter().enumerate() {
        if out.len() >= limit {
            break;
        }
        match op_kind {
            OpKind::Adjust { delta, .. } => {
                if delta == 0 {
                    continue;
                }
                let Some(eff) = effect else { break };
                if eff.qty <= 0 {
                    continue;
                }
                let card = card_copy_key(
                    &eff.scryfall_id,
                    &eff.copy.condition,
                    &eff.copy.finish,
                    &eff.copy.lang,
                    eff.copy.altered,
                    eff.copy.signed,
                    eff.copy.misprint,
                    eff.copy.proxy,
                );
                let key = row_key_from(&card, eff.from_container.as_deref());
                if delta < 0 {
                    fates.entry(key).or_default().push(TaggedFate {
                        for_op: None,
                        fate: Fate::Gone(eff.qty),
                    });
                } else {
                    draw_untargeted_add(&key, eff.qty, &mut fates, &mut remaining_by_key);
                }
            }
            OpKind::Remove { .. } => {
                let Some(eff) = effect else { break };
                if eff.qty <= 0 {
                    continue;
                }
                let card = card_copy_key(
                    &eff.scryfall_id,
                    &eff.copy.condition,
                    &eff.copy.finish,
                    &eff.copy.lang,
                    eff.copy.altered,
                    eff.copy.signed,
                    eff.copy.misprint,
                    eff.copy.proxy,
                );
                let key = row_key_from(&card, eff.from_container.as_deref());
                fates.entry(key).or_default().push(TaggedFate {
                    for_op: None,
                    fate: Fate::Gone(eff.qty),
                });
            }
            OpKind::Update {
                condition,
                finish,
                lang,
                container_id,
                proxy,
                altered,
                signed,
                scryfall_id,
                for_ops,
                ..
            } => {
                let Some(eff) = effect else {
                    let mutating = condition.is_some()
                        || finish.is_some()
                        || lang.is_some()
                        || container_id.is_some()
                        || proxy.is_some()
                        || altered.is_some()
                        || signed.is_some()
                        || scryfall_id.is_some();
                    if mutating {
                        break;
                    }
                    continue;
                };
                if eff.qty <= 0 {
                    continue;
                }
                let from_card = card_copy_key(
                    &eff.scryfall_id,
                    &eff.copy.condition,
                    &eff.copy.finish,
                    &eff.copy.lang,
                    eff.copy.altered,
                    eff.copy.signed,
                    eff.copy.misprint,
                    eff.copy.proxy,
                );
                let to_card = if let (Some(to_sid), Some(to_copy)) = (&eff.to_scryfall_id, &eff.to_copy) {
                    card_copy_key(
                        to_sid,
                        &to_copy.condition,
                        &to_copy.finish,
                        &to_copy.lang,
                        to_copy.altered,
                        to_copy.signed,
                        to_copy.misprint,
                        to_copy.proxy,
                    )
                } else {
                    from_card.clone()
                };
                let from_key = row_key_from(&from_card, eff.from_container.as_deref());
                let to_container = eff.to_container.as_ref().unwrap_or(&eff.from_container);
                let to_key = row_key_from(&to_card, to_container.as_deref());
                if from_key == to_key {
                    continue;
                }
                let mut left = eff.qty;
                for target in for_ops {
                    let take = target.qty.min(left);
                    if take <= 0 {
                        continue;
                    }
                    left -= take;
                    let drawn = draw_for_op(&target.op_id, &to_key, take, &mut fates, &mut remaining_by_key);
                    push_fates_rev(fates.entry(from_key.clone()).or_default(), drawn);
                }
                if left > 0 {
                    let drawn = draw_untargeted_move(&to_key, left, &can_carry[idx], &mut fates, &mut remaining_by_key);
                    push_fates_rev(fates.entry(from_key).or_default(), drawn);
                }
            }
            OpKind::Add { scryfall_id, qty, copy, container_id, .. } if qty > 0 => {
                let card = card_copy_key(
                    &scryfall_id,
                    &copy.condition,
                    &copy.finish,
                    &copy.lang,
                    copy.altered,
                    copy.signed,
                    copy.misprint,
                    copy.proxy,
                );
                let key = row_key_from(&card, container_id.as_deref());
                if is_bulk_source(&op_id, device_id.as_deref()) {
                    draw_untargeted_add(&key, qty, &mut fates, &mut remaining_by_key);
                    continue;
                }
                let mut left = qty;
                let mut drawn: Vec<TaggedFate> = Vec::new();
                if let Some(stack) = fates.get_mut(&key) {
                    draw_matching(stack, &mut left, &mut drawn, |tf, avail| {
                        if tf.for_op.as_deref() == Some(&op_id) { avail } else { 0 }
                    });
                    if left > 0 {
                        draw_matching(stack, &mut left, &mut drawn, |tf, avail| {
                            if tf.for_op.is_none() { avail } else { 0 }
                        });
                    }
                }
                if left > 0
                    && let Some((live_id, live_rem)) = remaining_by_key.get_mut(&key)
                    && *live_rem > 0
                {
                    let take = left.min(*live_rem);
                    *live_rem -= take;
                    drawn.push(TaggedFate {
                        for_op: None,
                        fate: Fate::Live { item_id: live_id.clone(), qty: take },
                    });
                }

                let mut allocations: Vec<(String, i64)> = Vec::new();
                for tf in drawn {
                    if let Fate::Live { item_id, qty: take } = tf.fate {
                        if let Some(existing) = allocations.iter_mut().find(|(id, _)| id == &item_id) {
                            existing.1 += take;
                        } else {
                            allocations.push((item_id, take));
                        }
                    }
                }

                let multiple = allocations.len() > 1;
                for (live_id, take) in allocations {
                    if out.len() >= limit {
                        break;
                    }
                    let Some(live) = by_id.get(&live_id) else { continue };
                    let row_op_id = if multiple {
                        format!("{op_id}:{}", live.id)
                    } else {
                        op_id.clone()
                    };
                    out.push(RecentAdd {
                        op_id: row_op_id,
                        add_op_id: op_id.clone(),
                        applied_at: applied_at.clone(),
                        item_id: live.id.clone(),
                        scryfall_id: live.scryfall_id.clone(),
                        oracle_id: live.oracle_id.clone(),
                        name: live.name.clone(),
                        printed_name: live.printed_name.clone(),
                        set_code: live.set_code.clone(),
                        set_name: live.set_name.clone(),
                        collector_number: live.collector_number.clone(),
                        image_small: live.image_small.clone(),
                        qty: take,
                        condition: live.condition.clone(),
                        finish: live.finish.clone(),
                        lang: live.lang.clone(),
                        altered: live.altered,
                        signed: live.signed,
                        misprint: live.misprint,
                        proxy: live.proxy,
                        container_id: live.container_id.clone(),
                        container_name: live.container_name.clone(),
                        unit_price_usd: live.unit_price_usd,
                        price_date: live.price_date.clone(),
                        treatment: live.treatment.clone(),
                    });
                }
            }
            _ => {}
        }
    }

    Ok(out)
}

/// How many real copies and proxies of each card (by oracle id) an owner has, counted in SQL
/// rather than by loading every item.
pub async fn owned_by_oracle(pool: &SqlitePool, owner: &str) -> AppResult<std::collections::HashMap<String, (i64, i64)>> {
    let rows: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT p.oracle_id, SUM(CASE WHEN i.proxy THEN 0 ELSE i.qty END), SUM(CASE WHEN i.proxy THEN i.qty ELSE 0 END)
           FROM collection_items i JOIN printings p ON p.scryfall_id = i.scryfall_id
          WHERE i.owner_id = ? GROUP BY p.oracle_id",
    )
    .bind(owner)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|(oracle, real, proxies)| (oracle, (real, proxies))).collect())
}

/// Minimal fields needed to match owned copies to printings when pricing decks (`decks::deck_printings`),
/// avoiding the 6-table `ITEM_SELECT` join and `card_ratings` lookup.
#[derive(sqlx::FromRow)]
pub(crate) struct OwnedPrinting {
    pub id: String,
    pub oracle_id: String,
    pub container_id: Option<String>,
    pub qty: i64,
    pub finish: String,
    pub set_code: String,
    pub collector_number: String,
}

/// Real owned copies of just these cards (by oracle id) that have a known printing.
pub(crate) async fn owned_printings_for_cards(pool: &SqlitePool, owner: &str, oracle_ids: &[&str]) -> AppResult<Vec<OwnedPrinting>> {
    if oracle_ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_as::<_, OwnedPrinting>(
        "SELECT i.id, p.oracle_id, i.container_id, i.qty, i.finish, p.set_code, p.collector_number
           FROM collection_items i
           JOIN printings p ON p.scryfall_id = i.scryfall_id
          WHERE i.owner_id = ? AND i.proxy = 0 AND i.qty > 0
            AND p.oracle_id IN (SELECT value FROM json_each(?))",
    )
    .bind(owner)
    .bind(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?)
}

/// An owner's copies of just these cards (by oracle id), for a page about one deck, rather than
/// the whole collection.
pub async fn items_for_cards(pool: &SqlitePool, owner: &str, oracle_ids: &[&str]) -> AppResult<Vec<Item>> {
    if oracle_ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_as::<_, Item>(sqlx::AssertSqlSafe(format!(
        "{ITEM_SELECT} WHERE i.owner_id = ? AND p.oracle_id IN (SELECT value FROM json_each(?))"
    )))
    .bind(owner)
    .bind(serde_json::to_string(oracle_ids).map_err(anyhow::Error::from)?)
    .fetch_all(pool)
    .await?)
}

pub async fn items_for_owner(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Item>> {
    Ok(sqlx::query_as::<_, Item>(sqlx::AssertSqlSafe(format!("{ITEM_SELECT} WHERE i.owner_id = ?")))
        .bind(owner)
        .fetch_all(pool)
        .await?)
}

#[derive(Serialize)]
pub(crate) struct Summary {
    copies: i64,
    /// Proxies among `copies`. They have no market value and aren't counted in it.
    proxies: i64,
    distinct_printings: i64,
    /// Sum over copies that have a price. Copies without one are counted separately, not as $0.
    market_value_usd: f64,
    copies_without_price: i64,
    price_date: Option<String>,
    /// What was paid in US dollars, over the real copies that have a purchase price in dollars.
    /// The two counts below say which copies it leaves out; neither is counted as $0.
    purchase_total_usd: f64,
    /// Real copies with no purchase price recorded.
    copies_without_purchase_price: i64,
    /// Real copies whose purchase price is in another currency, so it isn't added in.
    copies_paid_in_other_currency: i64,
}

async fn summary(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Summary>> {
    Ok(Json(summary_for(&st.pool, &user.id).await?))
}

/// The Collection page's totals, shared with the MCP's `collection_summary`.
/// Aggregated directly in SQL over `collection_items` and `price_latest` instead of loading every
/// item through `ITEM_SELECT`.
pub(crate) async fn summary_for(pool: &SqlitePool, owner: &str) -> AppResult<Summary> {
    #[derive(sqlx::FromRow)]
    struct Row {
        copies: i64,
        proxies: i64,
        distinct_printings: i64,
        market_value_usd: f64,
        copies_without_price: i64,
        price_date: Option<String>,
        purchase_total_usd: f64,
        copies_without_purchase_price: i64,
        copies_paid_in_other_currency: i64,
    }
    let row: Row = sqlx::query_as(
        "SELECT
            COALESCE(SUM(i.qty), 0) AS copies,
            COALESCE(SUM(CASE WHEN i.proxy != 0 THEN i.qty ELSE 0 END), 0) AS proxies,
            COUNT(DISTINCT i.scryfall_id) AS distinct_printings,
            COALESCE(SUM(CASE
                WHEN i.proxy = 0 AND (CASE i.finish WHEN 'foil' THEN ps.usd_foil WHEN 'etched' THEN ps.usd_etched ELSE ps.usd END) IS NOT NULL
                THEN (CASE i.finish WHEN 'foil' THEN ps.usd_foil WHEN 'etched' THEN ps.usd_etched ELSE ps.usd END) * i.qty
                ELSE 0.0 END), 0.0) AS market_value_usd,
            COALESCE(SUM(CASE
                WHEN i.proxy = 0 AND (CASE i.finish WHEN 'foil' THEN ps.usd_foil WHEN 'etched' THEN ps.usd_etched ELSE ps.usd END) IS NULL
                THEN i.qty ELSE 0 END), 0) AS copies_without_price,
            MAX(CASE WHEN i.proxy = 0 THEN ps.date END) AS price_date,
            COALESCE(SUM(CASE
                WHEN i.proxy = 0 AND i.purchase_price IS NOT NULL AND COALESCE(i.purchase_currency, 'USD') = 'USD'
                THEN i.purchase_price * i.qty ELSE 0.0 END), 0.0) AS purchase_total_usd,
            COALESCE(SUM(CASE
                WHEN i.proxy = 0 AND i.purchase_price IS NULL
                THEN i.qty ELSE 0 END), 0) AS copies_without_purchase_price,
            COALESCE(SUM(CASE
                WHEN i.proxy = 0 AND i.purchase_price IS NOT NULL AND COALESCE(i.purchase_currency, 'USD') != 'USD'
                THEN i.qty ELSE 0 END), 0) AS copies_paid_in_other_currency
         FROM collection_items i
         LEFT JOIN price_latest ps ON ps.scryfall_id = i.scryfall_id
         WHERE i.owner_id = ?",
    )
    .bind(owner)
    .fetch_one(pool)
    .await?;
    Ok(Summary {
        copies: row.copies,
        proxies: row.proxies,
        distinct_printings: row.distinct_printings,
        market_value_usd: (row.market_value_usd * 100.0).round() / 100.0,
        copies_without_price: row.copies_without_price,
        price_date: row.price_date,
        purchase_total_usd: (row.purchase_total_usd * 100.0).round() / 100.0,
        copies_without_purchase_price: row.copies_without_purchase_price,
        copies_paid_in_other_currency: row.copies_paid_in_other_currency,
    })
}

// ── containers ─────────────────────────────────────────────────────────────

#[derive(Serialize, sqlx::FromRow)]
pub(crate) struct Container {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) name: String,
    /// Copies filed in this container itself, not counting its sections.
    pub(crate) copies: i64,
    /// The live deck whose swappable spares it holds (`decks::spares`): its id and name.
    pub(crate) spares_of_deck_id: Option<String>,
    pub(crate) spares_of_deck: Option<String>,
    /// The container this one is a section of; None at the top level.
    #[sqlx(skip)]
    pub(crate) parent_id: Option<String>,
    /// Names from the top-level container down to this one ("Big box", "Bulk Basic", "Plains").
    #[sqlx(skip)]
    pub(crate) path: Vec<String>,
    /// 0 for a top-level container, 1 for a section of one, and so on.
    #[sqlx(skip)]
    pub(crate) depth: usize,
    /// How many sections sit directly in it.
    #[sqlx(skip)]
    pub(crate) sections: usize,
    /// Market value of the copies that have a price; the rest are counted in `copies_without_price`.
    #[sqlx(skip)]
    pub(crate) market_value_usd: f64,
    #[sqlx(skip)]
    pub(crate) copies_without_price: i64,
    /// The same three with every section under it counted in too.
    #[sqlx(skip)]
    pub(crate) total_copies: i64,
    #[sqlx(skip)]
    pub(crate) total_market_value_usd: f64,
    #[sqlx(skip)]
    pub(crate) total_copies_without_price: i64,
    /// Art crop of the most valuable card inside (its sections included), for the container's
    /// tile, and its artist.
    #[sqlx(skip)]
    art: Option<String>,
    #[sqlx(skip)]
    artist: Option<String>,
}

async fn list_containers(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<Json<Vec<Container>>> {
    Ok(Json(containers_for(&st.pool, &user.id).await?))
}

/// The owner's binders, deck boxes, boxes and lists with copies and market value, shared with
/// the MCP. In tree order: each top-level container (by kind, then name) followed by its
/// sections, depth first; each has its own counts and, in `total_*`, those of everything under it.
pub(crate) async fn containers_for(pool: &SqlitePool, owner: &str) -> AppResult<Vec<Container>> {
    let mut conn = pool.acquire().await?;
    let tree = sections::Tree::load(&mut conn, owner).await?;
    let mut own: std::collections::HashMap<String, Container> = sqlx::query_as::<_, Container>(
        "SELECT ct.id, ct.kind, ct.name, IFNULL(SUM(i.qty), 0) AS copies, sd.id AS spares_of_deck_id, sd.name AS spares_of_deck FROM containers ct
         LEFT JOIN collection_items i ON i.container_id = ct.id
         LEFT JOIN decks sd ON sd.spares_container_id = ct.id AND sd.owner_id = ct.owner_id AND sd.archived = 0
         WHERE ct.owner_id = ? GROUP BY ct.id",
    )
    .bind(owner)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .map(|c| (c.id.clone(), c))
    .collect();
    // Every filed item once, with only its printing art and latest price (skipping `cards`,
    // `decks`, and `card_ratings` joins that container rollups don't use).
    #[derive(sqlx::FromRow)]
    struct FiledItem {
        container_id: String,
        qty: i64,
        proxy: bool,
        oracle_id: Option<String>,
        unit_price_usd: Option<f64>,
        image_art_crop: Option<String>,
        artist: Option<String>,
    }
    let items: Vec<FiledItem> = sqlx::query_as(
        "SELECT i.container_id, i.qty, i.proxy, p.oracle_id,
                CASE i.finish WHEN 'foil' THEN ps.usd_foil WHEN 'etched' THEN ps.usd_etched ELSE ps.usd END AS unit_price_usd,
                p.image_art_crop, p.artist
           FROM collection_items i
           LEFT JOIN printings p ON p.scryfall_id = i.scryfall_id
           LEFT JOIN price_latest ps ON ps.scryfall_id = i.scryfall_id
          WHERE i.owner_id = ? AND i.container_id IS NOT NULL",
    )
    .bind(owner)
    .fetch_all(&mut *conn)
    .await?;
    let mut by_container: std::collections::HashMap<&str, Vec<&FiledItem>> = std::collections::HashMap::new();
    for i in &items {
        by_container.entry(i.container_id.as_str()).or_default().push(i);
    }
    let round = |v: f64| (v * 100.0).round() / 100.0;
    let mut containers = Vec::new();
    for node in tree.ordered() {
        let Some(mut ct) = own.remove(&node.id) else { continue };
        ct.parent_id = node.parent_id.clone();
        ct.path = tree.path(&node.id);
        ct.depth = tree.depth(&node.id);
        ct.sections = tree.children(Some(&node.id)).count();
        for i in by_container.get(node.id.as_str()).into_iter().flatten().copied().filter(|i| !i.proxy) {
            match i.unit_price_usd {
                Some(p) => ct.market_value_usd += p * i.qty as f64,
                None => ct.copies_without_price += i.qty,
            }
        }
        // Everything under it, itself included.
        let inside: Vec<&FiledItem> = tree.subtree(&node.id).iter().flat_map(|n| by_container.get(n.id.as_str()).into_iter().flatten().copied()).collect();
        for i in &inside {
            ct.total_copies += i.qty;
            if i.proxy {
                continue;
            }
            match i.unit_price_usd {
                Some(p) => ct.total_market_value_usd += p * i.qty as f64,
                None => ct.total_copies_without_price += i.qty,
            }
        }
        ct.market_value_usd = round(ct.market_value_usd);
        ct.total_market_value_usd = round(ct.total_market_value_usd);
        let top = inside.iter().filter(|i| i.oracle_id.is_some() && !i.proxy).max_by(|a, b| {
            a.unit_price_usd.unwrap_or(-1.0).partial_cmp(&b.unit_price_usd.unwrap_or(-1.0)).unwrap_or(std::cmp::Ordering::Equal)
        });
        if let Some(top) = top {
            (ct.art, ct.artist) = (top.image_art_crop.clone(), top.artist.clone());
        }
        containers.push(ct);
    }
    Ok(containers)
}

#[derive(Deserialize)]
struct NewContainer {
    /// Left out for a section: the kind of the container it goes in.
    kind: Option<String>,
    name: String,
    /// The container it goes in; left out or null: top level.
    #[serde(default)]
    parent_id: Option<String>,
}

/// A container name as typed: trimmed, not blank, no line breaks or control characters, at most
/// `CONTAINER_NAME_MAX` characters.
pub(crate) fn container_name(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(AppError::bad("container needs a name"));
    }
    if name.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')) {
        return Err(AppError::bad("a container's name can't hold line breaks or control characters"));
    }
    if name.chars().count() > CONTAINER_NAME_MAX {
        return Err(AppError::bad(format!("a container's name can have at most {CONTAINER_NAME_MAX} characters")));
    }
    Ok(name.to_string())
}

async fn create_container(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Json(body): Json<NewContainer>,
) -> AppResult<Json<serde_json::Value>> {
    let name = container_name(&body.name)?;
    let kind = body.kind.map(|k| k.to_lowercase());
    if kind.as_deref().is_some_and(|k| !KINDS.contains(&k)) || (kind.is_none() && body.parent_id.is_none()) {
        return Err(AppError::bad(format!("container kind must be one of {}", KINDS.join(", "))));
    }
    st.limits.collection_writes.check_user(&user)?;
    let id = insert_container(&st.pool, &user.id, kind.as_deref(), &name, body.parent_id.as_deref()).await?;
    Ok(Json(serde_json::json!({ "id": id })))
}

/// The kind a section takes when none is said: its parent's, except that a section of a deck box
/// is a box (a "deck" container is a deck's box, and its cards count as in a deck).
pub(crate) fn section_kind(parent: &str) -> &str {
    if parent == "deck" { "box" } else { parent }
}

/// Make a container of a checked kind and name, in `parent` (None: top level), or answer with the
/// one of that kind and name already there. Without a kind, a section takes its parent's. Shared
/// with the MCP's `create_container`.
pub(crate) async fn insert_container(pool: &SqlitePool, owner: &str, kind: Option<&str>, name: &str, parent: Option<&str>) -> AppResult<String> {
    // Immediate, so the count and the insert are one step: two requests arriving together
    // can't both find room for the last one. Asking for a container that is already there
    // answers with it, as before, however many there are.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let kind = match (kind, parent) {
        (Some(k), _) => k.to_string(),
        (None, Some(p)) => {
            let parent: String = sqlx::query_scalar("SELECT kind FROM containers WHERE id = ? AND owner_id = ?")
                .bind(p)
                .bind(owner)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(AppError::NotFound("container"))?;
            section_kind(&parent).to_string()
        }
        (None, None) => return Err(AppError::bad(format!("container kind must be one of {}", KINDS.join(", ")))),
    };
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM containers WHERE owner_id = ? AND kind = ? AND name = ? AND IFNULL(parent_id, '') = IFNULL(?, '')")
            .bind(owner)
            .bind(&kind)
            .bind(name)
            .bind(parent)
            .fetch_optional(&mut *tx)
            .await?;
    let id = match existing {
        Some(id) => id,
        None => {
            if let Some(p) = parent {
                let tree = sections::Tree::load(&mut tx, owner).await?;
                sections::check_parent(&tree, None, p)?;
            }
            let have: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(owner).fetch_one(&mut *tx).await?;
            if have >= CONTAINERS_MAX {
                return Err(AppError::Conflict(format!("You already have {CONTAINERS_MAX} binders, boxes and lists. Delete one you no longer use first.")));
            }
            let id = new_id();
            sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at, parent_id) VALUES (?,?,?,?,?,?)")
                .bind(&id)
                .bind(owner)
                .bind(&kind)
                .bind(name)
                .bind(now())
                .bind(parent)
                .execute(&mut *tx)
                .await?;
            id
        }
    };
    tx.commit().await?;
    Ok(id)
}

/// The container of this kind and name, made at the top level if there is none. One already in
/// a box (a section) counts: an import naming "Bulk Red" finds the one moved into the big box.
/// Two of that name: the top-level one, else the oldest.
pub async fn ensure_container(pool: &SqlitePool, owner: &str, kind: &str, name: &str) -> AppResult<String> {
    let kind = kind.to_lowercase();
    if !KINDS.contains(&kind.as_str()) {
        return Err(AppError::bad(format!("container kind must be one of {}", KINDS.join(", "))));
    }
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::bad("container needs a name"));
    }
    let find = || {
        sqlx::query_scalar::<_, String>(
            "SELECT id FROM containers WHERE owner_id = ? AND kind = ? AND name = ? ORDER BY parent_id IS NOT NULL, created_at, id LIMIT 1",
        )
        .bind(owner)
        .bind(&kind)
        .bind(name)
    };
    if let Some(id) = find().fetch_optional(pool).await? {
        return Ok(id);
    }
    sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING")
        .bind(new_id())
        .bind(owner)
        .bind(&kind)
        .bind(name)
        .bind(now())
        .execute(pool)
        .await?;
    Ok(find().fetch_one(pool).await?)
}

/// A rename, a move into another container, or both. `parent_id` left out keeps it where it is;
/// null moves it to the top level.
#[derive(Deserialize)]
struct EditContainer {
    name: Option<String>,
    #[serde(default, deserialize_with = "crate::util::double_option")]
    parent_id: Option<Option<String>>,
}

async fn edit_container(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    Json(body): Json<EditContainer>,
) -> AppResult<()> {
    let name = body.name.as_deref().map(container_name).transpose()?;
    st.limits.collection_writes.check_user(&user)?;
    update_container(&st.pool, &user.id, &id, name.as_deref(), body.parent_id.as_ref().map(|p| p.as_deref())).await
}

/// Rename a container (`name`), move it (`parent`: Some(None) is the top level, Some(Some(id))
/// inside that one), or both. Its cards and sections go with it. Shared with the MCP's
/// `update_container`.
pub(crate) async fn update_container(pool: &SqlitePool, owner: &str, id: &str, name: Option<&str>, parent: Option<Option<&str>>) -> AppResult<()> {
    // Immediate, so the name can't be taken, or the tree change, between the checks and the
    // write. (Names are unique among siblings; without the check a clash was a database error.)
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let tree = sections::Tree::load(&mut tx, owner).await?;
    let me = tree.get(id).ok_or(AppError::NotFound("container"))?.clone();
    let parent = match parent {
        None => me.parent_id.clone(),
        Some(None) => None,
        Some(Some(p)) => {
            sections::check_parent(&tree, Some(id), p)?;
            Some(p.to_string())
        }
    };
    let name = name.unwrap_or(&me.name).to_string();
    let clash = tree.children(parent.as_deref()).find(|n| n.id != id && n.kind == me.kind && n.name == name);
    if clash.is_some() {
        let place = match parent.as_deref() {
            Some(p) => format!(" in {}", tree.shown(p)),
            None => String::new(),
        };
        return Err(AppError::Conflict(format!("You already have a {} called {name}{place}.", me.kind)));
    }
    sqlx::query("UPDATE containers SET name = ?, parent_id = ? WHERE id = ? AND owner_id = ?")
        .bind(&name)
        .bind(&parent)
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Deleting a container keeps its cards: a section's go into the container it was in, a top-level
/// one's become unfiled. One that still has sections is refused (409) and changes nothing. A container that isn't the caller's (someone else's, already deleted, never there) is a 404 and changes nothing.
async fn delete_container(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>) -> AppResult<()> {
    st.limits.collection_writes.check_user(&user)?;
    if delete_container_for_owner(&st.pool, &user.id, &id, Contents::Unfile).await? { Ok(()) } else { Err(AppError::NotFound("container")) }
}

/// What deleting a container does with what is in it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Contents {
    /// The page's delete: its cards go where it was, as the route's comment says.
    Unfile,
    /// The MCP's `delete_container`: only an empty one that isn't a deck box goes. One that holds
    /// any card row, or is a deck box, is refused (409) and nothing changes, so it never unfiles.
    MustBeEmpty,
}

/// Returns whether `owner` had this container (false: nothing was there to delete).
pub(crate) async fn delete_container_for_owner(pool: &SqlitePool, owner: &str, id: &str, contents: Contents) -> AppResult<bool> {
    // Immediate: it reads the container's cards and then rewrites them.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mine: Option<(String, Option<String>)> = sqlx::query_as("SELECT kind, parent_id FROM containers WHERE id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner)
        .fetch_optional(&mut *tx)
        .await?;
    let Some((kind, parent)) = mine else {
        return Ok(false);
    };
    if contents == Contents::MustBeEmpty && kind == "deck" {
        return Err(AppError::Conflict("It's a deck box, and a deck box is only deleted on the Collection page.".into()));
    }
    // Its sections would have nowhere to go: move or delete them first.
    let sections: Vec<String> = sqlx::query_scalar("SELECT name FROM containers WHERE parent_id = ? AND owner_id = ? ORDER BY name")
        .bind(id)
        .bind(owner)
        .fetch_all(&mut *tx)
        .await?;
    if !sections.is_empty() {
        return Err(AppError::Conflict(format!(
            "It still has {} ({}). Move or delete {} first.",
            if sections.len() == 1 { "a section".to_string() } else { format!("{} sections", sections.len()) },
            sections.join(", "),
            if sections.len() == 1 { "it" } else { "them" }
        )));
    }
    // Its cards go where it was: into the container it was a section of (they are still in that
    // box), or loose for a top-level one. Unfiling can collide with an identical row there, so it
    // goes through the op, which merges.
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = ? AND owner_id = ?")
        .bind(id)
        .bind(owner)
        .fetch_all(&mut *tx)
        .await?;
    if contents == Contents::MustBeEmpty && !ids.is_empty() {
        let copies: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(qty), 0) FROM collection_items WHERE container_id = ? AND owner_id = ?")
            .bind(id)
            .bind(owner)
            .fetch_one(&mut *tx)
            .await?;
        return Err(AppError::Conflict(format!(
            "It still holds {}. Move {} out first.",
            if copies == 1 { "a card".to_string() } else { format!("{copies} cards") },
            if copies == 1 { "it" } else { "them" }
        )));
    }
    for item_id in ids {
        let op = Op {
            op_id: new_id(),
            device_id: None,
            op: OpKind::Update {
                item_id,
                condition: None,
                finish: None,
                lang: None,
                container_id: Some(parent.clone()),
                purchase_price: None,
                note: None,
                proxy: None,
                altered: None,
                signed: None,
                scryfall_id: None,
                split: None,
                for_ops: vec![],
            },
        };
        apply_op(&mut tx, owner, &op).await?;
    }
    sqlx::query("UPDATE decks SET container_id = NULL WHERE container_id = ? AND owner_id = ?")
        .bind(id).bind(owner).execute(&mut *tx).await?;
    sqlx::query("UPDATE decks SET spares_container_id = NULL WHERE spares_container_id = ? AND owner_id = ?")
        .bind(id).bind(owner).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM containers WHERE id = ? AND owner_id = ?").bind(id).bind(owner).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(true)
}

/// Export in Mythic Tools' column layout, so the file round-trips into Mythic Tools or back into Yama.
/// One column of Yama's own at the end, "Special Printing", names a special printing in words
/// ("Surge foil, Showcase"); importers read columns by name, so it's ignored there.
async fn export_csv(State(st): State<AppState>, CurrentUser(user): CurrentUser) -> AppResult<impl IntoResponse> {
    let items = items_for_owner(&st.pool, &user.id).await?;
    let mut w = csv::Writer::from_writer(Vec::new());
    w.write_record([
        "Card Name", "Set Code", "Set Name", "Collector Number", "Rarity", "Language", "Quantity", "Condition", "Finish",
        "Altered", "Signed", "Misprint", "Proxy", "Price (USD)", "Price Date", "Scryfall ID", "Container Type",
        "Container Name", "Purchase Price (USD)", "Special Printing",
    ])
    .map_err(anyhow::Error::from)?;
    let opt = |v: &Option<String>| v.clone().unwrap_or_default();
    let money = |v: Option<f64>| v.map(|p| format!("{p:.2}")).unwrap_or_default();
    for i in items {
        w.write_record([
            opt(&i.name),
            opt(&i.set_code),
            opt(&i.set_name),
            opt(&i.collector_number),
            opt(&i.rarity),
            i.lang.clone(),
            i.qty.to_string(),
            i.condition.clone(),
            i.finish.clone(),
            i.altered.to_string(),
            i.signed.to_string(),
            i.misprint.to_string(),
            i.proxy.to_string(),
            money(i.unit_price_usd),
            opt(&i.price_date),
            i.scryfall_id.clone(),
            opt(&i.container_kind),
            opt(&i.container_name),
            money(if i.purchase_currency.as_deref() == Some("USD") { i.purchase_price } else { None }),
            i.treatment.label(Some(&i.finish)).unwrap_or_default(),
        ])
        .map_err(anyhow::Error::from)?;
    }
    let body = w.into_inner().map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"yama-collection.csv\""),
        ],
        body,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn user(pool: &SqlitePool) -> String {
        sqlx::query("INSERT INTO users (id, email, display_name, created_at) VALUES ('u1','a@b.c','A','now')")
            .execute(pool)
            .await
            .unwrap();
        "u1".into()
    }

    #[tokio::test]
    async fn rows_carry_what_makes_their_printing_special_and_the_export_names_it() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, promo_types, frame_effects, border_color, full_art, updated_at)
             VALUES ('p-wce','o-wce','West Coast Expansion','msc','Marvel Super Heroes Commander','40','en','[\"nonfoil\",\"foil\"]','[\"surgefoil\",\"universesbeyond\"]','[]','black',0,'now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let mut tx = pool.begin().await.unwrap();
        for (op_id, finish) in [("a", "foil"), ("b", "nonfoil")] {
            let op = Op {
                op_id: op_id.into(),
                device_id: None,
                op: OpKind::Add { scryfall_id: "p-wce".into(), qty: 1, copy: CopyKind { condition: nm(), finish: finish.into(), lang: en(), ..Default::default() }, container_id: None, purchase_price: None, purchase_currency: None },
            };
            apply_op(&mut tx, &owner, &op).await.unwrap();
        }
        tx.commit().await.unwrap();
        let items = items_for_owner(&pool, &owner).await.unwrap();
        let labels: Vec<(String, Option<String>)> = items.iter().map(|i| (i.finish.clone(), i.treatment.label(Some(&i.finish)))).collect();
        assert!(labels.contains(&("foil".into(), Some("Surge foil".into()))), "{labels:?}");
        // A regular copy of a printing that also comes in surge foil isn't a surge foil.
        assert!(labels.contains(&("nonfoil".into(), None)), "{labels:?}");
        // The web gets Scryfall's lists to name it; empty lists and plain values are left out.
        let row = serde_json::to_value(&items[0]).unwrap();
        assert_eq!(row["promo_types"], serde_json::json!(["surgefoil", "universesbeyond"]));
        assert!(row.get("frame_effects").is_none() && row.get("full_art").is_none(), "{row}");
    }

    #[tokio::test]
    async fn ops_merge_and_dedupe() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        let add = |op_id: &str, qty| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Add {
                scryfall_id: "p1".into(),
                qty,
                copy: CopyKind { condition: nm(), finish: nonfoil(), lang: en(), ..Default::default() },
                container_id: None,
                purchase_price: None,
                purchase_currency: None,
            },
        };
        let mut tx = pool.begin().await.unwrap();
        assert!(apply_op(&mut tx, &owner, &add("a", 1)).await.unwrap());
        assert!(apply_op(&mut tx, &owner, &add("b", 2)).await.unwrap());
        assert!(!apply_op(&mut tx, &owner, &add("b", 2)).await.unwrap()); // retried sync
        tx.commit().await.unwrap();
        let (id, qty): (String, i64) = sqlx::query_as("SELECT id, qty FROM collection_items").fetch_one(&pool).await.unwrap();
        assert_eq!(qty, 3);

        // Update to foil, then add a foil: the rows merge.
        let mut tx = pool.begin().await.unwrap();
        let up = Op {
            op_id: "c".into(),
            device_id: None,
            op: OpKind::Update {
                item_id: id,
                condition: None,
                finish: Some("foil".into()),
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
            },
        };
        apply_op(&mut tx, &owner, &up).await.unwrap();
        let mut foil = add("d", 1);
        if let OpKind::Add { copy, .. } = &mut foil.op {
            copy.finish = "foil".into();
        }
        apply_op(&mut tx, &owner, &foil).await.unwrap();
        tx.commit().await.unwrap();
        let rows: Vec<(String, i64)> = sqlx::query_as("SELECT finish, qty FROM collection_items").fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![("foil".into(), 4)]);
    }

    #[tokio::test]
    async fn deleting_a_container_keeps_cards_and_decks_and_is_owner_scoped() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        sqlx::query("INSERT INTO users (id, email, display_name, created_at) VALUES ('u2','other@example.com','Other','now')")
            .execute(&pool).await.unwrap();
        let box_id = ensure_container(&pool, &owner, "box", "Reality lab").await.unwrap();
        sqlx::query("INSERT INTO decks (id, owner_id, name, container_id, created_at, updated_at) VALUES ('d1', ?, 'Saved deck', ?, 'now', 'now')")
            .bind(&owner).bind(&box_id).execute(&pool).await.unwrap();
        for (op_id, qty, container_id) in [("loose", 2, None), ("boxed", 3, Some(box_id.clone()))] {
            let mut tx = pool.begin().await.unwrap();
            apply_op(&mut tx, &owner, &Op {
                op_id: op_id.into(), device_id: None,
                op: OpKind::Add {
                    scryfall_id: "p1".into(), qty,
                    copy: CopyKind { condition: nm(), finish: nonfoil(), lang: en(), ..Default::default() },
                    container_id, purchase_price: None, purchase_currency: None,
                },
            }).await.unwrap();
            tx.commit().await.unwrap();
        }
        assert!(!delete_container_for_owner(&pool, "u2", &box_id, Contents::Unfile).await.unwrap(), "someone else's box");
        let linked: Option<String> = sqlx::query_scalar("SELECT container_id FROM decks WHERE id = 'd1'").fetch_one(&pool).await.unwrap();
        assert_eq!(linked.as_deref(), Some(box_id.as_str()));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE id = ?").bind(&box_id).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 1);

        assert!(delete_container_for_owner(&pool, &owner, &box_id, Contents::Unfile).await.unwrap());
        // A retry after a lost response changes nothing more (the route answers 404, which the
        // page reads as already deleted).
        assert!(!delete_container_for_owner(&pool, &owner, &box_id, Contents::Unfile).await.unwrap());
        let rows: Vec<(i64, Option<String>)> = sqlx::query_as("SELECT qty, container_id FROM collection_items WHERE owner_id = ?")
            .bind(&owner).fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![(5, None)]);
        let linked: Option<String> = sqlx::query_scalar("SELECT container_id FROM decks WHERE id = 'd1'").fetch_one(&pool).await.unwrap();
        assert_eq!(linked, None); // the saved deck survives without a dangling box
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE id = ?").bind(&box_id).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 0);
        let empty = ensure_container(&pool, &owner, "box", "Empty").await.unwrap();
        assert!(delete_container_for_owner(&pool, &owner, &empty, Contents::Unfile).await.unwrap());
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE id = ?").bind(empty).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 0);
    }

    /// A printing Yama knows, priced or not, for tests through the routes.
    async fn printing(pool: &SqlitePool, id: &str, name: &str) {
        sqlx::query("INSERT OR IGNORE INTO cards (oracle_id, name, type_line, color_identity, legalities, updated_at) VALUES (?, ?, 'Artifact', '', '{}', 'now')")
            .bind(format!("o-{id}")).bind(name).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES (?, ?, ?, 'tst', 'Test Set', ?, 'en', 'now')")
            .bind(id).bind(format!("o-{id}")).bind(name).bind(id).execute(pool).await.unwrap();
    }

    #[tokio::test]
    async fn client_ops_take_only_conditions_finishes_and_languages_yama_knows() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "collector@example.com").await;
        printing(&pool, "p1", "Sol Ring").await;
        let ops = |body: serde_json::Value| send(&app, Method::POST, "/api/collection/ops", Some(&token), Some(body));
        let add = |op_id: &str, extra: serde_json::Value| {
            let mut op = json!({ "op_id": op_id, "kind": "add", "scryfall_id": "p1", "qty": 1 });
            op.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!([op])
        };

        // Refused before anything is written, so the op id isn't used up either.
        let bad = [
            json!({ "condition": "=HYPERLINK(\"https://evil.example\")" }),
            json!({ "condition": "nm" }),
            json!({ "finish": "shiny" }),
            json!({ "lang": "@SUM(1+1)" }),
            json!({ "lang": "english" }),
            json!({ "lang": "xx" }),
            json!({ "scryfall_id": "p".repeat(MAX_ID + 1) }),
            json!({ "scryfall_id": "" }),
            json!({ "container_id": "c".repeat(MAX_ID + 1) }),
            json!({ "qty": 0 }),
            json!({ "qty": MAX_OP_QTY + 1 }),
            json!({ "purchase_price": -1.0 }),
            json!({ "purchase_price": 1.0e12 }),
            json!({ "purchase_currency": "dollars" }),
        ];
        for extra in bad {
            let (status, body) = ops(add("a", extra.clone())).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{extra}: {body}");
        }
        let rows: i64 = sqlx::query_scalar("SELECT (SELECT COUNT(*) FROM collection_items) + (SELECT COUNT(*) FROM applied_ops)").fetch_one(&pool).await.unwrap();
        assert_eq!(rows, 0);

        // The defaults and every listed value are fine.
        let (status, _) = ops(add("a", json!({}))).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = ops(add("b", json!({ "condition": "DMG", "finish": "etched", "lang": "ja", "purchase_price": 2.5, "purchase_currency": "USD" }))).await;
        assert_eq!(status, StatusCode::OK);
        // A language the list hasn't heard of yet is fine once card data has a printing in it
        // ("change printing" sends the printing's own language).
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES ('p-new', 'o-p1', 'Sol Ring', 'tst', 'Test Set', 'new', 'tlh', 'now')")
            .execute(&pool).await.unwrap();
        let (status, body) = ops(add("b2", json!({ "scryfall_id": "p-new", "lang": "tlh" }))).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let item: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id = 'p1' AND condition = 'NM'").fetch_one(&pool).await.unwrap();

        // Changing a copy: the same lists, and a bounded note.
        let update = |op_id: &str, extra: serde_json::Value| {
            let mut op = json!({ "op_id": op_id, "kind": "update", "item_id": item });
            op.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!([op])
        };
        let bad = [
            json!({ "condition": "+1" }),
            json!({ "finish": "-foil" }),
            json!({ "lang": "xx" }),
            json!({ "note": "n".repeat(NOTE_MAX + 1) }),
            json!({ "purchase_price": -0.01 }),
            json!({ "split": MAX_OP_QTY + 1 }),
        ];
        for extra in bad {
            let (status, body) = ops(update("c", extra.clone())).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{extra}: {body}");
        }
        let (status, _) = ops(update("c", json!({ "condition": "LP", "lang": "de", "note": "from Dave", "purchase_price": null }))).await;
        assert_eq!(status, StatusCode::OK);
        let kept: (String, String, String) = sqlx::query_as("SELECT condition, finish, lang FROM collection_items WHERE id = ?").bind(&item).fetch_one(&pool).await.unwrap();
        assert_eq!(kept, ("LP".into(), "nonfoil".into(), "de".into()));

        // One request carries at most MAX_OPS changes, and each needs a usable op id.
        let many: Vec<_> = (0..=MAX_OPS).map(|i| json!({ "op_id": format!("m{i}"), "kind": "adjust", "item_id": item, "delta": 1 })).collect();
        assert_eq!(ops(json!(many)).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(ops(json!([{ "op_id": " ", "kind": "remove", "item_id": item }])).await.0, StatusCode::BAD_REQUEST);
        // Ids are bounded whatever the op, since every op's JSON is kept.
        let long_id = "i".repeat(MAX_ID + 1);
        for op in [
            json!({ "op_id": "e", "kind": "remove", "item_id": long_id }),
            json!({ "op_id": "e", "kind": "adjust", "item_id": long_id, "delta": 1 }),
            json!({ "op_id": "e", "kind": "update", "item_id": long_id }),
            json!({ "op_id": "e", "kind": "update", "item_id": item, "scryfall_id": long_id }),
        ] {
            assert_eq!(ops(json!([op])).await.0, StatusCode::BAD_REQUEST, "{op}");
        }
        let kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM applied_ops WHERE op_id = 'e'").fetch_one(&pool).await.unwrap();
        assert_eq!(kept, 0);
        assert_eq!(ops(json!([{ "op_id": "d", "kind": "adjust", "item_id": item, "delta": -(MAX_OP_QTY + 1) }])).await.0, StatusCode::BAD_REQUEST);
        let qty: i64 = sqlx::query_scalar("SELECT qty FROM collection_items WHERE id = ?").bind(&item).fetch_one(&pool).await.unwrap();
        assert_eq!(qty, 1);
    }

    #[tokio::test]
    async fn collection_changes_are_rate_limited_per_account() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "collector@example.com").await;
        let (_, other) = user(&pool, "other@example.com").await;
        let mut refused = None;
        for i in 0..2_000 {
            let (status, _) = send(&app, Method::POST, "/api/collection/ops", Some(&token), Some(json!([]))).await;
            if status == StatusCode::TOO_MANY_REQUESTS {
                refused = Some(i);
                break;
            }
            assert_eq!(status, StatusCode::OK);
        }
        assert!(refused.is_some_and(|n| n >= 100), "a script is stopped, a person at a screen isn't: {refused:?}");
        let (status, _) = send(&app, Method::POST, "/api/containers", Some(&token), Some(json!({ "kind": "box", "name": "Bulk" }))).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        let (status, _) = send(&app, Method::POST, "/api/collection/ops", Some(&other), Some(json!([]))).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn container_names_are_checked_and_unknown_containers_are_not_found() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        use serde_json::json;
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "collector@example.com").await;
        let (_, other) = user(&pool, "other@example.com").await;
        let make = |kind: &str, name: &str| send(&app, Method::POST, "/api/containers", Some(&token), Some(json!({ "kind": kind, "name": name })));
        let (_, bulk) = make("box", "Bulk").await;
        let (_, trade) = make("box", "Trade").await;
        let (_, binder) = make("binder", "Rares").await;
        let (bulk, trade, binder) = (bulk["id"].as_str().unwrap(), trade["id"].as_str().unwrap(), binder["id"].as_str().unwrap());
        let rename = |token: &str, id: &str, name: &str| {
            let (token, path) = (token.to_string(), format!("/api/containers/{id}"));
            let (app, body) = (app.clone(), json!({ "name": name }));
            async move { send(&app, Method::PATCH, &path, Some(&token), Some(body)).await.0 }
        };

        // A name another box already has is a conflict (it was a 500); a binder may share it.
        assert_eq!(rename(&token, trade, "Bulk").await, StatusCode::CONFLICT);
        assert_eq!(rename(&token, trade, "  Bulk  ").await, StatusCode::CONFLICT);
        assert_eq!(rename(&token, binder, "Bulk").await, StatusCode::OK);
        assert_eq!(rename(&token, trade, "Trade").await, StatusCode::OK, "its own name again");
        // Blank, multi-line and overlong names are refused, for a new container too.
        let long = "n".repeat(CONTAINER_NAME_MAX + 1);
        for bad in ["", "   ", "two\nlines", "two\u{2029}lines", long.as_str()] {
            assert_eq!(rename(&token, trade, bad).await, StatusCode::BAD_REQUEST, "{bad:?}");
            assert_eq!(make("box", bad).await.0, StatusCode::BAD_REQUEST, "{bad:?}");
        }
        assert_eq!(rename(&token, trade, &"é".repeat(CONTAINER_NAME_MAX)).await, StatusCode::OK);
        // A container that isn't yours, or isn't there, is not found, and nothing changes.
        assert_eq!(rename(&other, bulk, "Mine now").await, StatusCode::NOT_FOUND);
        assert_eq!(rename(&token, "nope", "Anything").await, StatusCode::NOT_FOUND);
        let delete = |token: &str, id: &str| {
            let (token, path, app) = (token.to_string(), format!("/api/containers/{id}"), app.clone());
            async move { send(&app, Method::DELETE, &path, Some(&token), None).await.0 }
        };
        assert_eq!(delete(&other, bulk).await, StatusCode::NOT_FOUND);
        assert_eq!(delete(&token, "nope").await, StatusCode::NOT_FOUND);
        let names: Vec<String> = sqlx::query_scalar("SELECT name FROM containers ORDER BY created_at, name").fetch_all(&pool).await.unwrap();
        assert_eq!(names.len(), 3);
        assert!(names.contains(&"Bulk".to_string()) && !names.contains(&"Mine now".to_string()), "{names:?}");
        assert_eq!(delete(&token, bulk).await, StatusCode::OK);
        assert_eq!(delete(&token, bulk).await, StatusCode::NOT_FOUND, "already deleted");

        // An account makes at most CONTAINERS_MAX by hand. With room for one more, two
        // requests arriving together get one container between them.
        let owner: String = sqlx::query_scalar("SELECT owner_id FROM containers LIMIT 1").fetch_one(&pool).await.unwrap();
        let have: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(&owner).fetch_one(&pool).await.unwrap();
        for i in have..CONTAINERS_MAX - 1 {
            sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?, ?, 'list', ?, 'now')")
                .bind(format!("c{i}")).bind(&owner).bind(format!("List {i}")).execute(&pool).await.unwrap();
        }
        let (one, two) = tokio::join!(make("box", "One more"), make("box", "And another"));
        let got = [one.0, two.0];
        assert!(got.contains(&StatusCode::OK) && got.contains(&StatusCode::CONFLICT), "{got:?}");
        let have: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM containers WHERE owner_id = ?").bind(&owner).fetch_one(&pool).await.unwrap();
        assert_eq!(have, CONTAINERS_MAX);
        // One that is already there is still answered with its id, and an unknown kind refused.
        let (status, again) = make("binder", "Bulk").await;
        assert_eq!((status, again["id"].as_str()), (StatusCode::OK, Some(binder)));
        assert_eq!(make("crate", "Nope").await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn the_purchase_total_says_which_copies_it_leaves_out() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        for id in ["p1", "p2", "p3", "p4"] {
            printing(&pool, id, id).await;
        }
        let add = |op_id: &str, id: &str, qty, price: Option<f64>, currency: Option<&str>, proxy| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Add {
                scryfall_id: id.into(),
                qty,
                copy: CopyKind { condition: nm(), finish: nonfoil(), lang: en(), proxy, ..Default::default() },
                container_id: None,
                purchase_price: price,
                purchase_currency: currency.map(String::from),
            },
        };
        let mut tx = pool.begin().await.unwrap();
        for op in [
            add("a", "p1", 2, Some(1.5), Some("USD"), false),
            add("b", "p2", 3, None, None, false),
            add("c", "p3", 4, Some(9.0), Some("EUR"), false),
            add("d", "p4", 1, Some(0.25), None, false),
            add("e", "p4", 5, Some(100.0), Some("USD"), true),
        ] {
            apply_op(&mut tx, &owner, &op).await.unwrap();
        }
        tx.commit().await.unwrap();
        let s = summary_for(&pool, &owner).await.unwrap();
        // $3.00 for two copies and $0.25 for one with no currency named (dollars). The three
        // with no price and the four paid in euros are counted, not added in as $0; proxies
        // are left out of all of it.
        assert_eq!(s.purchase_total_usd, 3.25);
        assert_eq!((s.copies_without_purchase_price, s.copies_paid_in_other_currency), (3, 4));
        assert_eq!((s.copies, s.proxies), (15, 5));
    }

    #[test]
    fn null_clears_and_absent_leaves_alone() {
        let clear: Op = serde_json::from_str(r#"{"op_id":"a","kind":"update","item_id":"i","container_id":null}"#).unwrap();
        let keep: Op = serde_json::from_str(r#"{"op_id":"b","kind":"update","item_id":"i","condition":"LP"}"#).unwrap();
        let OpKind::Update { container_id, .. } = clear.op else { panic!() };
        assert_eq!(container_id, Some(None));
        let OpKind::Update { container_id, condition, .. } = keep.op else { panic!() };
        assert_eq!(container_id, None);
        assert_eq!(condition.as_deref(), Some("LP"));
    }

    #[tokio::test]
    async fn ops_on_a_merged_row_follow_it() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        let add = |op_id: &str, finish: &str| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Add {
                scryfall_id: "p1".into(),
                qty: 1,
                copy: CopyKind { condition: nm(), finish: finish.into(), lang: en(), ..Default::default() },
                container_id: None,
                purchase_price: None,
                purchase_currency: None,
            },
        };
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &add("a", "nonfoil")).await.unwrap();
        apply_op(&mut tx, &owner, &add("b", "foil")).await.unwrap();
        tx.commit().await.unwrap();
        let nonfoil: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE finish='nonfoil'").fetch_one(&pool).await.unwrap();

        // Device A marks the nonfoil copy as foil: it merges into the foil row.
        let mut tx = pool.begin().await.unwrap();
        let update = Op {
            op_id: "c".into(),
            device_id: None,
            op: OpKind::Update { item_id: nonfoil.clone(), condition: None, finish: Some("foil".into()), lang: None, container_id: None, purchase_price: None, note: None, proxy: None, altered: None, signed: None, scryfall_id: None, split: None, for_ops: vec![] },
        };
        apply_op(&mut tx, &owner, &update).await.unwrap();
        // Device B, offline before that, adds two to the old row id.
        apply_op(&mut tx, &owner, &Op { op_id: "d".into(), device_id: None, op: OpKind::Adjust { item_id: nonfoil, delta: 2 } }).await.unwrap();
        tx.commit().await.unwrap();
        let rows: Vec<(String, i64)> = sqlx::query_as("SELECT finish, qty FROM collection_items").fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![("foil".into(), 4)]);
    }

    #[tokio::test]
    async fn update_sets_a_foil_back_to_regular_and_refuses_unknown_finishes() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        let mut tx = pool.begin().await.unwrap();
        let add = Op {
            op_id: "a".into(),
            device_id: None,
            op: OpKind::Add {
                scryfall_id: "p1".into(),
                qty: 1,
                copy: CopyKind { condition: nm(), finish: "foil".into(), lang: en(), ..Default::default() },
                container_id: None,
                purchase_price: None,
                purchase_currency: None,
            },
        };
        apply_op(&mut tx, &owner, &add).await.unwrap();
        tx.commit().await.unwrap();
        let id: String = sqlx::query_scalar("SELECT id FROM collection_items").fetch_one(&pool).await.unwrap();
        let set = |op_id: &str, finish: &str| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Update { item_id: id.clone(), condition: None, finish: Some(finish.into()), lang: None, container_id: None, purchase_price: None, note: None, proxy: None, altered: None, signed: None, scryfall_id: None, split: None, for_ops: vec![] },
        };
        let mut tx = pool.begin().await.unwrap();
        assert!(apply_op(&mut tx, &owner, &set("b", "shiny")).await.is_err());
        drop(tx);
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &set("c", "nonfoil")).await.unwrap();
        tx.commit().await.unwrap();
        let rows: Vec<(String, i64)> = sqlx::query_as("SELECT finish, qty FROM collection_items").fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![("nonfoil".into(), 1)]);
    }

    #[tokio::test]
    async fn update_changes_the_printing_of_the_same_card_only() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        for (id, oracle, set) in [("ltr", "doom", "ltr"), ("ltr-x", "doom", "ltc"), ("bolt", "bolt", "m10")] {
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES (?,?,'Card',?,'Set','1','en','now')")
                .bind(id)
                .bind(oracle)
                .bind(set)
                .execute(&pool)
                .await
                .unwrap();
        }
        let add = |op_id: &str, scryfall_id: &str, qty| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Add {
                scryfall_id: scryfall_id.into(),
                qty,
                copy: CopyKind { condition: nm(), finish: nonfoil(), lang: en(), ..Default::default() },
                container_id: None,
                purchase_price: None,
                purchase_currency: None,
            },
        };
        let reprint = |op_id: &str, item_id: &str, to: &str| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Update {
                item_id: item_id.into(),
                condition: None,
                finish: None,
                lang: None,
                container_id: None,
                purchase_price: None,
                note: None,
                proxy: None,
                altered: None,
                signed: None,
                scryfall_id: Some(to.into()),
                split: None,
                for_ops: vec![],
            },
        };
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &add("a", "ltr", 2)).await.unwrap();
        tx.commit().await.unwrap();
        let id: String = sqlx::query_scalar("SELECT id FROM collection_items").fetch_one(&pool).await.unwrap();

        // Another card's printing, or one we don't know, is refused.
        for (op_id, to) in [("b", "bolt"), ("c", "nope")] {
            let mut tx = pool.begin().await.unwrap();
            assert!(apply_op(&mut tx, &owner, &reprint(op_id, &id, to)).await.is_err());
        }

        // The right card: the row keeps its id and copies.
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &reprint("d", &id, "ltr-x")).await.unwrap();
        tx.commit().await.unwrap();
        let rows: Vec<(String, String, i64)> = sqlx::query_as("SELECT id, scryfall_id, qty FROM collection_items").fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![(id.clone(), "ltr-x".into(), 2)]);

        // Back again, onto a row that already holds that printing: they merge.
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &add("e", "ltr", 1)).await.unwrap();
        // Both rows' notes survive the merge.
        sqlx::query("UPDATE collection_items SET note = CASE scryfall_id WHEN 'ltr' THEN 'mine' ELSE 'from a trade' END")
            .execute(&mut *tx)
            .await
            .unwrap();
        apply_op(&mut tx, &owner, &reprint("f", &id, "ltr")).await.unwrap();
        tx.commit().await.unwrap();
        let rows: Vec<(String, i64, Option<String>)> = sqlx::query_as("SELECT scryfall_id, qty, note FROM collection_items").fetch_all(&pool).await.unwrap();
        assert_eq!(rows, vec![("ltr".into(), 3, Some("mine\nfrom a trade".into()))]);
    }

    /// Copies split off a row (a finish correction, one copy changed) are the same copies: the new
    /// row keeps the date they were added, and so does a whole row merging into a newer twin.
    #[tokio::test]
    async fn changed_copies_keep_the_date_they_were_added() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, created_at, updated_at) VALUES ('old','u1','p1',3,'NM','nonfoil','en',0,0,0,0,'2026-10-18T20:00:00Z','2026-10-18T20:00:00Z')")
            .execute(&pool)
            .await
            .unwrap();
        let to_foil = |op_id: &str, split| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Update { item_id: "old".into(), condition: None, finish: Some("foil".into()), lang: None, container_id: None, purchase_price: None, note: None, proxy: None, altered: None, signed: None, scryfall_id: None, split, for_ops: vec![] },
        };
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &to_foil("s1", Some(1))).await.unwrap();
        tx.commit().await.unwrap();
        let dates = |pool: SqlitePool| async move {
            sqlx::query_as::<_, (String, i64, String)>("SELECT finish, qty, created_at FROM collection_items ORDER BY finish").fetch_all(&pool).await.unwrap()
        };
        assert_eq!(
            dates(pool.clone()).await,
            vec![("foil".into(), 1, "2026-10-18T20:00:00Z".into()), ("nonfoil".into(), 2, "2026-10-18T20:00:00Z".into())]
        );
        // The rest of the row merges into the foil row: the older date stays.
        sqlx::query("UPDATE collection_items SET created_at = '2026-11-15T00:00:00Z' WHERE finish = 'foil'").execute(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &to_foil("s2", None)).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(dates(pool.clone()).await, vec![("foil".into(), 3, "2026-10-18T20:00:00Z".into())]);
    }

    #[tokio::test]
    async fn split_moves_some_copies_and_never_more_than_are_there() {
        let pool = crate::db::test_pool().await;
        let owner = user(&pool).await;
        for id in ["ltr", "ltr-x"] {
            sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, updated_at) VALUES (?,'doom','Card','ltr','Set','1','en','now')")
                .bind(id)
                .execute(&pool)
                .await
                .unwrap();
        }
        let mut tx = pool.begin().await.unwrap();
        let add = Op {
            op_id: "a".into(),
            device_id: None,
            op: OpKind::Add {
                scryfall_id: "ltr".into(),
                qty: 3,
                copy: CopyKind { condition: nm(), finish: nonfoil(), lang: en(), ..Default::default() },
                container_id: None,
                purchase_price: Some(4.0),
                purchase_currency: Some("EUR".into()),
            },
        };
        apply_op(&mut tx, &owner, &add).await.unwrap();
        tx.commit().await.unwrap();
        let id: String = sqlx::query_scalar("SELECT id FROM collection_items").fetch_one(&pool).await.unwrap();
        let split = |op_id: &str, n| Op {
            op_id: op_id.into(),
            device_id: None,
            op: OpKind::Update {
                item_id: id.clone(),
                condition: None,
                finish: None,
                lang: None,
                container_id: None,
                purchase_price: None,
                note: None,
                proxy: None,
                altered: None,
                signed: None,
                scryfall_id: Some("ltr-x".into()),
                split: Some(n),
                for_ops: vec![],
            },
        };
        async fn rows(pool: &SqlitePool) -> Vec<(String, i64, Option<f64>, Option<String>)> {
            sqlx::query_as("SELECT scryfall_id, qty, purchase_price, purchase_currency FROM collection_items ORDER BY scryfall_id")
                .fetch_all(pool)
                .await
                .unwrap()
        }

        // A twin with a price but no currency keeps both as they were after a merge.
        sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, purchase_price, created_at, updated_at) VALUES ('t','u1','ltr-x',1,'NM','nonfoil','en',0,0,0,0,5.0,'now','now')")
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &split("t1", 1)).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(rows(&pool).await, vec![("ltr".into(), 2, Some(4.0), Some("EUR".into())), ("ltr-x".into(), 2, Some(5.0), None)]);
        sqlx::query("DELETE FROM collection_items WHERE id = 't'").execute(&pool).await.unwrap();
        sqlx::query("UPDATE collection_items SET qty = 3").execute(&pool).await.unwrap();

        // One copy moves, with its price, currency and note.
        sqlx::query("UPDATE collection_items SET note = 'signed by a friend'").execute(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &split("b", 1)).await.unwrap();
        tx.commit().await.unwrap();
        let eur = Some("EUR".to_string());
        assert_eq!(rows(&pool).await, vec![("ltr".into(), 2, Some(4.0), eur.clone()), ("ltr-x".into(), 1, Some(4.0), eur.clone())]);
        let notes: Vec<Option<String>> = sqlx::query_scalar("SELECT note FROM collection_items ORDER BY scryfall_id").fetch_all(&pool).await.unwrap();
        assert_eq!(notes, vec![Some("signed by a friend".into()); 2]);

        // The rest go as a whole row (merging), then a split of a row that's gone adds nothing.
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &split("c", 5)).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(rows(&pool).await, vec![("ltr-x".into(), 3, Some(4.0), eur.clone())]);
        sqlx::query("DELETE FROM collection_items").execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM item_aliases").execute(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        apply_op(&mut tx, &owner, &split("d", 1)).await.unwrap();
        tx.commit().await.unwrap();
        assert!(rows(&pool).await.is_empty());
    }

    #[tokio::test]
    async fn a_copy_can_be_marked_signed_or_altered_and_given_a_language() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        // Ops as a client sends them, through the same check.
        async fn send(pool: &SqlitePool, op: serde_json::Value) {
            let op: Op = serde_json::from_value(op).unwrap();
            assert!(check_client_op(&op).unwrap().is_none());
            let mut tx = pool.begin().await.unwrap();
            apply_op(&mut tx, "u1", &op).await.unwrap();
            tx.commit().await.unwrap();
        }
        // (copies, language, signed, altered)
        async fn rows(pool: &SqlitePool) -> Vec<(i64, String, bool, bool)> {
            sqlx::query_as("SELECT qty, lang, signed, altered FROM collection_items ORDER BY signed, altered, lang").fetch_all(pool).await.unwrap()
        }
        send(&pool, serde_json::json!({"op_id": "a", "kind": "add", "scryfall_id": "p1", "qty": 3})).await;
        let id: String = sqlx::query_scalar("SELECT id FROM collection_items").fetch_one(&pool).await.unwrap();

        // One of the three is signed: it splits off into a row of its own.
        send(&pool, serde_json::json!({"op_id": "b", "kind": "update", "item_id": id, "signed": true, "split": 1})).await;
        assert_eq!(rows(&pool).await, vec![(2, "en".to_string(), false, false), (1, "en".to_string(), true, false)]);
        // A second signed copy joins the first, rather than making a third row.
        send(&pool, serde_json::json!({"op_id": "c", "kind": "update", "item_id": id, "signed": true, "split": 1})).await;
        assert_eq!(rows(&pool).await, vec![(1, "en".to_string(), false, false), (2, "en".to_string(), true, false)]);

        // The last plain copy is altered and Japanese: the row changes in place, keeping its id.
        send(&pool, serde_json::json!({"op_id": "d", "kind": "update", "item_id": id, "altered": true, "lang": "ja"})).await;
        assert_eq!(rows(&pool).await, vec![(1, "ja".to_string(), false, true), (2, "en".to_string(), true, false)]);
        let altered: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE altered = 1").fetch_one(&pool).await.unwrap();
        assert_eq!(altered, id);
        // A mark can be taken off again.
        send(&pool, serde_json::json!({"op_id": "e", "kind": "update", "item_id": id, "altered": false})).await;
        assert_eq!(rows(&pool).await, vec![(1, "ja".to_string(), false, false), (2, "en".to_string(), true, false)]);

        // An op that says nothing about the marks (a regrade, a move) leaves them as they are.
        let signed: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE signed = 1").fetch_one(&pool).await.unwrap();
        send(&pool, serde_json::json!({"op_id": "f", "kind": "update", "item_id": signed, "condition": "LP"})).await;
        let kept: (bool, bool, String) = sqlx::query_as("SELECT signed, altered, condition FROM collection_items WHERE id = ?").bind(&signed).fetch_one(&pool).await.unwrap();
        assert_eq!(kept, (true, false, "LP".to_string()));

        // Marking the other row the same makes the two rows one. The row that went leaves an
        // alias, so a change another device still has queued for it lands on the row that stayed.
        send(&pool, serde_json::json!({"op_id": "g", "kind": "update", "item_id": id, "signed": true, "lang": "en", "condition": "LP"})).await;
        assert_eq!(rows(&pool).await, vec![(3, "en".to_string(), true, false)]);
        let stayed: String = sqlx::query_scalar("SELECT new_id FROM item_aliases WHERE old_id = ? AND owner_id = 'u1'").bind(&id).fetch_one(&pool).await.unwrap();
        assert_eq!(stayed, signed);
        send(&pool, serde_json::json!({"op_id": "h", "kind": "adjust", "item_id": id, "delta": -1})).await;
        assert_eq!(rows(&pool).await, vec![(2, "en".to_string(), true, false)]);
    }

    #[tokio::test]
    async fn recent_adds_resolve_moves_exclude_undone_and_imports_and_isolate_owners() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query("INSERT INTO users (id, email, display_name, created_at) VALUES ('u2','b@b.c','B','now')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES
               ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\",\"foil\"]','now'),
               ('p2','o2','Sol Ring','cmd','Commander','200','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO price_latest (scryfall_id, date, usd, usd_foil) VALUES ('p1','2026-12-14',1.5,3.5)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u2','box','Other Box','now')")
            .execute(&pool)
            .await
            .unwrap();

        // Pre-existing older copy in None (added directly, not via recent scan) and one imported op that must stay out.
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-p1','u1','p1',1,'NM','nonfoil','en',0,0,0,0,NULL,'2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        async fn record(pool: &SqlitePool, owner: &str, op_id: &str, payload: serde_json::Value, at: &str) {
            let mut tx = pool.begin().await.unwrap();
            let op = Op { op_id: op_id.into(), device_id: None, op: serde_json::from_value(payload).unwrap() };
            apply_op(&mut tx, owner, &op).await.unwrap();
            tx.commit().await.unwrap();
            sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = ? AND op_id = ?")
                .bind(at)
                .bind(owner)
                .bind(op_id)
                .execute(pool)
                .await
                .unwrap();
        }

        // 1. Bulk import add must be ignored by recent_adds_for even though it lives in collection_items.
        record(&pool, "u1", "import:t1:0", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":1,"container_id":"b1"}), "2026-12-14T10:00:00Z").await;

        // So must the proxies a recorded print batch adds (print/batch.rs), one op per card.
        record(&pool, "u1", "printbatch:pb1:0", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":4,"proxy":true,"container_id":"b1"}), "2026-12-14T10:05:30Z").await;

        // 2. Scan p1 (2 copies) into None (merges into 'old-p1' -> qty 3), then undo 1 copy -> qty 2 (1 older, 1 scanned).
        record(&pool, "u1", "scan-1", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":2,"container_id":null}), "2026-12-14T10:01:00Z").await;
        record(&pool, "u1", "undo-1", serde_json::json!({"kind":"adjust","item_id":"old-p1","delta":-1}), "2026-12-14T10:02:00Z").await;

        // 3. Move that 1 remaining scanned copy None -> Box A (split: 1), leaving older copy in None; then move it Box A -> Box B (whole row).
        record(&pool, "u1", "move-a", serde_json::json!({"kind":"update","item_id":"old-p1","container_id":"b1","split":1}), "2026-12-14T10:03:00Z").await;
        let box_a_p1: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE owner_id='u1' AND scryfall_id='p1' AND container_id='b1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        record(&pool, "u1", "move-b", serde_json::json!({"kind":"update","item_id":box_a_p1,"container_id":"b2"}), "2026-12-14T10:04:00Z").await;

        // 4. Scan a second p2 directly into None (still there, newest).
        record(&pool, "u1", "scan-2", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":1,"container_id":null}), "2026-12-14T10:05:00Z").await;

        // 5. Other account scans into b3 — must never appear for u1.
        record(&pool, "u2", "u2-scan", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b3"}), "2026-12-14T10:06:00Z").await;

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent.len(), 2);

        // Newest first: scan-2 (Sol Ring in None), then scan-1 (1 copy of Arcane Signet resolved to Box B).
        assert_eq!(recent[0].op_id, "scan-2");
        assert_eq!(recent[0].name.as_deref(), Some("Sol Ring"));
        assert_eq!(recent[0].qty, 1);
        assert_eq!(recent[0].container_id, None);

        assert_eq!(recent[1].op_id, "scan-1");
        assert_eq!(recent[1].name.as_deref(), Some("Arcane Signet"));
        assert_eq!(recent[1].qty, 1);
        assert_eq!(recent[1].container_id.as_deref(), Some("b2"));
        assert_eq!(recent[1].container_name.as_deref(), Some("Box B"));
        assert_eq!(recent[1].unit_price_usd, Some(1.5));
    }

    #[tokio::test]
    async fn recent_adds_skip_older_copies_after_partial_split_and_remove() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('b1','u1','box','Box A','now')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-p1','u1','p1',2,'NM','nonfoil','en',0,0,0,0,NULL,'2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let mut tx = pool.begin().await.unwrap();
        let add = Op { op_id: "scan-1".into(), device_id: None, op: serde_json::from_value(serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":null})).unwrap() };
        apply_op(&mut tx, "u1", &add).await.unwrap();
        let mv = Op { op_id: "move-1".into(), device_id: None, op: serde_json::from_value(serde_json::json!({"kind":"update","item_id":"old-p1","container_id":"b1","split":1})).unwrap() };
        apply_op(&mut tx, "u1", &mv).await.unwrap();
        tx.commit().await.unwrap();

        let b1_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        let rm = Op { op_id: "rm-1".into(), device_id: None, op: OpKind::Remove { item_id: b1_id } };
        apply_op(&mut tx, "u1", &rm).await.unwrap();
        tx.commit().await.unwrap();

        // Both the moved copy and the removed copy are gone; the 2 pre-existing copies in None must not appear as recent scans.
        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert!(recent.is_empty());
    }

    #[tokio::test]
    async fn recent_adds_consume_destination_removals_before_preexisting_destination_copies() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now')")
            .execute(&pool)
            .await
            .unwrap();
        // 1 older imported copy already in Box B.
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-b','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b2','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let apply = |op_id: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id, device_id: None, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
            }
        };

        // Case 1: Scan 1 into Box A, move A -> B, subtract 1 from B -> older copy in B stays, recent must be empty.
        apply("scan-a", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let a_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("move-ab", serde_json::json!({"kind":"update","item_id":a_id,"container_id":"b2"})).await;
        apply("sub-b", serde_json::json!({"kind":"adjust","item_id":"old-b","delta":-1})).await;

        assert!(recent_adds_for(&pool, "u1", 50).await.unwrap().is_empty());

        // Case 2: Scan 2 into Box A, move both A -> B, then split 1 from B -> C -> 1 in C and 1 in B, leaving old-b untouched.
        apply("scan-a2", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":2,"container_id":"b1"})).await;
        let a2_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("move-ab2", serde_json::json!({"kind":"update","item_id":a2_id,"container_id":"b2"})).await;
        apply("split-bc", serde_json::json!({"kind":"update","item_id":"old-b","container_id":"b3","split":1})).await;

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let mut by_box: Vec<(Option<String>, i64)> = recent.into_iter().map(|r| (r.container_id, r.qty)).collect();
        by_box.sort_by(|x, y| x.0.cmp(&y.0));
        assert_eq!(by_box, vec![(Some("b2".into()), 1), (Some("b3".into()), 1)]);

        // Case 3: Scan 1 into Box A, Remove it, then import 1 into Box A -> must not resurrect removed copy.
        apply("scan-rm", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let rm_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("rm-a", serde_json::json!({"kind":"remove","item_id":rm_id})).await;
        apply("import:t1:0", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;

        let recent_after_rm = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert!(recent_after_rm.iter().all(|r| r.add_op_id != "scan-rm"), "removed scan resurrected: {recent_after_rm:?}");

        // Case 4: Unrelated pre-existing move X -> C plus a scan in A that was later Removed must not claim X's copy in C.
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('b4','u1','box','Box D','now')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-d','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b4','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();
        apply("move-db", serde_json::json!({"kind":"update","item_id":"old-d","container_id":"b2"})).await;
        apply("scan-a3", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let a3_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("rm-a3", serde_json::json!({"kind":"remove","item_id":a3_id})).await;
        let recent_after_unrelated = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert!(recent_after_unrelated.iter().all(|r| r.add_op_id != "scan-a3"));
    }

    #[tokio::test]
    async fn recent_adds_preserve_scan_identity_across_moves_of_identical_copies() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now')")
            .execute(&pool)
            .await
            .unwrap();

        let apply = |op_id: &str, at: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let at = at.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id: op_id.clone(), device_id: None, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
                sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = 'u1' AND op_id = ?")
                    .bind(&at)
                    .bind(&op_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };

        // Scan two identical copies into Box A in separate sessions.
        apply("scan-old", "2026-12-14T10:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        apply("scan-new", "2026-12-14T11:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let a_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();

        // Move the OLDER session's copy A -> B with explicit `for_ops` provenance, then B -> C.
        apply(
            "mv-old-ab",
            "2026-12-14T12:00:00Z",
            serde_json::json!({"kind":"update","item_id":a_id,"container_id":"b2","split":1,"for_ops":[{"op_id":"scan-old","qty":1}]}),
        )
        .await;
        let b_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b2'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-old-bc",
            "2026-12-14T12:05:00Z",
            serde_json::json!({"kind":"update","item_id":b_id,"container_id":"b3","split":1,"for_ops":[{"op_id":"scan-old","qty":1}]}),
        )
        .await;

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!((recent[0].add_op_id.as_str(), recent[0].container_id.as_deref()), ("scan-new", Some("b1")));
        assert_eq!((recent[1].add_op_id.as_str(), recent[1].container_id.as_deref()), ("scan-old", Some("b3")));
    }

    #[tokio::test]
    async fn legacy_ops_without_effect_suppress_ambiguous_fallback_after_remove() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('live-b','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b2','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // Simulate legacy applied_ops written without `_effect` metadata, plus a later imported replacement in Box A.
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('live-a-import','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b1','2026-12-14T10:05:00Z','2026-12-14T10:05:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (idx, (op_id, kind, payload)) in [
            ("scan-1", "add", r#"{"kind":"add","scryfall_id":"p1","qty":1,"condition":"NM","finish":"nonfoil","lang":"en","altered":false,"signed":false,"misprint":false,"proxy":false,"container_id":"b1","purchase_price":null,"purchase_currency":null}"#),
            ("rm-legacy", "remove", r#"{"kind":"remove","item_id":"deleted-row"}"#),
            ("mv-legacy", "update", r#"{"kind":"update","item_id":"live-b","condition":null,"finish":null,"lang":null,"container_id":"b2","purchase_price":null,"note":null,"proxy":null,"altered":null,"signed":null,"scryfall_id":null,"split":null}"#),
            ("import:after:0", "add", r#"{"kind":"add","scryfall_id":"p1","qty":1,"condition":"NM","finish":"nonfoil","lang":"en","altered":false,"signed":false,"misprint":false,"proxy":false,"container_id":"b1","purchase_price":null,"purchase_currency":null}"#),
        ]
        .into_iter()
        .enumerate()
        {
            sqlx::query("INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES (?, 'u1', ?, ?, ?)")
                .bind(op_id)
                .bind(kind)
                .bind(payload)
                .bind(format!("2026-12-14T10:0{idx}:00Z"))
                .execute(&pool)
                .await
                .unwrap();
        }

        // Because a legacy remove without `_effect` occurred, replay stops before reaching `scan-1` so
        // neither the unrelated live row in Box B nor the imported replacement in Box A is resurrected.
        assert!(recent_adds_for(&pool, "u1", 50).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn recent_adds_compose_untargeted_and_for_ops_moves_with_unique_row_ids_and_bulk_mutations() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\",\"foil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now'),('d1','u1','deck','Deck Box','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // Pre-existing older copy in Box B.
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-b','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b2','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let apply = |op_id: &str, device_id: Option<&str>, at: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let device_id = device_id.map(str::to_string);
            let at = at.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id: op_id.clone(), device_id, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
                sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = 'u1' AND op_id = ?")
                    .bind(&at)
                    .bind(&op_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };

        // 1. Mixed ordinary (Collection) + targeted (RecentScans) moves with an older twin in B, plus
        //    an unrelated `scan-b` that stayed in B: `scan-a` moves A->B (untargeted), then `scan-a` moves
        //    B->C (targeted), leaving `scan-b` and `old-b` in B.
        apply("scan-a", None, "2026-12-14T10:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        apply("scan-b", None, "2026-12-14T10:01:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b2"})).await;
        let a_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("mv-coll-ab", None, "2026-12-14T10:02:00Z", serde_json::json!({"kind":"update","item_id":a_id,"container_id":"b2"})).await;
        let b_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b2'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-recent-bc",
            None,
            "2026-12-14T10:03:00Z",
            serde_json::json!({"kind":"update","item_id":b_id,"container_id":"b3","split":1,"for_ops":[{"op_id":"scan-a","qty":1}]}),
        )
        .await;
        // Deck-box fulfillment whole-row move C -> Deck Box must keep `scan-a` visible inside `d1`.
        let c_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b3'").fetch_one(&pool).await.unwrap();
        apply("deckbox:d1:0", Some("deck-box"), "2026-12-14T10:04:00Z", serde_json::json!({"kind":"update","item_id":c_id,"container_id":"d1"})).await;
        // Mythic attribute update changing finish of `scan-b`'s row in B? Test same-folder attribute split separately below!

        // 2. Same-folder attribute split (2 nonfoils scanned into Box A, 1 changed to foil in Box A) yields distinct `op_id`s.
        apply("scan-two", None, "2026-12-14T11:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":2,"container_id":"b1"})).await;
        let two_id: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("mythic:m1:finish:1:0", Some("mythic-import"), "2026-12-14T11:01:00Z", serde_json::json!({"kind":"update","item_id":two_id,"finish":"foil","split":1})).await;

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let split_rows: Vec<_> = recent.iter().filter(|r| r.add_op_id == "scan-two").collect();
        assert_eq!(split_rows.len(), 2);
        assert_ne!(split_rows[0].op_id, split_rows[1].op_id, "same-folder splits must have distinct row selection IDs");

        let a_row = recent.iter().find(|r| r.add_op_id == "scan-a").expect("scan-a kept across collection + deckbox move");
        assert_eq!(a_row.container_id.as_deref(), Some("d1"));
        let b_row = recent.iter().find(|r| r.add_op_id == "scan-b").expect("scan-b stays in Box B");
        assert_eq!(b_row.container_id.as_deref(), Some("b2"));
    }

    #[tokio::test]
    async fn recent_adds_preserve_scan_across_multi_hop_ordinary_moves_past_twins_and_partial_deck_box() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO cards (oracle_id, name, layout, color_identity, colors, cmc, updated_at) VALUES ('o1','Arcane Signet','normal','','',2,'now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, released_at, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','2026-01-01','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now'),('b4','u1','box','Box D','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // Pre-existing older twin in Box C.
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-c','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b3','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let apply = |op_id: &str, at: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let at = at.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id: op_id.clone(), device_id: None, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
                sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = 'u1' AND op_id = ?")
                    .bind(&at)
                    .bind(&op_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };

        // Finding B: Multi-hop ordinary moves A -> B -> C (with old-c already in C), then targeted C -> D.
        apply("scan-x", "2026-12-14T10:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let id_a: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b1'").fetch_one(&pool).await.unwrap();
        apply("mv-ab", "2026-12-14T10:01:00Z", serde_json::json!({"kind":"update","item_id":id_a,"container_id":"b2"})).await;
        let id_b: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE container_id = 'b2'").fetch_one(&pool).await.unwrap();
        apply("mv-bc", "2026-12-14T10:02:00Z", serde_json::json!({"kind":"update","item_id":id_b,"container_id":"b3"})).await;
        apply(
            "mv-cd-targeted",
            "2026-12-14T10:03:00Z",
            serde_json::json!({"kind":"update","item_id":"old-c","container_id":"b4","split":1,"for_ops":[{"op_id":"scan-x","qty":1}]}),
        )
        .await;

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!((recent[0].add_op_id.as_str(), recent[0].container_id.as_deref()), ("scan-x", Some("b4")));

        // Finding E-1: Partial deck-box move keeps both copies (one staying in Box A, one moving into Deck).
        sqlx::query("INSERT INTO cards (oracle_id, name, layout, color_identity, colors, cmc, default_printing, updated_at) VALUES ('o2','Sol Ring','normal','','',1,'p2','now')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, released_at, digital, set_type, updated_at) VALUES ('p2','o2','Sol Ring','eoc','Edge','200','en','[\"nonfoil\"]','2026-01-01',0,'commander','now')")
            .execute(&pool)
            .await
            .unwrap();
        apply("scan-pair", "2026-12-14T11:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":2,"container_id":"b1"})).await;
        let deck_id = crate::decks::create_deck_with_cards(
            &pool,
            "u1",
            "My Deck",
            None,
            vec![crate::decks::DeckCard { oracle_id: "o2".into(), name: "Sol Ring".into(), qty: 1, board: crate::decks::Board::Main }],
        )
        .await
        .unwrap();
        let deck_preview = deck_box::add_deck(&pool, "u1", &deck_id, deck_box::SamePrinting::Move, false).await.unwrap();
        assert_eq!(deck_preview.outcome.moved, 1);
        let deck_box_id = deck_preview.box_id.expect("deck box created");
        // Put the deck box move chronologically after scan-pair.
        sqlx::query("UPDATE applied_ops SET applied_at = '2026-12-14T11:02:00Z' WHERE owner_id = 'u1' AND op_id LIKE 'deckbox:%'")
            .execute(&pool)
            .await
            .unwrap();

        let recent_after_deck = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let pair_rows: Vec<_> = recent_after_deck.iter().filter(|r| r.add_op_id == "scan-pair").collect();
        assert_eq!(pair_rows.len(), 2, "partial deck-box move must preserve both copies: {pair_rows:?}");
        assert_ne!(pair_rows[0].op_id, pair_rows[1].op_id);
        let mut pair_containers: Vec<Option<&str>> = pair_rows.iter().map(|r| r.container_id.as_deref()).collect();
        pair_containers.sort();
        let mut expected = vec![Some("b1"), Some(deck_box_id.as_str())];
        expected.sort();
        assert_eq!(pair_containers, expected);
    }

    #[tokio::test]
    async fn recent_adds_cut_off_before_ambiguous_legacy_whole_row_moves_and_page_past_bulk_imports() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now'),('b4','u1','box','Box D','now')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // Finding D: two scans in A then B followed by two legacy whole-row moves B->D and A->C without `_effect`.
        for (id, box_id) in [("live-c", "b3"), ("live-d", "b4")] {
            sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at) VALUES (?,'u1','p1',1,'NM','nonfoil','en',0,0,0,0,?,'now','now')")
                .bind(id)
                .bind(box_id)
                .execute(&pool)
                .await
                .unwrap();
        }
        for (idx, (op_id, kind, payload)) in [
            ("scan-a", "add", r#"{"kind":"add","scryfall_id":"p1","qty":1,"condition":"NM","finish":"nonfoil","lang":"en","altered":false,"signed":false,"misprint":false,"proxy":false,"container_id":"b1","purchase_price":null,"purchase_currency":null}"#),
            ("scan-b", "add", r#"{"kind":"add","scryfall_id":"p1","qty":1,"condition":"NM","finish":"nonfoil","lang":"en","altered":false,"signed":false,"misprint":false,"proxy":false,"container_id":"b2","purchase_price":null,"purchase_currency":null}"#),
            ("mv-b-d", "update", r#"{"kind":"update","item_id":"live-d","condition":null,"finish":null,"lang":null,"container_id":"b4","purchase_price":null,"note":null,"proxy":null,"altered":null,"signed":null,"scryfall_id":null,"split":null}"#),
            ("mv-a-c", "update", r#"{"kind":"update","item_id":"live-c","condition":null,"finish":null,"lang":null,"container_id":"b3","purchase_price":null,"note":null,"proxy":null,"altered":null,"signed":null,"scryfall_id":null,"split":null}"#),
        ]
        .into_iter()
        .enumerate()
        {
            sqlx::query("INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES (?, 'u1', ?, ?, ?)")
                .bind(op_id)
                .bind(kind)
                .bind(payload)
                .bind(format!("2026-12-14T10:0{idx}:00Z"))
                .execute(&pool)
                .await
                .unwrap();
        }
        assert!(recent_adds_for(&pool, "u1", 50).await.unwrap().is_empty());

        // Clear legacy ops, then test Finding E-2: 1 scan followed by 60 bulk imports sharing timestamps across small pages.
        sqlx::query("DELETE FROM applied_ops WHERE owner_id = 'u1'").execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM collection_items WHERE owner_id = 'u1'").execute(&pool).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        let scan = Op {
            op_id: "scan-under-imports".into(),
            device_id: None,
            op: serde_json::from_value(serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).unwrap(),
        };
        apply_op(&mut tx, "u1", &scan).await.unwrap();
        tx.commit().await.unwrap();
        sqlx::query("UPDATE applied_ops SET applied_at = '2026-12-14T12:00:00Z' WHERE owner_id = 'u1' AND op_id = 'scan-under-imports'")
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin().await.unwrap();
        for i in 0..60 {
            let imp = Op {
                op_id: format!("import:big:{i}"),
                device_id: Some("import".into()),
                op: serde_json::from_value(serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b2"})).unwrap(),
            };
            apply_op(&mut tx, "u1", &imp).await.unwrap();
        }
        tx.commit().await.unwrap();
        // Force identical timestamps on a batch of imports to exercise `(applied_at, rowid)` keyset paging.
        sqlx::query("UPDATE applied_ops SET applied_at = '2026-12-14T12:01:00Z' WHERE owner_id = 'u1' AND op_id LIKE 'import:big:%'")
            .execute(&pool)
            .await
            .unwrap();

        let paged = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(paged.len(), 1);
        assert_eq!((paged[0].add_op_id.as_str(), paged[0].container_id.as_deref()), ("scan-under-imports", Some("b1")));
    }

    #[tokio::test]
    async fn recent_adds_deplete_reused_sources_and_budget_carries() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now'),
                    ('p2','o2','Sol Ring','eoc','Edge','200','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let apply = |op_id: &str, at: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let at = at.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id: op_id.clone(), device_id: None, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
                sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = 'u1' AND op_id = ?")
                    .bind(&at)
                    .bind(&op_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };

        // Case 1: Finding B exact repro (whole-row reuse of Box A before targeted B -> C).
        apply("scan-x", "2026-12-14T10:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let id_a1: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b1'").fetch_one(&pool).await.unwrap();
        apply("mv-x-ab", "2026-12-14T10:01:00Z", serde_json::json!({"kind":"update","item_id":id_a1,"container_id":"b2"})).await;
        apply("scan-y", "2026-12-14T10:02:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let id_a2: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b1'").fetch_one(&pool).await.unwrap();
        apply("mv-y-ab", "2026-12-14T10:03:00Z", serde_json::json!({"kind":"update","item_id":id_a2,"container_id":"b2"})).await;
        let id_b: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b2'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-x-bc",
            "2026-12-14T10:04:00Z",
            serde_json::json!({"kind":"update","item_id":id_b,"container_id":"b3","split":1,"for_ops":[{"op_id":"scan-x","qty":1}]}),
        )
        .await;

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!((recent[0].add_op_id.as_str(), recent[0].container_id.as_deref()), ("scan-y", Some("b2")));
        assert_eq!((recent[1].add_op_id.as_str(), recent[1].container_id.as_deref()), ("scan-x", Some("b3")));

        // Case 2: Multi-copy carry budget prevents second A->B move from claiming both copies of X and dropping Y.
        apply("scan-x2", "2026-12-14T11:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":2,"container_id":"b1"})).await;
        let p2_a: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p2' AND container_id='b1'").fetch_one(&pool).await.unwrap();
        apply("mv-x2-1", "2026-12-14T11:01:00Z", serde_json::json!({"kind":"update","item_id":p2_a,"container_id":"b2","split":1})).await;
        apply("scan-y2", "2026-12-14T11:02:00Z", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":1,"container_id":"b1"})).await;
        apply("mv-rest-ab", "2026-12-14T11:03:00Z", serde_json::json!({"kind":"update","item_id":p2_a,"container_id":"b2"})).await;
        let p2_b: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p2' AND container_id='b2'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-x2-bc",
            "2026-12-14T11:04:00Z",
            serde_json::json!({"kind":"update","item_id":p2_b,"container_id":"b3","split":2,"for_ops":[{"op_id":"scan-x2","qty":2}]}),
        )
        .await;

        let recent2 = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let x2 = recent2.iter().find(|r| r.add_op_id == "scan-x2").expect("scan-x2 present");
        let y2 = recent2.iter().find(|r| r.add_op_id == "scan-y2").expect("scan-y2 present");
        assert_eq!((x2.qty, x2.container_id.as_deref()), (2, Some("b3")));
        assert_eq!((y2.qty, y2.container_id.as_deref()), (1, Some("b2")));

        // Case 3: Older twin stays in A while partial splits move X and Y A -> B, then target X B -> C.
        sqlx::query("DELETE FROM applied_ops WHERE owner_id = 'u1'").execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM collection_items WHERE owner_id = 'u1'").execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-a','u1','p1',1,'NM','nonfoil','en',0,0,0,0,'b1','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();
        apply("scan-x3", "2026-12-14T12:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        apply("mv-x3-ab", "2026-12-14T12:01:00Z", serde_json::json!({"kind":"update","item_id":"old-a","container_id":"b2","split":1})).await;
        apply("scan-y3", "2026-12-14T12:02:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        apply("mv-y3-ab", "2026-12-14T12:03:00Z", serde_json::json!({"kind":"update","item_id":"old-a","container_id":"b2","split":1})).await;
        let b_id3: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b2'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-x3-bc",
            "2026-12-14T12:04:00Z",
            serde_json::json!({"kind":"update","item_id":b_id3,"container_id":"b3","split":1,"for_ops":[{"op_id":"scan-x3","qty":1}]}),
        )
        .await;

        let recent3 = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent3.len(), 2);
        assert_eq!((recent3[0].add_op_id.as_str(), recent3[0].container_id.as_deref()), ("scan-y3", Some("b2")));
        assert_eq!((recent3[1].add_op_id.as_str(), recent3[1].container_id.as_deref()), ("scan-x3", Some("b3")));
    }

    #[tokio::test]
    async fn recent_adds_cut_off_before_legacy_split_moves_without_effect() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (id, box_id) in [("live-a", "b1"), ("live-b", "b2")] {
            sqlx::query("INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at) VALUES (?,'u1','p1',1,'NM','nonfoil','en',0,0,0,0,?,'now','now')")
                .bind(id)
                .bind(box_id)
                .execute(&pool)
                .await
                .unwrap();
        }
        // Legacy split:1 whole-row move without `_effect` whose live item sits in `b2` (`boxCheck.ts` shape),
        // sandwiched between an older scan and a newer modern scan in `b1`.
        for (idx, (op_id, kind, payload)) in [
            ("scan-before", "add", r#"{"kind":"add","scryfall_id":"p1","qty":1,"condition":"NM","finish":"nonfoil","lang":"en","altered":false,"signed":false,"misprint":false,"proxy":false,"container_id":"b1","purchase_price":null,"purchase_currency":null}"#),
            ("mv-legacy-split1", "update", r#"{"kind":"update","item_id":"live-b","condition":null,"finish":null,"lang":null,"container_id":"b2","purchase_price":null,"note":null,"proxy":null,"altered":null,"signed":null,"scryfall_id":null,"split":1}"#),
            ("scan-after", "add", r#"{"kind":"add","scryfall_id":"p1","qty":1,"condition":"NM","finish":"nonfoil","lang":"en","altered":false,"signed":false,"misprint":false,"proxy":false,"container_id":"b1","purchase_price":null,"purchase_currency":null}"#),
        ]
        .into_iter()
        .enumerate()
        {
            sqlx::query("INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES (?, 'u1', ?, ?, ?)")
                .bind(op_id)
                .bind(kind)
                .bind(payload)
                .bind(format!("2026-12-14T10:0{idx}:00Z"))
                .execute(&pool)
                .await
                .unwrap();
        }

        let recent = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!((recent[0].add_op_id.as_str(), recent[0].container_id.as_deref()), ("scan-after", Some("b1")));
    }

    #[tokio::test]
    async fn recent_adds_align_for_ops_and_prewindow_carries_with_modern_note_edits() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now'),
                    ('p2','o2','Sol Ring','eoc','Edge','200','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now'),('b3','u1','box','Box C','now'),('b4','u1','box','Box D','now')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let apply = |op_id: &str, at: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let at = at.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id: op_id.clone(), device_id: None, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
                sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = 'u1' AND op_id = ?")
                    .bind(&at)
                    .bind(&op_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };

        // Finding 2a: scan old & new into A -> move both to B with `for_ops=[new,old]` -> untargeted split B->C -> targeted `new` C->D.
        apply("scan-old", "2026-12-14T10:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        apply("scan-new", "2026-12-14T10:01:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let id_a: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b1'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-both-ab",
            "2026-12-14T10:02:00Z",
            serde_json::json!({"kind":"update","item_id":id_a,"container_id":"b2","for_ops":[{"op_id":"scan-new","qty":1},{"op_id":"scan-old","qty":1}]}),
        )
        .await;
        let id_b: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b2'").fetch_one(&pool).await.unwrap();
        // Modern metadata-only note edit writes `_effect` with `qty: 0` and must not halt replay.
        apply("edit-note", "2026-12-14T10:02:30Z", serde_json::json!({"kind":"update","item_id":id_b,"note":"signed copy"})).await;
        apply("mv-one-bc", "2026-12-14T10:03:00Z", serde_json::json!({"kind":"update","item_id":id_b,"container_id":"b3","split":1})).await;
        let id_c: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b3'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-new-cd",
            "2026-12-14T10:04:00Z",
            serde_json::json!({"kind":"update","item_id":id_c,"container_id":"b4","split":1,"for_ops":[{"op_id":"scan-new","qty":1}]}),
        )
        .await;

        let recent1 = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let new_row = recent1.iter().find(|r| r.add_op_id == "scan-new").expect("scan-new preserved in D");
        let old_row = recent1.iter().find(|r| r.add_op_id == "scan-old").expect("scan-old preserved in B");
        assert_eq!(new_row.container_id.as_deref(), Some("b4"));
        assert_eq!(old_row.container_id.as_deref(), Some("b2"));

        // Finding 2b: pre-window twin moved B->A sits above X on A's stack, absorbs Adjust(-1), and lets survivor X move A->C->D.
        sqlx::query(
            "INSERT INTO collection_items (id, owner_id, scryfall_id, qty, condition, finish, lang, altered, signed, misprint, proxy, container_id, created_at, updated_at)
             VALUES ('old-p2-b','u1','p2',1,'NM','nonfoil','en',0,0,0,0,'b2','2026-11-01T00:00:00Z','2026-11-01T00:00:00Z')",
        )
        .execute(&pool)
        .await
        .unwrap();
        apply("scan-x2", "2026-12-14T11:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":1,"container_id":"b1"})).await;
        apply("mv-prewin-ba", "2026-12-14T11:01:00Z", serde_json::json!({"kind":"update","item_id":"old-p2-b","container_id":"b1"})).await;
        let id_p2_a: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p2' AND container_id='b1'").fetch_one(&pool).await.unwrap();
        apply("adj-p2-a", "2026-12-14T11:02:00Z", serde_json::json!({"kind":"adjust","item_id":id_p2_a,"delta":-1})).await;
        apply("mv-p2-ac", "2026-12-14T11:03:00Z", serde_json::json!({"kind":"update","item_id":id_p2_a,"container_id":"b3"})).await;
        let id_p2_c: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p2' AND container_id='b3'").fetch_one(&pool).await.unwrap();
        apply(
            "mv-p2-cd",
            "2026-12-14T11:04:00Z",
            serde_json::json!({"kind":"update","item_id":id_p2_c,"container_id":"b4","split":1,"for_ops":[{"op_id":"scan-x2","qty":1}]}),
        )
        .await;

        let recent2 = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let x2_row = recent2.iter().find(|r| r.add_op_id == "scan-x2").expect("scan-x2 survived pre-window move + decrement");
        assert_eq!(x2_row.container_id.as_deref(), Some("b4"));

        // Finding 3: legacy metadata update with serialized `"container_id":null` and no `_effect` acts as a conservative boundary.
        sqlx::query("INSERT INTO applied_ops (op_id, owner_id, kind, payload, applied_at) VALUES ('legacy-note', 'u1', 'update', ?, '2026-12-14T12:00:00Z')")
            .bind(r#"{"kind":"update","item_id":"missing","condition":null,"finish":null,"lang":null,"container_id":null,"purchase_price":null,"note":"edited","proxy":null,"altered":null,"signed":null,"scryfall_id":null,"split":null}"#)
            .execute(&pool)
            .await
            .unwrap();
        apply("scan-after-legacy", "2026-12-14T12:01:00Z", serde_json::json!({"kind":"add","scryfall_id":"p2","qty":1,"container_id":"b1"})).await;

        let recent3 = recent_adds_for(&pool, "u1", 50).await.unwrap();
        assert_eq!(recent3.len(), 1);
        assert_eq!(recent3[0].add_op_id, "scan-after-legacy");

        // Alternate printed/flavor name (`printed_name`) is returned alongside Oracle `name`.
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, printed_name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p-kira','o-driv','Drivnod, Carnage Dominus','Intendant Kira Nerys','sld','Secret Lair','1900','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        apply("scan-kira", "2026-12-14T12:02:00Z", serde_json::json!({"kind":"add","scryfall_id":"p-kira","qty":1,"container_id":"b1"})).await;
        let recent4 = recent_adds_for(&pool, "u1", 50).await.unwrap();
        let kira = recent4.iter().find(|r| r.add_op_id == "scan-kira").expect("kira scan returned");
        assert_eq!(kira.name.as_deref(), Some("Drivnod, Carnage Dominus"));
        assert_eq!(kira.printed_name.as_deref(), Some("Intendant Kira Nerys"));
    }

    #[tokio::test]
    async fn the_collection_says_the_name_printed_on_a_card_when_it_is_another() {
        use crate::testutil::{app, send, user};
        use axum::http::{Method, StatusCode};
        let (app, pool) = app().await;
        let (_, token) = user(&pool, "kira@example.com").await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, printed_name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p-kira','o-driv','Drivnod, Carnage Dominus','Intendant Kira Nerys','sld','Secret Lair','1900','en','[\"nonfoil\"]','now'),
                    ('p-one','o-driv','Drivnod, Carnage Dominus',NULL,'one','Phyrexia','91','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let ops = serde_json::json!([
            {"op_id":"add-kira","kind":"add","scryfall_id":"p-kira","qty":1},
            {"op_id":"add-one","kind":"add","scryfall_id":"p-one","qty":1},
        ]);
        let (status, _) = send(&app, Method::POST, "/api/collection/ops", Some(&token), Some(ops)).await;
        assert_eq!(status, StatusCode::OK);

        let (_, items) = send(&app, Method::GET, "/api/collection", Some(&token), None).await;
        let of = |id: &str| items.as_array().unwrap().iter().find(|i| i["scryfall_id"] == id).unwrap();
        assert_eq!(of("p-kira")["name"], "Drivnod, Carnage Dominus");
        assert_eq!(of("p-kira")["printed_name"], "Intendant Kira Nerys");
        assert!(of("p-one").get("printed_name").is_none());
    }

    #[tokio::test]
    async fn recent_adds_enforce_scan_row_and_byte_budgets_and_use_partial_index() {
        let pool = crate::db::test_pool().await;
        user(&pool).await;
        sqlx::query(
            "INSERT INTO printings (scryfall_id, oracle_id, name, set_code, set_name, collector_number, lang, finishes, updated_at)
             VALUES ('p1','o1','Arcane Signet','eoc','Edge','101','en','[\"nonfoil\"]','now')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO containers (id, owner_id, kind, name, created_at)
             VALUES ('b1','u1','box','Box A','now'),('b2','u1','box','Box B','now')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let plan_rows: Vec<(i64, i64, i64, String)> = sqlx::query_as(
            "EXPLAIN QUERY PLAN
             SELECT op_id, device_id, payload, applied_at
             FROM applied_ops
             WHERE owner_id = 'u1'
               AND kind IN ('add', 'adjust', 'update', 'remove')
             ORDER BY applied_at DESC, rowid DESC
             LIMIT 100",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let plan_text = plan_rows.iter().map(|(_, _, _, detail)| detail.as_str()).collect::<Vec<_>>().join(" | ");
        assert!(plan_text.contains("applied_ops_owner_at"), "expected partial index scan, got: {plan_text}");
        assert!(!plan_text.contains("TEMP B-TREE"), "unexpected temp B-tree sort: {plan_text}");

        let apply = |op_id: &str, at: &str, v: serde_json::Value| {
            let op_id = op_id.to_string();
            let at = at.to_string();
            let pool = pool.clone();
            async move {
                let mut tx = pool.begin().await.unwrap();
                let op = Op { op_id: op_id.clone(), device_id: None, op: serde_json::from_value(v).unwrap() };
                apply_op(&mut tx, "u1", &op).await.unwrap();
                tx.commit().await.unwrap();
                sqlx::query("UPDATE applied_ops SET applied_at = ? WHERE owner_id = 'u1' AND op_id = ?")
                    .bind(&at)
                    .bind(&op_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
        };

        // Row budget: scan-old, 20 zero-effect no-op updates, then scan-new moved b1 -> b2.
        apply("scan-old", "2026-12-14T10:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let id_old: String = sqlx::query_scalar("SELECT id FROM collection_items WHERE scryfall_id='p1' AND container_id='b1'").fetch_one(&pool).await.unwrap();
        for i in 0..20 {
            let at = format!("2026-12-14T10:01:{i:02}Z");
            let payload = if i % 2 == 0 {
                serde_json::json!({"kind":"update","item_id":"missing-row","note":"noop"})
            } else {
                serde_json::json!({"kind":"update","item_id":id_old,"note":format!("n{i}")})
            };
            apply(&format!("noop-row-{i}"), &at, payload).await;
        }
        apply("scan-new", "2026-12-14T10:02:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        apply("mv-new", "2026-12-14T10:03:00Z", serde_json::json!({"kind":"update","item_id":id_old,"container_id":"b2","split":1,"for_ops":[{"op_id":"scan-new","qty":1}]})).await;

        let capped_rows = recent_adds_for_bounded(&pool, "u1", 50, 10, RECENT_MAX_SCAN_BYTES).await.unwrap();
        assert_eq!(capped_rows.len(), 1);
        assert_eq!((capped_rows[0].add_op_id.as_str(), capped_rows[0].container_id.as_deref()), ("scan-new", Some("b2")));

        let within_rows = recent_adds_for_bounded(&pool, "u1", 50, 50, RECENT_MAX_SCAN_BYTES).await.unwrap();
        assert_eq!(within_rows.len(), 2);
        assert_eq!((within_rows[0].add_op_id.as_str(), within_rows[0].container_id.as_deref()), ("scan-new", Some("b2")));
        assert_eq!((within_rows[1].add_op_id.as_str(), within_rows[1].container_id.as_deref()), ("scan-old", Some("b1")));

        // Byte budget: reset ops, seed scan-before-big, 5 900-char no-op note updates, then scan-after-big.
        sqlx::query("DELETE FROM applied_ops WHERE owner_id = 'u1'").execute(&pool).await.unwrap();
        sqlx::query("DELETE FROM collection_items WHERE owner_id = 'u1'").execute(&pool).await.unwrap();
        apply("scan-before-big", "2026-12-14T11:00:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;
        let big_note = "x".repeat(900);
        for i in 0..5 {
            apply(
                &format!("big-noop-{i}"),
                &format!("2026-12-14T11:01:{i:02}Z"),
                serde_json::json!({"kind":"update","item_id":"missing-row","note":big_note}),
            )
            .await;
        }
        apply("scan-after-big", "2026-12-14T11:02:00Z", serde_json::json!({"kind":"add","scryfall_id":"p1","qty":1,"container_id":"b1"})).await;

        let capped_bytes = recent_adds_for_bounded(&pool, "u1", 50, RECENT_MAX_SCAN_OPS, 2_000).await.unwrap();
        assert_eq!(capped_bytes.len(), 1);
        assert_eq!(capped_bytes[0].add_op_id, "scan-after-big");

        let within_bytes = recent_adds_for_bounded(&pool, "u1", 50, RECENT_MAX_SCAN_OPS, 20_000).await.unwrap();
        assert_eq!(within_bytes.len(), 2);
        assert_eq!(within_bytes[0].add_op_id, "scan-after-big");
        assert_eq!(within_bytes[1].add_op_id, "scan-before-big");
    }
}
