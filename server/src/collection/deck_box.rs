//! "Add to my collection" for a deck: make the deck's box hold the deck's list.
//!
//! - **The box** is the container the deck is linked to (`decks.container_id`), or a new one of
//!   kind `deck` named after the deck (with " (2)" and so on when another live deck already has a
//!   box by that name), which the deck is then linked to. The deck's list is never changed, and
//!   nothing here makes a deck from its box (`decks::sync_deck_from_container` runs only for the
//!   deck containers a Mythic Tools file names).
//! - **What's missing:** for each card of the commander and main deck (not the sideboard), copies
//!   in the list minus copies of that card in the box, in any printing.
//! - **Which printing:** the one the deck names (`deck_prints`, from an import) if Yama has it,
//!   else [`crate::decks::collection_printing`]: English nonfoil, Scryfall's default, never a promo
//!   or gold-bordered copy. A card the deck marks as a proxy is added as a proxy.
//! - **Same printing elsewhere:** copies of exactly that printing, finish and proxy-ness in another
//!   box or binder, a list, or unfiled. Per run, [`SamePrinting`]: move them into the box (the web's
//!   default), leave them and add new copies, or leave them and don't add those. Copies in
//!   another deck's box (a `deck` container, or any container a live deck is linked to) are never
//!   moved. Basic lands work the same way, by exact printing.
//! - **Exact copies:** a deck names one printing per card, and a precon can hold a basic land in
//!   two arts. A caller may give the deck's copies printing by printing ([`ExactCopies`]; the
//!   `collect_deck` tool, mcp/changes/collect.rs): the same cards and counts as the list, each
//!   printing one Yama has. What's missing is still counted by card, so a box is never overfilled;
//!   the missing copies come from the printings the box is short of.
//! - **Idempotent:** the target is a state, so a second run finds nothing missing. The ops carry
//!   ids made from the deck and [`super::op_stamp`], so a retried request applies once.
//!
//! `GET /api/decks/{id}/collect?same=` previews, `POST` (`{"same": …}`) applies; while an admin
//! views as someone the POST is refused like every write (`view_as::guard`).
//! `yama-server collection add-deck` does the same from the command line.

use super::{CopyKind, Op, OpKind, apply_op, en, nm, op_stamp, owned_copies};
use crate::auth::CurrentUser;
use crate::deck_import::DeckPrint;
use crate::decks::{Board, DeckCard, collection_printing, printing_choices};
use crate::error::{AppError, AppResult};
use crate::routes::AppState;
use crate::util::{new_id, now};
use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, SqlitePool, Transaction};
use std::collections::{HashMap, HashSet};

pub fn router() -> Router<AppState> {
    Router::new().route("/api/decks/{id}/collect", get(preview).post(apply))
}

/// What to do with copies of the same printing you already own outside deck boxes.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum SamePrinting {
    /// Move them into the deck box.
    #[default]
    Move,
    /// Leave them where they are and add new copies.
    Add,
    /// Leave them where they are and don't add those cards.
    Skip,
}

/// What a new copy of a card would be.
#[derive(Serialize, Debug, Clone)]
pub struct Printing {
    pub scryfall_id: String,
    pub set_code: String,
    pub set_name: String,
    pub collector_number: String,
    /// nonfoil | foil | etched
    pub finish: String,
    /// "deck": the printing the deck names; "default": Yama's pick, as the deck names none (or
    /// one Yama doesn't have); "listed": the one the caller's [`ExactCopies`] name.
    pub from: &'static str,
    pub image_small: Option<String>,
    /// What makes the printing special for a copy in this finish, in words ("Surge foil").
    pub special: Option<String>,
    /// The name on the card, when it isn't the card's own (Drivnod printed as Intendant Kira Nerys).
    #[serde(skip)]
    pub printed_name: Option<String>,
}

/// Copies of exactly the printing to add, outside deck boxes.
#[derive(Serialize, Debug, Clone)]
pub struct Elsewhere {
    pub item_id: String,
    pub container_id: Option<String>,
    /// "box: Bulk", or "unfiled".
    pub place: String,
    pub qty: i64,
    /// Of those, copies the chosen option moves into the box.
    #[serde(skip)]
    pub moves: i64,
}

/// Copies of one card in one printing, for a caller that says exactly what a deck is made of.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct ExactCopies {
    pub oracle_id: String,
    pub name: String,
    pub qty: i64,
    /// No set: the printing the deck names, or Yama's default.
    pub set_code: Option<String>,
    pub collector_number: Option<String>,
    /// foil | etched; none: nonfoil, or the printing's only finish.
    pub finish: Option<String>,
    /// A proxy. When none of a card's copies is said to be one, the deck's own mark counts.
    pub proxy: bool,
}

impl ExactCopies {
    /// "FDN #278 foil", or "no printing named".
    fn said(&self) -> String {
        let printing = self.set_code.as_deref().and_then(|s| crate::deck_import::printing_words(s, self.collector_number.as_deref()));
        [printing, self.finish.clone()].into_iter().flatten().reduce(|a, b| format!("{a} {b}")).unwrap_or_else(|| "no printing named".into())
    }
}

/// What to do for a deck besides making its box hold its list.
#[derive(Default, Clone, Copy)]
pub struct Ask<'a> {
    pub same: SamePrinting,
    /// The complete selection of missing cards to record as proxies; none: the deck's own marks.
    pub proxies: Option<&'a [String]>,
    /// The deck's copies printing by printing; none: one printing per card.
    pub exact: Option<&'a [ExactCopies]>,
}

/// What one option does.
#[derive(Serialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Outcome {
    /// Copies moved into the box from elsewhere.
    pub moved: i64,
    /// New copies added.
    pub added: i64,
    /// Missing copies not added, because the same printing is elsewhere (or Yama has no printing).
    pub left_out: i64,
}

/// One card the box is short of.
#[derive(Serialize, Debug, Clone)]
pub struct Line {
    pub oracle_id: String,
    pub name: String,
    /// Copies in the list.
    pub qty: i64,
    /// Copies of the card in the box already, any printing.
    pub in_box: i64,
    pub missing: i64,
    /// `None`: Yama has no printing of this card, so none is added.
    pub printing: Option<Printing>,
    /// New copies are proxies (from the import or the owner’s collection choice).
    pub proxy: bool,
    pub elsewhere: Vec<Elsewhere>,
    /// What the chosen option does with this card.
    #[serde(flatten)]
    pub outcome: Outcome,
}

#[derive(Serialize, Debug, Clone, Default)]
pub struct Options {
    #[serde(rename = "move")]
    pub move_: Outcome,
    pub add: Outcome,
    pub skip: Outcome,
}

#[derive(Serialize, Debug)]
pub struct Preview {
    pub deck_id: String,
    pub deck_name: String,
    pub version_id: Option<String>,
    /// `None` until the box is made (a preview of a deck without one).
    pub box_id: Option<String>,
    pub box_name: String,
    pub box_kind: String,
    /// The box exists already (linked, or a free deck container with the deck's name).
    pub box_exists: bool,
    pub same_printing: SamePrinting,
    /// Copies in the list (commander and main deck).
    pub cards: i64,
    /// Of those, copies the box holds already.
    pub in_box: i64,
    pub missing: i64,
    /// Missing copies you own in the same printing outside deck boxes.
    pub same_elsewhere: i64,
    /// Copies in the box that the list doesn't have (a card cut since). Adding never takes
    /// anything out, so they stay.
    pub not_in_list: i64,
    /// What each option would do, so the choice can say so.
    pub options: Options,
    /// What the chosen option does (or did).
    #[serde(flatten)]
    pub outcome: Outcome,
    /// New copies that are proxies.
    pub proxies: i64,
    /// Cards Yama has no printing of (left out).
    pub no_printing: Vec<String>,
    /// Cards the box is short of; cards it already holds aren't listed. One line per card, or per
    /// printing of it with exact copies.
    pub lines: Vec<Line>,
    /// The deck isn't linked to the box yet: this links it.
    #[serde(skip)]
    pub links: bool,
    /// With exact copies: cards the box holds in other printings than those named. They stay.
    #[serde(skip)]
    pub other_printings: Vec<String>,
    /// Copies were added or moved (false for a preview, or when there was nothing to add).
    pub applied: bool,
}

#[derive(Deserialize, Default)]
struct Choice {
    #[serde(default)]
    same: SamePrinting,
    /// When supplied, the complete selection of missing cards to record as proxies.
    /// Omitted by older clients and the CLI: keep the import's proxy choices.
    proxies: Option<Vec<String>>,
}

#[derive(Deserialize, Default)]
struct PreviewQuery {
    #[serde(default)]
    same: SamePrinting,
    /// Comma-separated Oracle IDs; an empty value explicitly selects no proxies.
    proxies: Option<String>,
}

async fn preview(
    State(st): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    Query(c): Query<PreviewQuery>,
) -> AppResult<Json<Preview>> {
    let proxies = c.proxies.map(|s| if s.is_empty() { vec![] } else { s.split(',').map(str::to_string).collect() });
    Ok(Json(add_deck_as(&st.pool, &user.id, &id, &Ask { same: c.same, proxies: proxies.as_deref(), exact: None }, true).await?))
}

async fn apply(State(st): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<String>, Json(c): Json<Choice>) -> AppResult<Json<Preview>> {
    st.limits.imports.check_user(&user)?;
    Ok(Json(add_deck_as(&st.pool, &user.id, &id, &Ask { same: c.same, proxies: c.proxies.as_deref(), exact: None }, false).await?))
}

/// The deck box, as it is or as it would be made.
struct DeckBox {
    id: Option<String>,
    name: String,
    kind: String,
    /// The deck isn't linked to it yet.
    link: bool,
}

/// Preview (`dry_run`) or make the deck's box hold its list. Everything is read and written in one
/// transaction, so what's applied is what was planned.
pub async fn add_deck(pool: &SqlitePool, owner: &str, deck_id: &str, same: SamePrinting, dry_run: bool) -> AppResult<Preview> {
    add_deck_as(pool, owner, deck_id, &Ask { same, ..Ask::default() }, dry_run).await
}

/// [`add_deck`] with the caller's proxy marks or exact copies.
pub async fn add_deck_as(pool: &SqlitePool, owner: &str, deck_id: &str, ask: &Ask<'_>, dry_run: bool) -> AppResult<Preview> {
    // It reads the deck and the collection, then writes: immediate, so a commit landing in
    // between can't fail it. A preview only reads, and mustn't hold the write lock.
    let mut tx = if dry_run { pool.begin().await? } else { pool.begin_with("BEGIN IMMEDIATE").await? };
    let done = add_deck_in(&mut tx, owner, deck_id, ask, dry_run).await?;
    tx.commit().await?;
    Ok(done)
}

/// [`add_deck_as`] inside the caller's transaction, which must be immediate unless it's a dry run.
pub async fn add_deck_in(tx: &mut Transaction<'_, Sqlite>, owner: &str, deck_id: &str, ask: &Ask<'_>, dry_run: bool) -> AppResult<Preview> {
    let Ask { same, proxies, exact } = *ask;
    let (deck_name, version_id, linked): (String, Option<String>, Option<String>) =
        sqlx::query_as("SELECT name, current_version_id, container_id FROM decks WHERE id = ? AND owner_id = ?")
            .bind(deck_id)
            .bind(owner)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(AppError::NotFound("deck"))?;
    let Some(version) = version_id.clone() else { return Err(AppError::bad("the deck has no cards yet")) };
    let cards: String = sqlx::query_scalar("SELECT cards FROM deck_versions WHERE id = ?").bind(&version).fetch_one(&mut **tx).await?;
    let cards: Vec<DeckCard> = serde_json::from_str(&cards).map_err(anyhow::Error::from)?;
    if let Some(proxies) = proxies {
        let allowed: HashSet<&str> = cards.iter().filter(|c| c.board != Board::Side).map(|c| c.oracle_id.as_str()).collect();
        if proxies.len() > allowed.len() || proxies.iter().any(|id| !allowed.contains(id.as_str())) {
            return Err(AppError::bad("proxy choices must name cards in this deck's commander or main list"));
        }
    }
    if let Some(exact) = exact {
        same_cards(&merged(&cards), exact)?;
    }
    let mut target = find_box(tx, owner, deck_id, &deck_name, linked.as_deref()).await?;
    let (box_existed, links) = (target.id.is_some(), target.link);
    if !dry_run {
        if target.id.is_none() {
            let id = new_id();
            sqlx::query("INSERT INTO containers (id, owner_id, kind, name, created_at) VALUES (?,?,'deck',?,?)")
                .bind(&id)
                .bind(owner)
                .bind(&target.name)
                .bind(now())
                .execute(&mut **tx)
                .await?;
            target.id = Some(id);
        }
        if target.link {
            sqlx::query("UPDATE decks SET container_id = ? WHERE id = ? AND owner_id = ?").bind(&target.id).bind(deck_id).bind(owner).execute(&mut **tx).await?;
        }
    }
    let prints: HashMap<String, DeckPrint> =
        sqlx::query_as::<_, DeckPrint>("SELECT oracle_id, set_code, collector_number, finish, proxy FROM deck_prints WHERE deck_id = ?")
            .bind(deck_id)
            .fetch_all(&mut **tx)
            .await?
            .into_iter()
            .map(|p| (p.oracle_id.clone(), p))
            .collect();
    let copies = owned_copies(tx, owner).await?;
    let deck_boxes: HashSet<String> = sqlx::query_scalar(
        "SELECT id FROM containers WHERE owner_id = ?1 AND kind = 'deck'
         UNION SELECT container_id FROM decks WHERE owner_id = ?1 AND archived = 0 AND container_id IS NOT NULL
         UNION SELECT spares_container_id FROM decks WHERE owner_id = ?1 AND archived = 0 AND spares_container_id IS NOT NULL",
    )
    .bind(owner)
    .fetch_all(&mut **tx)
    .await?
    .into_iter()
    .collect();

    let mut preview = Preview {
        deck_id: deck_id.to_string(),
        deck_name,
        version_id,
        box_id: target.id.clone(),
        box_name: target.name.clone(),
        box_kind: target.kind.clone(),
        box_exists: box_existed,
        same_printing: same,
        cards: 0,
        in_box: 0,
        missing: 0,
        same_elsewhere: 0,
        not_in_list: 0,
        options: Options::default(),
        outcome: Outcome::default(),
        proxies: 0,
        no_printing: vec![],
        lines: vec![],
        links,
        other_printings: vec![],
        applied: false,
    };
    for card in merged(&cards) {
        let held = || copies.iter().filter(|c| target.id.is_some() && c.container_id == target.id && c.oracle_id.as_deref() == Some(card.oracle_id.as_str()));
        let in_box: i64 = held().map(|c| c.qty).sum();
        preview.cards += card.qty;
        preview.in_box += in_box.min(card.qty);
        let missing = (card.qty - in_box).max(0);
        if missing == 0 && exact.is_none() {
            continue;
        }
        preview.missing += missing;
        let chosen = prints.get(&card.oracle_id);
        let proxy = proxies.map_or_else(|| chosen.is_some_and(|p| p.proxy), |ids| ids.contains(&card.oracle_id));
        let wants = match exact {
            None => vec![Want { printing: printing_for(tx, &card.oracle_id, chosen).await?, proxy, qty: card.qty, in_box, missing }],
            Some(exact) => {
                let mut wants = exact_wants(tx, exact, &card, chosen, proxy).await?;
                // Short of a printing: what the list has of it and the box doesn't, until the box
                // has as many copies of the card as the list.
                let mut left = missing;
                for w in &mut wants {
                    w.in_box = held().filter(|c| w.printing.as_ref().is_some_and(|p| p.scryfall_id == c.scryfall_id && p.finish == c.finish) && w.proxy == c.proxy).map(|c| c.qty).sum();
                    w.missing = (w.qty - w.in_box).clamp(0, left);
                    left -= w.missing;
                }
                let as_named: i64 = wants.iter().map(|w| w.in_box.min(w.qty)).sum();
                let other = in_box.min(card.qty) - as_named;
                if other > 0 && wants.iter().all(|w| w.printing.is_some()) {
                    preview.other_printings.push(format!("{other} {}", card.name));
                }
                wants.retain(|w| w.missing > 0);
                wants
            }
        };
        for Want { printing, proxy, qty, in_box, missing } in wants {
            let mut elsewhere: Vec<Elsewhere> = match &printing {
                Some(p) => copies
                    .iter()
                    .filter(|c| c.scryfall_id == p.scryfall_id && c.finish == p.finish && c.proxy == proxy)
                    .filter(|c| c.container_id.is_none() || (c.container_id != target.id && !c.container_id.as_ref().is_some_and(|id| deck_boxes.contains(id))))
                    .map(|c| Elsewhere { item_id: c.id.clone(), container_id: c.container_id.clone(), place: c.place(), qty: c.qty, moves: 0 })
                    .collect(),
                None => vec![],
            };
            let available: i64 = elsewhere.iter().map(|e| e.qty).sum();
            let cover = missing.min(available);
            let options = if printing.is_some() {
                Options {
                    move_: Outcome { moved: cover, added: missing - cover, left_out: 0 },
                    add: Outcome { moved: 0, added: missing, left_out: 0 },
                    skip: Outcome { moved: 0, added: missing - cover, left_out: cover },
                }
            } else {
                if !preview.no_printing.contains(&card.name) {
                    preview.no_printing.push(card.name.clone());
                }
                let none = Outcome { moved: 0, added: 0, left_out: missing };
                Options { move_: none, add: none, skip: none }
            };
            let outcome = pick(&options, same);
            let mut to_move = outcome.moved;
            for e in &mut elsewhere {
                e.moves = to_move.min(e.qty);
                to_move -= e.moves;
            }
            preview.same_elsewhere += cover;
            for (total, o) in [(&mut preview.options.move_, options.move_), (&mut preview.options.add, options.add), (&mut preview.options.skip, options.skip)] {
                total.moved += o.moved;
                total.added += o.added;
                total.left_out += o.left_out;
            }
            if proxy {
                preview.proxies += outcome.added;
            }
            preview.lines.push(Line { oracle_id: card.oracle_id.clone(), name: card.name.clone(), qty, in_box, missing, printing, proxy, elsewhere, outcome });
        }
    }
    preview.outcome = pick(&preview.options, same);
    if let Some(box_id) = &target.id {
        let list = merged(&cards);
        let mut held: HashMap<&str, i64> = HashMap::new();
        for c in copies.iter().filter(|c| c.container_id.as_ref() == Some(box_id)) {
            *held.entry(c.oracle_id.as_deref().unwrap_or(c.scryfall_id.as_str())).or_insert(0) += c.qty;
        }
        preview.not_in_list = held.iter().map(|(o, n)| n - list.iter().find(|c| c.oracle_id == *o).map_or(0, |c| c.qty)).filter(|n| *n > 0).sum();
    }
    preview.lines.sort_by(|a, b| a.name.cmp(&b.name));
    if dry_run {
        return Ok(preview);
    }

    let box_id = target.id.clone().expect("made above");
    let stamp = op_stamp(tx, owner).await?;
    let mut ops = Vec::new();
    for line in &preview.lines {
        let Some(p) = &line.printing else { continue };
        for e in line.elsewhere.iter().filter(|e| e.moves > 0) {
            // Keep provenance in one update (splitting when partial; keeping row id when whole).
            ops.push(OpKind::Update {
                item_id: e.item_id.clone(),
                condition: None,
                finish: None,
                lang: None,
                container_id: Some(Some(box_id.clone())),
                purchase_price: None,
                note: None,
                proxy: None,
                altered: None,
                signed: None,
                scryfall_id: None,
                split: (e.moves < e.qty).then_some(e.moves),
                for_ops: vec![],
            });
        }
        if line.outcome.added > 0 {
            ops.push(OpKind::Add {
                scryfall_id: p.scryfall_id.clone(),
                qty: line.outcome.added,
                copy: CopyKind { condition: nm(), finish: p.finish.clone(), lang: en(), proxy: line.proxy, ..Default::default() },
                container_id: Some(box_id.clone()),
                purchase_price: None,
                purchase_currency: None,
            });
        }
    }
    for (n, op) in ops.into_iter().enumerate() {
        let op = Op { op_id: format!("deckbox:{deck_id}:{stamp}:{n}"), device_id: Some("deck-box".into()), op };
        apply_op(tx, owner, &op).await?;
    }
    preview.box_id = Some(box_id);
    preview.applied = preview.outcome.added + preview.outcome.moved > 0;
    Ok(preview)
}

/// Copies of one card in one printing that the box should hold.
struct Want {
    printing: Option<Printing>,
    proxy: bool,
    qty: i64,
    in_box: i64,
    missing: i64,
}

/// A card's exact copies as the printings they are. A printing Yama doesn't have, a set with
/// several printings of the card and no number, or a finish the printing doesn't come in is
/// refused: exact copies are never swapped for others.
async fn exact_wants(tx: &mut Transaction<'_, Sqlite>, exact: &[ExactCopies], card: &DeckCard, chosen: Option<&DeckPrint>, proxy: bool) -> AppResult<Vec<Want>> {
    let mut wants: Vec<Want> = Vec::new();
    let proxies_said = exact.iter().any(|e| e.oracle_id == card.oracle_id && e.proxy);
    for e in exact.iter().filter(|e| e.oracle_id == card.oracle_id) {
        if let (Some(set), None) = (&e.set_code, &e.collector_number) {
            let printings: i64 = sqlx::query_scalar("SELECT COUNT(DISTINCT collector_number) FROM printings WHERE oracle_id = ? AND set_code = ?").bind(&e.oracle_id).bind(set).fetch_one(&mut **tx).await?;
            if printings > 1 {
                return Err(AppError::bad(format!("{} has {printings} printings of {}: copies must give the collector number, as in \"{} {} ({}) 123\".", set.to_uppercase(), card.name, e.qty, card.name, set.to_uppercase())));
            }
        }
        let named = match (&e.set_code, chosen) {
            (None, Some(p)) => DeckPrint { finish: e.finish.clone().unwrap_or_else(|| p.finish.clone()), ..p.clone() },
            (set, _) => DeckPrint {
                oracle_id: e.oracle_id.clone(),
                set_code: set.clone().unwrap_or_default(),
                collector_number: e.collector_number.clone(),
                finish: e.finish.clone().unwrap_or_else(|| "nonfoil".into()),
                proxy: e.proxy,
            },
        };
        let mut printing = printing_for(tx, &e.oracle_id, Some(&named)).await?;
        // Neither the line nor the deck names a printing: Yama's default, in the finish the line says.
        if let Some(p) = printing.as_ref().filter(|p| p.from == "default" && e.set_code.is_none() && e.finish.as_ref().is_some_and(|f| *f != p.finish)) {
            let default = DeckPrint { set_code: p.set_code.clone(), collector_number: Some(p.collector_number.clone()), ..named };
            printing = printing_for(tx, &e.oracle_id, Some(&default)).await?.map(|p| Printing { from: "default", ..p });
        }
        if let Some(p) = &mut printing {
            if e.set_code.is_some() && std::mem::replace(&mut p.from, "listed") != "deck" {
                return Err(AppError::bad(format!("Yama has no printing {} of {}.", e.said(), card.name)));
            }
            if e.finish.as_ref().is_some_and(|f| *f != p.finish) {
                return Err(AppError::bad(format!("{} {} #{} doesn't come in {}.", card.name, p.set_code.to_uppercase(), p.collector_number, e.finish.as_deref().unwrap_or_default())));
            }
        }
        let proxy = if proxies_said { e.proxy } else { proxy };
        let id = |p: &Option<Printing>| p.as_ref().map(|p| (p.scryfall_id.clone(), p.finish.clone()));
        match wants.iter_mut().find(|w| w.proxy == proxy && id(&w.printing) == id(&printing)) {
            Some(w) => w.qty += e.qty,
            None => wants.push(Want { printing, proxy, qty: e.qty, in_box: 0, missing: 0 }),
        }
    }
    Ok(wants)
}

/// Exact copies are the deck's: the same cards, each as many times as its commander and main deck.
fn same_cards(list: &[DeckCard], exact: &[ExactCopies]) -> AppResult<()> {
    let mut wrong = Vec::new();
    for c in list {
        let given: i64 = exact.iter().filter(|e| e.oracle_id == c.oracle_id).map(|e| e.qty).sum();
        if given != c.qty {
            wrong.push(format!("{} (the deck has {}, copies {given})", c.name, c.qty));
        }
    }
    let mut extra: Vec<&str> = exact.iter().filter(|e| !list.iter().any(|c| c.oracle_id == e.oracle_id)).map(|e| e.name.as_str()).collect();
    extra.dedup();
    wrong.extend(extra.into_iter().map(|name| format!("{name} (not in the deck)")));
    if wrong.is_empty() {
        return Ok(());
    }
    let (count, more) = (wrong.len(), wrong.len().saturating_sub(20));
    wrong.truncate(20);
    Err(AppError::bad(format!(
        "copies must be the deck's commander and main deck exactly, card for card; {count} differ: {}{}.",
        wrong.join("; "),
        if more > 0 { format!("; and {more} more") } else { String::new() }
    )))
}

fn pick(o: &Options, same: SamePrinting) -> Outcome {
    match same {
        SamePrinting::Move => o.move_,
        SamePrinting::Add => o.add,
        SamePrinting::Skip => o.skip,
    }
}

/// The list's commander and main deck, one entry per card.
fn merged(cards: &[DeckCard]) -> Vec<DeckCard> {
    let mut out: Vec<DeckCard> = Vec::new();
    for c in cards.iter().filter(|c| c.board != Board::Side) {
        match out.iter_mut().find(|x| x.oracle_id == c.oracle_id) {
            Some(hit) => hit.qty += c.qty,
            None => out.push(c.clone()),
        }
    }
    out
}

/// The deck's box: the linked container if it still exists, else a `deck` container named after
/// the deck that no other live deck is linked to (reused if it exists), else "Name (2)" and so on.
async fn find_box(tx: &mut Transaction<'_, Sqlite>, owner: &str, deck_id: &str, deck_name: &str, linked: Option<&str>) -> AppResult<DeckBox> {
    if let Some(id) = linked {
        let found: Option<(String, String)> = sqlx::query_as("SELECT name, kind FROM containers WHERE id = ? AND owner_id = ?")
            .bind(id)
            .bind(owner)
            .fetch_optional(&mut **tx)
            .await?;
        if let Some((name, kind)) = found {
            return Ok(DeckBox { id: Some(id.to_string()), name, kind, link: false });
        }
    }
    for n in 1.. {
        let name = if n == 1 { deck_name.trim().to_string() } else { format!("{} ({n})", deck_name.trim()) };
        let existing: Option<String> = sqlx::query_scalar("SELECT id FROM containers WHERE owner_id = ? AND kind = 'deck' AND name = ? ORDER BY parent_id IS NOT NULL, created_at, id LIMIT 1")
            .bind(owner)
            .bind(&name)
            .fetch_optional(&mut **tx)
            .await?;
        let Some(id) = existing else {
            return Ok(DeckBox { id: None, name, kind: "deck".into(), link: true });
        };
        let taken: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM decks WHERE owner_id = ? AND container_id = ? AND archived = 0 AND id != ?")
            .bind(owner)
            .bind(&id)
            .bind(deck_id)
            .fetch_one(&mut **tx)
            .await?;
        if taken == 0 {
            return Ok(DeckBox { id: Some(id), name, kind: "deck".into(), link: true });
        }
    }
    unreachable!()
}

/// The printing a new copy would be: the deck's named printing if Yama has it, else the default.
/// A finish the named printing doesn't come in (a regular copy of a surge-foil-only printing)
/// becomes its own: nonfoil if it comes that way, else foil, else etched.
pub(crate) async fn printing_for(tx: &mut Transaction<'_, Sqlite>, oracle_id: &str, chosen: Option<&DeckPrint>) -> AppResult<Option<Printing>> {
    #[derive(sqlx::FromRow)]
    struct Row {
        scryfall_id: String,
        set_code: String,
        set_name: String,
        collector_number: String,
        finishes: String,
        image_small: Option<String>,
        printed_name: Option<String>,
        #[sqlx(flatten)]
        treatment: crate::cards::treatment::Treatment,
    }
    const COLUMNS: &str = "NULLIF(NULLIF(printed_name, name), '') AS printed_name, scryfall_id, set_code, set_name, collector_number, finishes, image_small, promo_types, frame_effects, border_color, full_art";
    if let Some(p) = chosen.filter(|p| !p.set_code.is_empty()) {
        let row: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "SELECT {COLUMNS} FROM printings
             WHERE oracle_id = ?1 AND set_code = ?2 AND (?3 IS NULL OR collector_number = ?3)
             ORDER BY lang = 'en' DESC, length(collector_number), collector_number LIMIT 1"
        )))
        .bind(oracle_id)
        .bind(&p.set_code)
        .bind(&p.collector_number)
        .fetch_optional(&mut **tx)
        .await?;
        if let Some(r) = row {
            let offered: Vec<String> = serde_json::from_str(&r.finishes).unwrap_or_default();
            let finish = if offered.is_empty() || offered.contains(&p.finish) {
                p.finish.clone()
            } else {
                ["nonfoil", "foil", "etched"].into_iter().find(|f| offered.iter().any(|o| o == f)).unwrap_or("nonfoil").to_string()
            };
            let special = r.treatment.label(Some(&finish));
            return Ok(Some(Printing { scryfall_id: r.scryfall_id, set_code: r.set_code, set_name: r.set_name, collector_number: r.collector_number, finish, from: "deck", image_small: r.image_small, special, printed_name: r.printed_name }));
        }
    }
    let choices = printing_choices(&mut **tx, oracle_id).await?;
    let Some(best) = collection_printing(&choices) else { return Ok(None) };
    let r: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT {COLUMNS} FROM printings WHERE scryfall_id = ?")))
        .bind(&best.scryfall_id)
        .fetch_one(&mut **tx)
        .await?;
    let finish = best.plain_finish();
    Ok(Some(Printing {
        scryfall_id: r.scryfall_id,
        set_code: r.set_code,
        set_name: r.set_name,
        collector_number: r.collector_number,
        finish: finish.into(),
        from: "default",
        image_small: r.image_small,
        special: r.treatment.label(Some(finish)),
        printed_name: r.printed_name,
    }))
}

/// `yama-server collection add-deck --owner EMAIL --deck NAME [--move-same-printing |
/// --skip-same-printing] [--dry-run] [--json]`. Without a same-printing flag, copies of the same
/// printing elsewhere are left where they are and new copies are added: on the command line
/// nothing moves unless asked, since a box imported from elsewhere may hold other copies.
pub async fn cli(pool: &SqlitePool, args: &[String]) -> anyhow::Result<()> {
    let flag = |f: &str| args.iter().any(|a| a == f);
    let value = |f: &str| args.iter().position(|a| a == f).and_then(|i| args.get(i + 1)).cloned();
    let usage = "usage: yama-server collection add-deck --owner EMAIL --deck NAME [--move-same-printing | --skip-same-printing] [--dry-run] [--json]";
    let (Some(email), Some(name)) = (value("--owner"), value("--deck")) else { anyhow::bail!(usage) };
    let same = match (flag("--move-same-printing"), flag("--skip-same-printing")) {
        (true, true) => anyhow::bail!("--move-same-printing and --skip-same-printing don't go together"),
        (true, false) => SamePrinting::Move,
        (false, true) => SamePrinting::Skip,
        (false, false) => SamePrinting::Add,
    };
    let owner = crate::decks::cli::owner_id(pool, &email).await?;
    let (deck_id, _) = crate::decks::cli::deck_id(pool, &owner, &name).await?;
    let dry_run = flag("--dry-run");
    let p = add_deck(pool, &owner, &deck_id, same, dry_run).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    if flag("--json") {
        println!("{}", serde_json::to_string_pretty(&p)?);
    } else {
        print!("{}", text(&p, dry_run));
    }
    Ok(())
}

fn new_copies(n: i64) -> String {
    format!("{n} new {}", if n == 1 { "copy" } else { "copies" })
}

/// The preview or result as the command line prints it.
pub fn text(p: &Preview, dry_run: bool) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    let state = if p.box_exists { "" } else if dry_run { ", made on the real run" } else { ", new" };
    let _ = writeln!(out, "{}: deck box \"{}\" ({}{state})", p.deck_name, p.box_name, p.box_kind);
    let _ = writeln!(out, "{} cards in the list, {} in the box already, {} missing", p.cards, p.in_box, p.missing);
    if p.not_in_list > 0 {
        let _ = writeln!(out, "{} in the box {} in the list; {} there", super::mythic::copies(p.not_in_list), if p.not_in_list == 1 { "isn't" } else { "aren't" }, if p.not_in_list == 1 { "it stays" } else { "they stay" });
    }
    if p.same_elsewhere > 0 {
        let choice = match p.same_printing {
            SamePrinting::Move => "moved into the deck box",
            SamePrinting::Add => "left where they are, new copies added",
            SamePrinting::Skip => "left where they are, not added",
        };
        let _ = writeln!(out, "Same printing in another box or binder: {} of the missing, {choice}", p.same_elsewhere);
    }
    let proxies = if p.proxies > 0 { format!(" ({} proxies)", p.proxies) } else { String::new() };
    let (added, moved, left) = (p.outcome.added, p.outcome.moved, p.outcome.left_out);
    let _ = if dry_run {
        writeln!(out, "Would add {}{proxies}, move {moved}, leave out {left}", new_copies(added))
    } else {
        writeln!(out, "Added {}{proxies}, moved {moved}, left out {left}", new_copies(added))
    };
    out.push_str(&lines_text(p));
    let _ = writeln!(out, "{}", if dry_run { "Dry run: nothing changed." } else if p.applied { "Done." } else { "Nothing to do." });
    out
}

/// What happens to each card the box is short of, a line each: added, moved and from where, or
/// left out and why.
pub(crate) fn lines_text(p: &Preview) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    for l in &p.lines {
        let Some(pr) = &l.printing else { continue };
        let name = pr.printed_name.as_ref().map_or_else(|| l.name.clone(), |printed| format!("{}, printed as {printed}", l.name));
        let print = format!(
            "{} {}{}{}{}, {}",
            pr.set_code.to_uppercase(),
            pr.collector_number,
            if pr.finish == "nonfoil" { String::new() } else { format!(" {}", pr.finish) },
            if l.proxy { " proxy" } else { "" },
            pr.special.as_ref().map(|s| format!(", {s}")).unwrap_or_default(),
            match pr.from {
                "deck" => "the deck's printing",
                "listed" => "as listed",
                _ => "default printing",
            }
        );
        if l.outcome.added > 0 {
            let _ = writeln!(out, "  + {} {name} ({print})", l.outcome.added);
        }
        if l.outcome.moved > 0 {
            let from: Vec<String> = l.elsewhere.iter().filter(|e| e.moves > 0).map(|e| if e.moves == l.outcome.moved { e.place.clone() } else { format!("{} ({})", e.place, e.moves) }).collect();
            let _ = writeln!(out, "  > {} {name} ({print}) from {}", l.outcome.moved, from.join(", "));
        }
        if l.outcome.left_out > 0 {
            let _ = writeln!(out, "  = {} {name} left out: you have it in {}", l.outcome.left_out, l.elsewhere.iter().map(|e| e.place.as_str()).collect::<Vec<_>>().join(", "));
        }
    }
    if !p.no_printing.is_empty() {
        let _ = writeln!(out, "No printing in Yama's card data (left out): {}", p.no_printing.join(", "));
    }
    out
}

#[cfg(test)]
mod tests;
